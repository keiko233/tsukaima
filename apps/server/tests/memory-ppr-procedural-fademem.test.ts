import { describe, expect, test } from "bun:test";
import {
	goalBudgetSchema,
	goalCheckpointSchema,
	goalNotificationStateSchema,
	goalStopPolicySchema,
	goalUsageSchema,
	type GoalRecord,
} from "@tsukaima/contracts";
import { createLogger } from "../src/logging.ts";
import {
	PostGoalConsolidator,
	type PostGoalOutcomePatchInput,
} from "../src/services/goals/post-goal-consolidator.ts";
import {
	clearPprAssociativeIndexCache,
	getCachedPprAssociativeIndex,
	PprAssociativeIndex,
	propagateMemoryCommunities,
} from "../src/services/memory/ppr-associative-index.ts";
import {
	DEFAULT_FADEMEM_PARAMS,
	distillProceduralStrategyCard,
	evaluateFadeMemRetention,
	isDeterministicActionableFailure,
	resolveMemoryConflict4Way,
	selectEpisodicMemoryModality,
	selectTopProceduralStrategies,
	shouldRunSleepTimeConsolidation,
} from "../src/services/memory/procedural-and-fademem.ts";
import { resolveTargetFileMount } from "../src/services/memory/vfs/paths.ts";

const logger = createLogger({ level: "error" });

function makeGoal(overrides: Partial<GoalRecord> = {}): GoalRecord {
	return {
		activeExecutionId: null,
		activeJobId: null,
		adapterKind: "workflow",
		allowedCapabilities: [],
		budget: goalBudgetSchema.parse({}),
		checklist: [],
		checkpoint: goalCheckpointSchema.parse({}),
		constraints: [],
		createdAt: "2026-12-21T10:00:00.000Z",
		durableConversationId: "dur-goal-p3",
		failureReason: null,
		id: "goal-p3-1",
		lastHeartbeatAt: null,
		nextRunAt: null,
		notebookKey: "nb-p3",
		notificationState: goalNotificationStateSchema.parse({}),
		objective: "Migrate staging cache cluster to port 6380",
		originChatKind: "private",
		ownerDisplayName: "Synthetic Admin",
		ownerIsAdmin: true,
		ownerPlatformId: "20001",
		ownerUserId: "user-admin-synth",
		parentChatObjectId: "chat-priv-synth",
		parentSessionId: "conv-priv-synth",
		sessionId: "conv-goal-p3",
		stage: "done",
		status: "completed",
		stopPolicy: goalStopPolicySchema.parse({}),
		summary: "Drain replicas first, then swap primary port to 6380 with zero errors.",
		targetId: null,
		title: "Staging Cache Migration",
		updatedAt: "2026-12-21T11:00:00.000Z",
		usage: goalUsageSchema.parse({ actions: 3, modelTurns: 4, toolCalls: 6 }),
		version: 1,
		...overrides,
	};
}

describe("ReasoningBank procedural distiller & PostGoalConsolidator VFS chroot integration", () => {
	test("filters transient failures per SKILL-KD, emits valid /projects/<ownerId>/procedural/*.md paths, and preserves Chinese CJK slugs", () => {
		expect(isDeterministicActionableFailure("HTTP 429 rate limited")).toBe(false);
		expect(isDeterministicActionableFailure("ECONNRESET socket hang up")).toBe(false);
		expect(isDeterministicActionableFailure("网络超时")).toBe(false);
		expect(
			isDeterministicActionableFailure("Schema migration rejected: missing column tenant_id"),
		).toBe(true);

		const transientFail = distillProceduralStrategyCard({
			goal: makeGoal({ failureReason: "503 Service Unavailable timeout", status: "failed" }),
			sourceEpisodeIds: ["ep_t1"],
		});
		expect(transientFail.status).toBe("skipped");

		const detFail = distillProceduralStrategyCard({
			goal: makeGoal({
				failureReason: "Missing index on sessions(created_at) caused full scan lock",
				status: "failed",
				title: "数据库索引迁移排障",
			}),
			sourceEpisodeIds: ["ep_f1"],
		});
		expect(detFail.status).toBe("accepted");
		expect(detFail.outcome).toBe("failure_guardrail");
		expect(detFail.path).toStartWith("/projects/goal-nb-p3/procedural/");
		expect(detFail.path).toContain("数据库索引迁移排障");
		expect(detFail.content).toContain("`episode:ep_f1`");

		const resolvedMount = resolveTargetFileMount(detFail.path!, "conv-goal-p3");
		expect(resolvedMount.scope).toBe("project");
		expect(resolvedMount.ownerId).toBe("goal-nb-p3");
		expect(resolvedMount.vfsPath).toBe(detFail.vfsPath!);

		const quarantined = distillProceduralStrategyCard({
			authorTrust: "untrusted_peer",
			goal: makeGoal({ status: "completed" }),
			sourceEpisodeIds: ["ep_u1"],
		});
		expect(quarantined.status).toBe("quarantined");
	});

	test("enforces Mem^p k <= 3 cap and checks outcome vs procedural idempotency independently", async () => {
		const top = selectTopProceduralStrategies(
			[
				{ id: "s1", path: "/projects/goal-nb-p3/procedural/1.md", score: 0.4 },
				{ id: "s2", path: "/projects/goal-nb-p3/procedural/2.md", score: 0.9 },
				{ id: "s3", path: "/projects/goal-nb-p3/procedural/3.md", score: 0.7 },
				{ id: "s4", path: "/projects/goal-nb-p3/procedural/4.md", score: 0.8 },
				{ id: "s-nan", path: "/projects/goal-nb-p3/procedural/nan.md", score: Number.NaN },
			],
			{ maxItems: 10 },
		);
		expect(top.map((t) => t.id)).toEqual(["s2", "s4", "s3"]);

		const writtenRevisions = new Set<string>();
		const patches: PostGoalOutcomePatchInput[] = [];
		const consolidator = new PostGoalConsolidator({
			distillProceduralStrategy: true,
			async hasRevisionWithActor({ actorId, ownerId, vfsPath }) {
				return writtenRevisions.has(`${ownerId}::${vfsPath}::${actorId}`);
			},
			async listRecentEpisodeIds() {
				return ["ep_ok_1"];
			},
			log: logger,
			async patch(input) {
				patches.push(input);
				const resolved = resolveTargetFileMount(input.path, input.sessionId);
				writtenRevisions.add(`${resolved.ownerId}::${resolved.vfsPath}::${input.actorId}`);
			},
		});

		const goal = makeGoal({ status: "completed" });
		const baseActor = `goal-outcome:${goal.id}:${goal.status}:v${goal.version}`;
		writtenRevisions.add(`goal-nb-p3::outcome-summary.md::${baseActor}`);

		await consolidator.maybeConsolidateOutcome(goal);
		expect(patches).toHaveLength(1);
		expect(patches[0]?.path).toStartWith("/projects/goal-nb-p3/procedural/");
		expect(patches[0]?.actorId).toBe(`${baseActor}:procedural`);

		await consolidator.maybeConsolidateOutcome(goal);
		expect(patches).toHaveLength(1);
	});
});

describe("FadeMem bi-layer decay, soft supersession, Sleep-time gate & SwitchMem", () => {
	test("models SML (~5.02d) vs LML (~11.25d), promotes hot items, exempts pinned/directives, and guards NaN", () => {
		const dayMs = 86_400_000;
		const t0 = Date.parse("2026-12-01T00:00:00.000Z");
		const fiveDaysLater = t0 + 5 * dayMs;

		expect(Math.LN2 / DEFAULT_FADEMEM_PARAMS.smlBaseLambdaPerDay).toBeCloseTo(5.02, 2);
		expect(Math.LN2 / DEFAULT_FADEMEM_PARAMS.lmlBaseLambdaPerDay).toBeCloseTo(11.25, 2);

		const smlCold = evaluateFadeMemRetention(
			{
				accessTimestampsMs: [t0, Number.NaN],
				id: "m-cold",
				lastAccessedAtMs: t0,
				layer: "SML",
				relevance: 0.1,
			},
			fiveDaysLater,
		);
		expect(smlCold.exempt).toBe(false);
		expect(smlCold.nextLayer).toBe("SML");
		expect(smlCold.retention).toBeLessThan(0.75);

		const smlHot = evaluateFadeMemRetention(
			{
				accessTimestampsMs: [
					fiveDaysLater - dayMs,
					fiveDaysLater - 2 * dayMs,
					fiveDaysLater - 3 * dayMs,
				],
				id: "m-hot",
				lastAccessedAtMs: fiveDaysLater - dayMs,
				layer: "SML",
				relevance: 0.85,
			},
			fiveDaysLater,
		);
		expect(smlHot.promotedToLml).toBe(true);
		expect(smlHot.nextLayer).toBe("LML");
		expect(smlHot.retention).toBeGreaterThan(smlCold.retention);

		const pinned = evaluateFadeMemRetention(
			{
				accessTimestampsMs: [t0],
				id: "m-pinned",
				kind: "fact",
				lastAccessedAtMs: t0,
				layer: "SML",
				pinned: true,
				relevance: Number.NaN,
			},
			t0 + 90 * dayMs,
		);
		expect(pinned.exempt).toBe(true);
		expect(pinned.retention).toBe(1);
		expect(pinned.lambdaPerDay).toBe(0);
	});

	test("resolves conflicts 4-way without hard delete, gates sleep-time compute, and selects single modality", () => {
		const contra = resolveMemoryConflict4Way(
			{ id: "n1", text: "Redis cluster endpoint port 6379" },
			{ id: "n2", text: "Redis cluster endpoint port 6380" },
		);
		expect(contra.relation).toBe("contradictory");
		expect(contra.hardDelete).toBe(false);
		expect(contra.supersededById).toBe("n2");

		const compat = resolveMemoryConflict4Way(
			{ id: "n1", text: "Staging backup drill runs Sunday" },
			{ id: "n3", text: "Frontend lint uses oxlint rules" },
		);
		expect(compat.relation).toBe("compatible");
		expect(compat.hardDelete).toBe(false);

		expect(
			shouldRunSleepTimeConsolidation({
				dirtyEpisodeCount: 5,
				idleMs: 120_000,
				predictedQueryReuse: 1,
			}).shouldRun,
		).toBe(false);
		expect(
			shouldRunSleepTimeConsolidation({
				dirtyEpisodeCount: 5,
				idleMs: 120_000,
				predictedQueryReuse: 3,
			}).shouldRun,
		).toBe(true);

		expect(
			selectEpisodicMemoryModality({
				hasImage: true,
				hasSpatialOrVisualCue: true,
				hasSymbolicOrProceduralQuery: false,
			}),
		).toBe("image_only");
		expect(
			selectEpisodicMemoryModality({
				hasImage: true,
				hasSpatialOrVisualCue: true,
				hasSymbolicOrProceduralQuery: true,
			}),
		).toBe("text_only");
		expect(
			selectEpisodicMemoryModality({
				explicitlyRequestedBoth: true,
				hasImage: true,
				hasSpatialOrVisualCue: true,
				hasSymbolicOrProceduralQuery: false,
			}),
		).toBe("both");
	});
});

describe("HippoRAG 2 CSR PprAssociativeIndex, Dangling-Mass Conservation & Label Propagation", () => {
	test("surfaces multi-hop bridged passages, conserves 100% probability mass on dangling seed nodes, and reuses LRU cache", () => {
		clearPprAssociativeIndexCache();
		const passages = [
			{
				id: "p-bridge-a",
				text: "Orion gateway routes payments through relay-delta episode:ep_101",
			},
			{
				id: "p-bridge-b",
				text: "relay-delta connects directly to vault-shimmer enclave encryption",
			},
			{
				id: "p-dangling",
				text: "", // zero tokens -> out-degree 0 dangling passage node
			},
			{
				id: "p-unrelated",
				text: "Weekly cafeteria menu includes roasted vegetables and soup",
			},
		];
		const index1 = getCachedPprAssociativeIndex(passages);
		const index2 = getCachedPprAssociativeIndex(passages);
		expect(index1).toBe(index2);

		const t0 = performance.now();
		const scores = index1.score("Orion vault-shimmer", { iterations: 4 });
		const elapsedMs = performance.now() - t0;

		expect(elapsedMs).toBeLessThan(10);
		expect(scores.get("p-bridge-a") ?? 0).toBeGreaterThan(0);
		expect(scores.get("p-bridge-b") ?? 0).toBeGreaterThan(scores.get("p-unrelated") ?? 0);

		// Pure dangling seed node conserves 100% probability mass (1.0 instead of decaying to alpha=0.15)
		const danglingOnly = index1.score("", { iterations: 4, seedPassageIds: ["p-dangling"] });
		expect(danglingOnly.get("p-dangling") ?? 0).toBeCloseTo(1, 5);

		const standalone = PprAssociativeIndex.build(passages);
		expect(standalone.passageCount).toBe(4);

		const communities = propagateMemoryCommunities(passages, { iterations: 3 });
		expect(communities.get("p-bridge-a")).toBe(communities.get("p-bridge-b"));
		expect(communities.get("p-unrelated")).not.toBe(communities.get("p-bridge-a"));
	});
});
