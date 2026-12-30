import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	GOAL_STEP_EVENT_MAX_PAYLOAD_BYTES,
	GOAL_STEP_EVENT_MAX_PER_GOAL,
	GOAL_STEP_EVENT_SUMMARY_MAX_CHARS,
	goalStepEventPayloadSchema,
} from "@tsukaima/contracts";
import { migrateDomainDatabase, openDomainDatabase, type TsukaimaDatabase } from "@tsukaima/db";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import {
	fastPathModelTraceFields,
	GoalStepTracer,
	plannerToolTraceInput,
	sanitizeGoalStepSummary,
} from "../src/services/goals/goal-step-trace.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		await rm(tempDirs.pop()!, { force: true, recursive: true });
	}
});

async function withRepo(run: (repo: GoalRepository, db: TsukaimaDatabase) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goal-step-trace-"));
	tempDirs.push(dir);
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	await run(new GoalRepository(() => db), db);
}

function createGoal(repo: GoalRepository) {
	return repo.create({
		adapterKind: "device",
		allowedCapabilities: ["device.control"],
		budget: {
			maxActions: 10,
			maxConsecutiveFailures: 3,
			maxCostUsd: 1,
			maxIdleMs: 60_000,
			maxModelTurns: 10,
			maxWallTimeMs: 60_000,
		},
		checklist: [],
		constraints: [],
		objective: "Synthetic trace goal",
		ownership: {
			originChatKind: "webui",
			ownerDisplayName: "Admin",
			ownerIsAdmin: true,
			ownerPlatformId: "admin-1",
			ownerUserId: "user-admin-1",
		},
		parentChatObjectId: null,
		parentSessionId: null,
		stage: "operating",
		stopPolicy: {
			mode: "complete_when_done",
			onBudgetExhausted: "pause",
			pauseOnHumanTakeover: true,
		},
		targetId: "linux:synthetic",
		title: "Synthetic trace goal",
	}).goal;
}

describe("Goal step trace", () => {
	test("sanitizes inline image data and truncates summaries", () => {
		const base64 = "A".repeat(200);
		const sanitized = sanitizeGoalStepSummary(`saw data:image/png;base64,${base64} and ${base64}`);
		expect(sanitized).not.toContain(base64);
		expect(sanitized).toContain("[redacted]");
		expect(sanitizeGoalStepSummary("word ".repeat(200)).length).toBe(
			GOAL_STEP_EVENT_SUMMARY_MAX_CHARS,
		);
		expect(sanitizeGoalStepSummary("   ", "fallback")).toBe("fallback");
	});

	test("records per-source monotonic indices without bumping the goal version", async () => {
		await withRepo(async (repo) => {
			const goal = createGoal(repo);
			const before = repo.get(goal.id)!.version;
			const tracer = new GoalStepTracer(repo);
			const first = tracer.record(goal.id, {
				durationMs: 5,
				kind: "tool",
				ok: true,
				source: "planner",
				summary: "device_observe completed",
				toolName: "device_observe",
			});
			const second = tracer.record(goal.id, {
				durationMs: 7,
				...fastPathModelTraceFields({
					modelId: "synthetic-vision",
					providerId: "synthetic-provider",
					source: "policy",
				}),
				inputTokens: 1_200,
				kind: "decision",
				outputTokens: 40,
				source: "fast_path",
				summary: "chose e001",
			});
			const third = tracer.record(goal.id, {
				durationMs: 3,
				kind: "tool",
				ok: false,
				source: "planner",
				summary: "device_act failed",
				toolName: "device_act",
			});
			expect([first, second, third].every((event) => event?.eventType === "step")).toBe(true);
			expect(goalStepEventPayloadSchema.parse(first?.payload).index).toBe(1);
			expect(goalStepEventPayloadSchema.parse(second?.payload)).toMatchObject({
				index: 1,
				modelId: "synthetic-vision",
				modelRole: "decision.fast",
				modelSource: "policy",
				providerId: "synthetic-provider",
				source: "fast_path",
			});
			expect(goalStepEventPayloadSchema.parse(third?.payload).index).toBe(2);
			expect(repo.get(goal.id)!.version).toBe(before);

			// A fresh tracer (restart) resumes indices from persisted events.
			const resumed = new GoalStepTracer(repo).record(goal.id, {
				durationMs: 1,
				kind: "tool",
				ok: true,
				source: "planner",
				summary: "device_observe completed",
			});
			expect(goalStepEventPayloadSchema.parse(resumed?.payload).index).toBe(3);
		});
	});

	test("ring-limits step events per goal and keeps payloads small", async () => {
		await withRepo(async (repo) => {
			const goal = createGoal(repo);
			const tracer = new GoalStepTracer(repo);
			const total = GOAL_STEP_EVENT_MAX_PER_GOAL + 25;
			for (let step = 0; step < total; step += 1) {
				tracer.record(goal.id, {
					durationMs: 1,
					kind: "action",
					ok: true,
					source: "fast_path",
					summary: `step ${step} ${"word ".repeat(100)}`,
				});
			}
			const events = repo.listEvents(goal.id, 0, 200, true).filter((e) => e.eventType === "step");
			expect(events.length).toBeLessThanOrEqual(GOAL_STEP_EVENT_MAX_PER_GOAL);
			const recent = repo.listRecentStepEvents(goal.id, 5);
			expect(recent).toHaveLength(5);
			const lastIndex = goalStepEventPayloadSchema.parse(recent.at(-1)?.payload).index;
			expect(lastIndex).toBe(total);
			for (const event of recent) {
				expect(JSON.stringify(event.payload).length).toBeLessThanOrEqual(
					GOAL_STEP_EVENT_MAX_PAYLOAD_BYTES,
				);
			}
		});
	});

	test("rejects inline screenshot data and only traces finished planner tool calls", () => {
		expect(
			goalStepEventPayloadSchema.safeParse({
				durationMs: 1,
				index: 1,
				kind: "observe",
				screenshotRef: "data:image/png;base64,AAAA",
				source: "planner",
				summary: "bad",
			}).success,
		).toBe(false);
		expect(
			plannerToolTraceInput({ phase: "started", toolName: "device_observe" } as never),
		).toBeUndefined();
		expect(
			plannerToolTraceInput({
				durationMs: 3,
				ok: true,
				phase: "finished",
				toolName: "mcp.gflow.gflow_generate_video",
			} as never),
		).toMatchObject({
			durationMs: 3,
			kind: "tool",
			ok: true,
			source: "planner",
			toolName: "mcp.gflow.gflow_generate_video",
		});
		expect(
			plannerToolTraceInput({
				durationMs: 3,
				errorCode: "timeout",
				ok: false,
				phase: "finished",
				toolName: "device_act",
			} as never),
		).toMatchObject({ errorCode: "timeout", ok: false, source: "planner", toolName: "device_act" });
	});

	test("traces canonical plugin, MCP, and channel tool names", () => {
		expect(
			plannerToolTraceInput({
				durationMs: 5,
				ok: true,
				phase: "finished",
				toolName: "device-control.act",
			} as never),
		).toMatchObject({ kind: "tool", ok: true, toolName: "device-control.act" });
		expect(
			plannerToolTraceInput({
				durationMs: 7,
				ok: false,
				phase: "finished",
				toolName: "onebot-napcat.send",
			} as never),
		).toMatchObject({
			durationMs: 7,
			errorCode: "tool_failed",
			kind: "tool",
			ok: false,
			toolName: "onebot-napcat.send",
		});
		expect(
			plannerToolTraceInput({
				durationMs: 1,
				ok: true,
				phase: "finished",
				toolName: "   ",
			} as never),
		).toBeUndefined();
	});
});
