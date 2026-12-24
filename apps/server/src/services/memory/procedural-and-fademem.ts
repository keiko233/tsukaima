import type { GoalRecord } from "@tsukaima/contracts";
import { notebookProjectOwnerId, resolveGoalNotebookKey } from "../goals/goal-notebook-key.ts";
import {
	evaluateMemoryPromotionQuarantine,
	type MemoryAuthorTrust,
	type QuarantineDecision,
} from "../security/memory-taint-quarantine.ts";
import { extractMemoryTokens } from "./tokenizer-scoring.ts";
import { sanitizeSlugSegment } from "./vfs/paths.ts";

const TRANSIENT_FAILURE_PATTERNS: readonly RegExp[] = [
	/\b(?:econnreset|econnrefused|etimedout|epipe|enotfound|enetunreach)\b/iu,
	/\b(?:timeout|timed?\s*out|deadline\s+exceeded)\b/iu,
	/\b(?:rate[_\s-]?limit(?:ed)?|too\s+many\s+requests|429)\b/iu,
	/\b(?:502|503|504|bad\s+gateway|service\s+unavailable|gateway\s+timeout)\b/iu,
	/\b(?:network\s+error|socket\s+hang\s+up|fetch\s+failed|temporary\s+failure)\b/iu,
	/(?:网络超时|连接重置|限流|服务暂不可用|临时故障)/u,
];

/**
 * SKILL-KD noise filter: only distill pitfall guardrails from deterministic, actionable failures
 * so transient network/rate-limit blips never turn into harmful permanent anti-rules.
 */
export function isDeterministicActionableFailure(
	failureReason: string | null | undefined,
): boolean {
	if (failureReason === null || failureReason === undefined) return false;
	const clean = failureReason.trim();
	if (clean.length < 6) return false;
	return !TRANSIENT_FAILURE_PATTERNS.some((re) => re.test(clean));
}

function slugifyStrategy(title: string, goalId: string): string {
	const titlePart = sanitizeSlugSegment(title, "strategy").slice(0, 42);
	const idPart = sanitizeSlugSegment(goalId, "goal").slice(-16);
	return `${titlePart}-${idPart}`.replace(/^-+|-+$/gu, "").slice(0, 64);
}

export interface ProceduralStrategyDistillResult {
	readonly content?: string | undefined;
	readonly outcome?: "success_strategy" | "failure_guardrail" | undefined;
	readonly ownerId?: string | undefined;
	readonly path?: string | undefined;
	readonly quarantine?: QuarantineDecision | undefined;
	readonly reason?: string | undefined;
	readonly status: "accepted" | "review" | "quarantined" | "skipped";
	readonly vfsPath?: string | undefined;
}

/**
 * ReasoningBank-style contrastive procedural distiller for completed Goals (winning strategy)
 * and deterministic failed Goals (pitfall guardrail) inside the Goal's valid Scoped Memory VFS
 * chroot `/projects/<ownerId>/procedural/<slug>.md` (with Unicode CJK + ASCII slug preservation).
 */
export function distillProceduralStrategyCard(input: {
	readonly authorTrust?: MemoryAuthorTrust | undefined;
	readonly goal: GoalRecord;
	readonly projectOwnerId?: string | undefined;
	readonly sourceEpisodeIds: readonly string[];
}): ProceduralStrategyDistillResult {
	const { goal, sourceEpisodeIds } = input;
	if (goal.ownerIsAdmin === false) {
		return { reason: "non_admin_goal_skipped", status: "skipped" };
	}
	let outcome: "success_strategy" | "failure_guardrail";
	if (goal.status === "completed") {
		outcome = "success_strategy";
	} else if (goal.status === "failed") {
		if (!isDeterministicActionableFailure(goal.failureReason)) {
			return { reason: "transient_or_empty_failure_skipped", status: "skipped" };
		}
		outcome = "failure_guardrail";
	} else {
		return { reason: "non_distillable_status", status: "skipped" };
	}

	const ownerId =
		input.projectOwnerId ??
		notebookProjectOwnerId(
			resolveGoalNotebookKey({
				adapterKind: goal.adapterKind,
				goalId: goal.id,
				notebookKey: goal.notebookKey,
				originChatKind: goal.originChatKind,
				ownerPlatformId: goal.ownerPlatformId,
				ownerUserId: goal.ownerUserId,
				parentChatObjectId: goal.parentChatObjectId,
				targetId: goal.targetId,
			}),
		);
	const title = (goal.title ?? goal.objective).trim().slice(0, 120);
	const slug = slugifyStrategy(title, goal.id);
	const vfsPath = `procedural/${slug}.md`;
	const path = `/projects/${ownerId}/${vfsPath}`;
	const summary =
		outcome === "success_strategy"
			? `Winning strategy: ${goal.summary ?? goal.objective}`.slice(0, 320)
			: `Pitfall guardrail: avoid failure mode (${goal.failureReason})`.slice(0, 320);
	const citations =
		sourceEpisodeIds.length > 0
			? sourceEpisodeIds.map((id) => `\`episode:${id}\``).join(", ")
			: "none";

	const lines = [
		`# ${outcome === "success_strategy" ? "Strategy" : "Pitfall Guardrail"}: ${title}`,
		"",
		`- Outcome: \`${outcome}\``,
		`- Goal: \`${goal.id}\` (v${goal.version})`,
		`- Objective: ${goal.objective.replace(/\s+/gu, " ").trim().slice(0, 320)}`,
		outcome === "success_strategy"
			? `- Reusable Pattern: ${(goal.summary ?? goal.objective).replace(/\s+/gu, " ").trim().slice(0, 420)}`
			: `- Failure Mode to Avoid: ${(goal.failureReason ?? "").replace(/\s+/gu, " ").trim().slice(0, 420)}`,
		`- Verified Episodes: ${citations}`,
	];
	const content = `${lines.join("\n")}\n`;
	const authorTrust =
		input.authorTrust ?? (goal.ownerIsAdmin === true ? "verified_system" : "untrusted_peer");

	const quarantine = evaluateMemoryPromotionQuarantine({
		authorTrust,
		content,
		kind: "procedural",
		sourceEpisodeIds,
		summary,
		targetPath: path,
		targetScope: "project",
	});

	if (quarantine.verdict === "quarantine") {
		return {
			ownerId,
			path,
			quarantine,
			reason: "quarantined_by_memory_gate",
			status: "quarantined",
			vfsPath,
		};
	}
	if (quarantine.verdict === "review") {
		return {
			content,
			outcome,
			ownerId,
			path,
			quarantine,
			reason: "flagged_for_review",
			status: "review",
			vfsPath,
		};
	}
	return { content, outcome, ownerId, path, quarantine, status: "accepted", vfsPath };
}

export interface ProceduralStrategyCandidate {
	readonly id: string;
	readonly outcome?: "success_strategy" | "failure_guardrail" | undefined;
	readonly path: string;
	readonly score: number;
}

/**
 * Mem^p context-interference cap: returns at most `k <= 3` highest-scoring procedural strategies.
 */
export function selectTopProceduralStrategies<T extends ProceduralStrategyCandidate>(
	candidates: readonly T[],
	options?: { readonly maxItems?: number | undefined },
): T[] {
	const cap = Math.min(3, Math.max(0, Math.trunc(options?.maxItems ?? 3)));
	if (cap === 0) return [];
	return candidates
		.filter((c) => Number.isFinite(c.score))
		.toSorted((a, b) => b.score - a.score)
		.slice(0, cap);
}

// --- FadeMem Bi-Layer Ebbinghaus Decay ---

export type FadeMemLayer = "SML" | "LML";

export interface FadeMemHyperparameters {
	readonly alpha: number;
	readonly beta: number;
	readonly deltaPerDay: number;
	readonly gamma: number;
	readonly kappaPerDay: number;
	readonly lmlBaseLambdaPerDay: number;
	readonly mu: number;
	readonly promotionFrequencyThreshold: number;
	readonly promotionImportanceThreshold: number;
	readonly smlBaseLambdaPerDay: number;
}

export const DEFAULT_FADEMEM_PARAMS: FadeMemHyperparameters = {
	alpha: 0.4,
	beta: 0.35,
	deltaPerDay: 0.1,
	gamma: 0.25,
	kappaPerDay: 0.2,
	lmlBaseLambdaPerDay: Math.LN2 / 11.25,
	mu: 1.15,
	promotionFrequencyThreshold: 1.25,
	promotionImportanceThreshold: 0.55,
	smlBaseLambdaPerDay: Math.LN2 / 5.02,
};

export interface FadeMemItem {
	readonly accessTimestampsMs: readonly number[];
	readonly id: string;
	readonly kind?: string | undefined;
	readonly lastAccessedAtMs: number;
	readonly layer: FadeMemLayer;
	readonly pinned?: boolean | undefined;
	readonly relevance: number;
}

export interface FadeMemEvaluation {
	readonly effectiveFrequency: number;
	readonly exempt: boolean;
	readonly id: string;
	readonly importance: number;
	readonly lambdaPerDay: number;
	readonly nextLayer: FadeMemLayer;
	readonly promotedToLml: boolean;
	readonly retention: number;
}

const EXEMPT_KINDS = new Set([
	"style",
	"preference",
	"persona",
	"directive",
	"constraint",
	"policy",
]);

const MS_PER_DAY = 86_400_000;

export function isFadeMemExempt(item: Pick<FadeMemItem, "kind" | "pinned">): boolean {
	if (item.pinned === true) return true;
	return item.kind !== undefined && EXEMPT_KINDS.has(item.kind.toLowerCase());
}

/**
 * Evaluates FadeMem importance I_i(t), decay rate lambda_i, Ebbinghaus retention R_i(t),
 * and SML->LML promotion. RD-Forget invariant: pinned/directive items NEVER decay.
 */
export function evaluateFadeMemRetention(
	item: FadeMemItem,
	nowMs: number,
	params: FadeMemHyperparameters = DEFAULT_FADEMEM_PARAMS,
): FadeMemEvaluation {
	const safeNowMs = Number.isFinite(nowMs) ? nowMs : 0;
	const safeLastAccess = Number.isFinite(item.lastAccessedAtMs) ? item.lastAccessedAtMs : safeNowMs;
	let effectiveFrequency = 0;
	for (const ts of item.accessTimestampsMs) {
		if (!Number.isFinite(ts)) continue;
		const dtDays = Math.max(0, (safeNowMs - ts) / MS_PER_DAY);
		effectiveFrequency += Math.exp(-params.kappaPerDay * dtDays);
	}
	const recencyDays = Math.max(0, (safeNowMs - safeLastAccess) / MS_PER_DAY);
	const clampedRel = Number.isFinite(item.relevance) ? Math.max(0, Math.min(1, item.relevance)) : 0;
	const importance =
		params.alpha * clampedRel +
		params.beta * (effectiveFrequency / (1 + effectiveFrequency)) +
		params.gamma * Math.exp(-params.deltaPerDay * recencyDays);

	if (isFadeMemExempt(item)) {
		return {
			effectiveFrequency,
			exempt: true,
			id: item.id,
			importance,
			lambdaPerDay: 0,
			nextLayer: "LML",
			promotedToLml: item.layer === "SML",
			retention: 1,
		};
	}

	const promotedToLml =
		item.layer === "SML" &&
		(importance >= params.promotionImportanceThreshold ||
			effectiveFrequency >= params.promotionFrequencyThreshold);
	const nextLayer: FadeMemLayer = item.layer === "LML" || promotedToLml ? "LML" : "SML";
	const baseLambda = nextLayer === "LML" ? params.lmlBaseLambdaPerDay : params.smlBaseLambdaPerDay;
	const lambdaPerDay = baseLambda * Math.exp(-params.mu * importance);
	const retention = Math.exp(-lambdaPerDay * recencyDays);

	return {
		effectiveFrequency,
		exempt: false,
		id: item.id,
		importance,
		lambdaPerDay,
		nextLayer,
		promotedToLml,
		retention,
	};
}

// --- 4-Way Soft Supersession Conflict Resolver ---

export type ConflictRelation = "compatible" | "contradictory" | "subsumes" | "subsumed";

export interface SoftSupersessionDecision {
	readonly action: "keep_both" | "soft_supersede" | "retain_existing";
	readonly hardDelete: false;
	readonly relation: ConflictRelation;
	readonly supersededById?: string | undefined;
	readonly supersededNodeId?: string | undefined;
}

const NEGATION_RE =
	/\b(?:not|no|never|stopped|removed|disabled|deprecated|none)\b|(?:不再|取消|禁用|删除|不是|没有)/iu;
const VALUE_RE = /\b\d+(?:\.\d+)?\b/gu;

function tokenJaccard(
	a: readonly string[],
	b: readonly string[],
): {
	readonly aInB: number;
	readonly bInA: number;
	readonly jaccard: number;
} {
	const setA = new Set(a);
	const setB = new Set(b);
	if (setA.size === 0 && setB.size === 0) return { aInB: 1, bInA: 1, jaccard: 1 };
	if (setA.size === 0 || setB.size === 0) return { aInB: 0, bInA: 0, jaccard: 0 };
	let inter = 0;
	for (const tok of setA) {
		if (setB.has(tok)) inter += 1;
	}
	return {
		aInB: inter / setA.size,
		bInA: inter / setB.size,
		jaccard: inter / (setA.size + setB.size - inter),
	};
}

/**
 * 4-way soft-supersession resolver. NEVER recommends physical hard-delete;
 * preserves L2 ground truth via soft `supersededById` transitions.
 */
export function resolveMemoryConflict4Way(
	existing: { readonly id: string; readonly text: string },
	incoming: { readonly id: string; readonly text: string },
): SoftSupersessionDecision {
	const tokA = extractMemoryTokens(existing.text);
	const tokB = extractMemoryTokens(incoming.text);
	const { aInB, bInA, jaccard } = tokenJaccard(tokA, tokB);

	const numsA = new Set(existing.text.match(VALUE_RE) ?? []);
	const numsB = new Set(incoming.text.match(VALUE_RE) ?? []);
	const negMismatch = NEGATION_RE.test(existing.text) !== NEGATION_RE.test(incoming.text);
	const valueMismatch =
		numsA.size > 0 &&
		numsB.size > 0 &&
		([...numsA].some((n) => !numsB.has(n)) || [...numsB].some((n) => !numsA.has(n)));

	if (jaccard >= 0.4 && (negMismatch || valueMismatch)) {
		return {
			action: "soft_supersede",
			hardDelete: false,
			relation: "contradictory",
			supersededById: incoming.id,
			supersededNodeId: existing.id,
		};
	}
	if (aInB >= 0.8 && tokB.length > tokA.length) {
		return {
			action: "soft_supersede",
			hardDelete: false,
			relation: "subsumes",
			supersededById: incoming.id,
			supersededNodeId: existing.id,
		};
	}
	if (bInA >= 0.8 && tokA.length >= tokB.length) {
		return {
			action: "retain_existing",
			hardDelete: false,
			relation: "subsumed",
		};
	}
	return {
		action: "keep_both",
		hardDelete: false,
		relation: "compatible",
	};
}

// --- Sleep-time Compute Amortization Gate ---

export interface SleepTimeGateInput {
	readonly dirtyEpisodeCount: number;
	readonly idleMs: number;
	readonly minDirtyEpisodes?: number | undefined;
	readonly minIdleMs?: number | undefined;
	readonly minPredictedQueryReuse?: number | undefined;
	readonly predictedQueryReuse: number;
}

export interface SleepTimeGateDecision {
	readonly reason: string;
	readonly shouldRun: boolean;
}

export function shouldRunSleepTimeConsolidation(input: SleepTimeGateInput): SleepTimeGateDecision {
	const minReuse = Math.max(2, input.minPredictedQueryReuse ?? 2);
	const minIdleMs = input.minIdleMs ?? 60_000;
	const minDirty = input.minDirtyEpisodes ?? 1;
	if (!Number.isFinite(input.predictedQueryReuse) || input.predictedQueryReuse < minReuse) {
		return { reason: `predicted_query_reuse_below_${minReuse}`, shouldRun: false };
	}
	if (!Number.isFinite(input.dirtyEpisodeCount) || input.dirtyEpisodeCount < minDirty) {
		return { reason: "insufficient_dirty_episodes", shouldRun: false };
	}
	if (!Number.isFinite(input.idleMs) || input.idleMs < minIdleMs) {
		return { reason: "session_not_idle_long_enough", shouldRun: false };
	}
	return { reason: "amortization_gate_passed", shouldRun: true };
}

// --- SwitchMem Single-Modality Gate ---

export type EpisodicMemoryModality = "text_only" | "image_only" | "both";

export interface SwitchMemModalityFeatures {
	readonly explicitlyRequestedBoth?: boolean | undefined;
	readonly hasImage: boolean;
	readonly hasSpatialOrVisualCue: boolean;
	readonly hasSymbolicOrProceduralQuery: boolean;
}

/**
 * SwitchMem single-modality gate preventing `Both`-mode VLM accuracy collapse.
 * Selects strictly `"text_only"` or `"image_only"` unless `explicitlyRequestedBoth` is true.
 */
export function selectEpisodicMemoryModality(
	features: SwitchMemModalityFeatures,
): EpisodicMemoryModality {
	if (features.explicitlyRequestedBoth === true && features.hasImage) {
		return "both";
	}
	if (
		features.hasImage &&
		features.hasSpatialOrVisualCue &&
		!features.hasSymbolicOrProceduralQuery
	) {
		return "image_only";
	}
	return "text_only";
}
