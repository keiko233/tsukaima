import {
	computeContentOverlap,
	computeTokenSimilarity,
	extractNumericAndCodeTokens,
	tokenizeMixedText,
	verifyHumanSelfRepair,
} from "./group-proactive-tokenizer.ts";

export {
	computeContentOverlap,
	computeTokenSimilarity,
	extractNumericAndCodeTokens,
	tokenizeMixedText,
	verifyHumanSelfRepair,
};

export const PROACT_BREAKDOWN_TYPES = [
	"conflict",
	"uncertainty",
	"underspecified_plan",
	"forgotten_constraint",
	"goal_drift",
	"discussion_loop",
	"participation_imbalance",
	"risky_commitment",
] as const;
export type ProactBreakdownType = (typeof PROACT_BREAKDOWN_TYPES)[number];

export const PROACT_ABSTENTION_CATEGORIES = [
	"casual_banter",
	"active_opinion_exchange",
	"addressed_to_other_human",
	"human_self_repairing",
] as const;
export type ProactAbstentionCategory = (typeof PROACT_ABSTENTION_CATEGORIES)[number];

export interface RepairSkillContract {
	readonly breakdown: ProactBreakdownType;
	readonly objective: string;
	readonly repairSkillId: string;
	readonly stripTag: string;
}

const mkContract = (
	breakdown: ProactBreakdownType,
	repairSkillId: string,
	objective: string,
): RepairSkillContract => ({
	breakdown,
	objective,
	repairSkillId,
	stripTag: `REPAIR_SKILL:${breakdown}`,
});

/** Internal repair-skill contracts stripped before any visible chat reply is emitted. */
export const PROACT_REPAIR_SKILL_CONTRACTS: Readonly<
	Record<ProactBreakdownType, RepairSkillContract>
> = {
	conflict: mkContract(
		"conflict",
		"repair.reconcile_conflict",
		"surface_contradicting_claims_with_source_sids",
	),
	discussion_loop: mkContract(
		"discussion_loop",
		"repair.break_loop",
		"summarize_open_options_and_request_decision",
	),
	forgotten_constraint: mkContract(
		"forgotten_constraint",
		"repair.restore_constraint",
		"restate_dropped_constraint_and_check_compatibility",
	),
	goal_drift: mkContract(
		"goal_drift",
		"repair.realign_goal",
		"anchor_discussion_back_to_stated_goal",
	),
	participation_imbalance: mkContract(
		"participation_imbalance",
		"repair.balance_floor",
		"invite_unheard_stakeholder_perspective",
	),
	risky_commitment: mkContract(
		"risky_commitment",
		"repair.flag_risky_commitment",
		"highlight_irreversible_risk_before_confirmation",
	),
	uncertainty: mkContract(
		"uncertainty",
		"repair.resolve_uncertainty",
		"identify_missing_fact_or_verification_step",
	),
	underspecified_plan: mkContract(
		"underspecified_plan",
		"repair.specify_plan",
		"request_missing_owner_deadline_or_acceptance_criteria",
	),
};

export interface GroupContextTurnInput {
	readonly speaker: string;
	readonly text: string;
}
export interface NumberedGroupTurn {
	readonly sid: number;
	readonly speaker: string;
	readonly text: string;
}
export interface SharedNumberedGroupContext {
	readonly prefix: string;
	readonly resolveAnswerSids: (rawSids: readonly number[]) => readonly NumberedGroupTurn[];
	readonly turns: readonly NumberedGroupTurn[];
}

const SPOOFED_SID_MARKER_RE = /\[S(\d+)\]/giu;

const sanitizeInline = (value: string, maxChars: number): string => {
	const collapsed = value.replace(/\s+/gu, " ").trim();
	return collapsed.length <= maxChars ? collapsed : `${collapsed.slice(0, maxChars - 1)}…`;
};

const sanitizeSpeaker = (speaker: string): string => {
	const cleaned = speaker
		.replace(/[[\]:]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	return sanitizeInline(cleaned || "member", 48);
};

const sanitizeTurnText = (text: string, maxChars: number): string =>
	sanitizeInline(text.replace(SPOOFED_SID_MARKER_RE, "(S$1)"), maxChars);

/**
 * Immutable numbered group transcript (no volatile timestamps) for single-prefill KV-cache reuse.
 * Neutralizes embedded `[S<num>]` markers and speaker delimiter characters to block turn spoofing.
 */
export function buildSharedNumberedGroupContext(
	turns: readonly GroupContextTurnInput[],
	options: { readonly maxTurnChars?: number; readonly maxTurns?: number } = {},
): SharedNumberedGroupContext {
	const maxTurns = Math.max(1, Math.trunc(options.maxTurns ?? 40));
	const maxTurnChars = Math.max(16, Math.trunc(options.maxTurnChars ?? 280));
	const numbered: NumberedGroupTurn[] = turns.slice(-maxTurns).map((turn, sid) => ({
		sid,
		speaker: sanitizeSpeaker(turn.speaker),
		text: sanitizeTurnText(turn.text, maxTurnChars),
	}));
	const prefix = [
		"SHARED_GROUP_TURN_TRANSCRIPT:",
		...numbered.map((turn) => `[S${turn.sid}] ${turn.speaker}: ${turn.text}`),
	].join("\n");
	return {
		prefix,
		resolveAnswerSids: (sids) => resolveSentenceIds(numbered, sids),
		turns: numbered,
	};
}

/** Deterministically resolves integer sentence IDs, deduplicating and dropping invalid/out-of-range IDs. */
export function resolveSentenceIds(
	turns: readonly NumberedGroupTurn[],
	rawSids: readonly number[],
): readonly NumberedGroupTurn[] {
	const seen = new Set<number>();
	const resolved: NumberedGroupTurn[] = [];
	for (const sid of rawSids) {
		if (!Number.isInteger(sid) || sid < 0 || sid >= turns.length || seen.has(sid)) continue;
		seen.add(sid);
		const turn = turns[sid];
		if (turn !== undefined) resolved.push(turn);
	}
	return resolved;
}

export function buildBreakdownMonitorPrompt(shared: SharedNumberedGroupContext): string {
	return [
		shared.prefix,
		"",
		"TASK: BREAKDOWN_MONITOR",
		`Classify any active breakdown from [${PROACT_BREAKDOWN_TYPES.join(", ")}] or abstain with [${PROACT_ABSTENTION_CATEGORIES.join(", ")}].`,
		'Return only JSON: {"breakdown":null|"<type>","abstention":null|"<category>","answerSids":[0],"claimSummary":"<short>"}',
	].join("\n");
}

export function buildSelfRepairCheckPrompt(
	shared: SharedNumberedGroupContext,
	candidateClaim: string,
): string {
	const quotedClaim = JSON.stringify(sanitizeTurnText(candidateClaim, 240));
	return [
		shared.prefix,
		"",
		"TASK: SELF_REPAIR_CHECK",
		`Evaluate whether humans already resolved or corrected this claim: ${quotedClaim}`,
		'Return only JSON: {"repaired":false,"answerSids":[0],"reason":"<short>"}',
	].join("\n");
}

const REPAIR_BLOCK_INNERMOST_RE =
	/<repair_skill\b[^>]*>(?:(?!<repair_skill\b)[\s\S])*?<\/repair_skill>/giu;
const REPAIR_UNCLOSED_TAIL_RE = /<repair_skill\b[\s\S]*$/giu;
const REPAIR_ORPHAN_XML_RE = /<\/?repair_skill\b[^>]*>/giu;
const REPAIR_TAG_RE = /\[REPAIR_SKILL:[^\]]*\]?/giu;

/**
 * Loops until fixed point to strip nested, unclosed, or malformed `<repair_skill>` blocks and
 * `[REPAIR_SKILL:...]` directives before any user-visible chat message is dispatched.
 */
export function stripRepairSkillDirectives(text: string): string {
	let current = text;
	for (let pass = 0; pass < 8; pass += 1) {
		const next = current.replace(REPAIR_BLOCK_INNERMOST_RE, "").replace(REPAIR_TAG_RE, "");
		if (next === current) break;
		current = next;
	}
	return current
		.replace(REPAIR_UNCLOSED_TAIL_RE, "")
		.replace(REPAIR_ORPHAN_XML_RE, "")
		.replace(REPAIR_TAG_RE, "")
		.replace(/[ \t]{2,}/gu, " ")
		.trim();
}

export interface GroupDeferenceLedgerOptions {
	readonly claimSimilarityThreshold?: number | undefined;
	readonly cooldownTurns?: number | undefined;
	readonly duplicateInterventionThreshold?: number | undefined;
	readonly maxClaimAgeTurns?: number | undefined;
	readonly maxClaimsPerConversation?: number | undefined;
	readonly maxConversations?: number | undefined;
	readonly maxRecentInterventions?: number | undefined;
	readonly maxRecentTurns?: number | undefined;
	readonly tau?: number | undefined;
	readonly topicShiftOverlapThreshold?: number | undefined;
	readonly topicShiftWindowTurns?: number | undefined;
}

export interface GroupDeferenceEvaluationInput {
	readonly abstention?: ProactAbstentionCategory | undefined;
	readonly answerSids?: readonly number[] | undefined;
	readonly breakdown?: ProactBreakdownType | undefined;
	readonly claimText?: string | undefined;
	readonly conversationId: string;
	readonly explicitlyAddressed?: boolean | undefined;
	readonly sharedContext?: SharedNumberedGroupContext | undefined;
	readonly subsequentHumanTurns?: readonly string[] | undefined;
	readonly turnIndex: number;
}

export type GroupDeferenceDecision =
	| { readonly mode: "direct_address"; readonly shouldIntervene: true }
	| {
			readonly abstention?: ProactAbstentionCategory | undefined;
			readonly cancelledClaimId?: string | undefined;
			readonly persistence?: number | undefined;
			readonly reason:
				| "abstained"
				| "awaiting_persistence"
				| "cooldown_active"
				| "duplicate_intervention_suppressed"
				| "human_self_repaired"
				| "no_breakdown"
				| "topic_shifted";
			readonly shouldIntervene: false;
	  }
	| {
			readonly breakdown: ProactBreakdownType;
			readonly claimId: string;
			readonly mode: "proactive_repair";
			readonly persistence: number;
			readonly repairSkill: RepairSkillContract;
			readonly resolvedEvidence: readonly NumberedGroupTurn[];
			readonly shouldIntervene: true;
	  };

interface OpenClaimRecord {
	readonly breakdown: ProactBreakdownType;
	readonly claimId: string;
	readonly claimText: string;
	lastSeenTurn: number;
	persistence: number;
	readonly tokens: Set<string>;
}
interface ConversationDeferenceState {
	claims: OpenClaimRecord[];
	lastInterventionTurn: number | undefined;
	nextClaimSeq: number;
	recentInterventions: string[];
	recentTurns: string[];
}

export class GroupProactiveDeferenceLedger {
	readonly #claimSimThreshold: number;
	readonly #cooldownTurns: number;
	readonly #duplicateThreshold: number;
	readonly #maxClaimAgeTurns: number;
	readonly #maxClaims: number;
	readonly #maxConversations: number;
	readonly #maxRecentInterventions: number;
	readonly #maxRecentTurns: number;
	readonly #states = new Map<string, ConversationDeferenceState>();
	readonly #tau: number;
	readonly #topicShiftThreshold: number;
	readonly #topicShiftWindow: number;

	constructor(options: GroupDeferenceLedgerOptions = {}) {
		this.#tau = Math.max(1, Math.trunc(options.tau ?? 2));
		this.#cooldownTurns = Math.max(0, Math.trunc(options.cooldownTurns ?? 6));
		this.#claimSimThreshold = options.claimSimilarityThreshold ?? 0.6;
		this.#duplicateThreshold = options.duplicateInterventionThreshold ?? 0.5;
		this.#topicShiftThreshold = options.topicShiftOverlapThreshold ?? 0.12;
		this.#topicShiftWindow = Math.max(1, Math.trunc(options.topicShiftWindowTurns ?? 3));
		this.#maxClaimAgeTurns = Math.max(2, Math.trunc(options.maxClaimAgeTurns ?? 64));
		this.#maxConversations = Math.max(1, Math.trunc(options.maxConversations ?? 256));
		this.#maxClaims = Math.max(1, Math.trunc(options.maxClaimsPerConversation ?? 32));
		this.#maxRecentInterventions = Math.max(1, Math.trunc(options.maxRecentInterventions ?? 16));
		this.#maxRecentTurns = Math.max(
			this.#topicShiftWindow,
			Math.trunc(options.maxRecentTurns ?? 24),
		);
	}

	#getState(conversationId: string): ConversationDeferenceState {
		const existing = this.#states.get(conversationId);
		if (existing !== undefined) {
			this.#states.delete(conversationId);
			this.#states.set(conversationId, existing);
			return existing;
		}
		const created: ConversationDeferenceState = {
			claims: [],
			lastInterventionTurn: undefined,
			nextClaimSeq: 1,
			recentInterventions: [],
			recentTurns: [],
		};
		this.#states.set(conversationId, created);
		while (this.#states.size > this.#maxConversations) {
			const oldest = this.#states.keys().next().value;
			if (oldest === undefined) break;
			this.#states.delete(oldest);
		}
		return created;
	}

	recordHumanTurn(conversationId: string, text: string): void {
		const trimmed = text.trim();
		if (trimmed.length === 0) return;
		const state = this.#getState(conversationId);
		state.recentTurns.push(trimmed);
		if (state.recentTurns.length > this.#maxRecentTurns) {
			state.recentTurns.splice(0, state.recentTurns.length - this.#maxRecentTurns);
		}
	}

	recordSpokenIntervention(conversationId: string, text: string, turnIndex: number): void {
		const state = this.#getState(conversationId);
		state.lastInterventionTurn = turnIndex;
		const trimmed = text.trim();
		if (trimmed.length === 0) return;
		state.recentInterventions.push(trimmed);
		if (state.recentInterventions.length > this.#maxRecentInterventions) {
			state.recentInterventions.splice(
				0,
				state.recentInterventions.length - this.#maxRecentInterventions,
			);
		}
	}

	evaluateCandidate(input: GroupDeferenceEvaluationInput): GroupDeferenceDecision {
		if (input.explicitlyAddressed === true) {
			return { mode: "direct_address", shouldIntervene: true };
		}
		if (input.abstention !== undefined) {
			return { abstention: input.abstention, reason: "abstained", shouldIntervene: false };
		}
		const claimText = input.claimText?.trim() ?? "";
		if (input.breakdown === undefined || claimText.length === 0) {
			return { reason: "no_breakdown", shouldIntervene: false };
		}

		const state = this.#getState(input.conversationId);
		state.claims = state.claims.filter(
			(claim) =>
				input.turnIndex < claim.lastSeenTurn ||
				input.turnIndex - claim.lastSeenTurn <= this.#maxClaimAgeTurns,
		);

		const matchedIdx = state.claims.findIndex(
			(claim) => computeTokenSimilarity(claim.claimText, claimText) >= this.#claimSimThreshold,
		);
		const existing = matchedIdx >= 0 ? state.claims[matchedIdx] : undefined;

		if (
			verifyHumanSelfRepair(claimText, input.subsequentHumanTurns ?? [], this.#claimSimThreshold)
		) {
			if (matchedIdx >= 0) state.claims.splice(matchedIdx, 1);
			return {
				...(existing === undefined ? {} : { cancelledClaimId: existing.claimId }),
				reason: "human_self_repaired",
				shouldIntervene: false,
			};
		}
		if (existing !== undefined && this.#isTopicShifted(state, existing.tokens)) {
			state.claims.splice(matchedIdx, 1);
			return {
				cancelledClaimId: existing.claimId,
				reason: "topic_shifted",
				shouldIntervene: false,
			};
		}
		if (
			state.lastInterventionTurn !== undefined &&
			input.turnIndex >= state.lastInterventionTurn &&
			input.turnIndex - state.lastInterventionTurn < this.#cooldownTurns
		) {
			return { reason: "cooldown_active", shouldIntervene: false };
		}
		if (
			state.recentInterventions.some(
				(spoken) => computeTokenSimilarity(spoken, claimText) >= this.#duplicateThreshold,
			)
		) {
			return { reason: "duplicate_intervention_suppressed", shouldIntervene: false };
		}

		let active: OpenClaimRecord;
		if (existing !== undefined) {
			if (existing.lastSeenTurn < input.turnIndex) {
				existing.persistence += 1;
				existing.lastSeenTurn = input.turnIndex;
			}
			active = existing;
		} else {
			active = {
				breakdown: input.breakdown,
				claimId: `claim-${state.nextClaimSeq++}`,
				claimText,
				lastSeenTurn: input.turnIndex,
				persistence: 1,
				tokens: tokenizeMixedText(claimText),
			};
			state.claims.push(active);
			if (state.claims.length > this.#maxClaims) state.claims.shift();
		}

		if (active.persistence < this.#tau) {
			return {
				persistence: active.persistence,
				reason: "awaiting_persistence",
				shouldIntervene: false,
			};
		}
		const resolvedEvidence =
			input.sharedContext !== undefined && input.answerSids !== undefined
				? input.sharedContext.resolveAnswerSids(input.answerSids)
				: [];
		const activeIdx = state.claims.indexOf(active);
		if (activeIdx >= 0) state.claims.splice(activeIdx, 1);
		return {
			breakdown: input.breakdown,
			claimId: active.claimId,
			mode: "proactive_repair",
			persistence: active.persistence,
			repairSkill: PROACT_REPAIR_SKILL_CONTRACTS[input.breakdown],
			resolvedEvidence,
			shouldIntervene: true,
		};
	}

	#isTopicShifted(state: ConversationDeferenceState, claimTokens: ReadonlySet<string>): boolean {
		if (state.recentTurns.length < this.#topicShiftWindow || claimTokens.size === 0) return false;
		const windowTokens = tokenizeMixedText(
			state.recentTurns.slice(-this.#topicShiftWindow).join(" "),
		);
		return computeContentOverlap(claimTokens, windowTokens) < this.#topicShiftThreshold;
	}

	openClaimCount(conversationId: string): number {
		return this.#states.get(conversationId)?.claims.length ?? 0;
	}

	get size(): number {
		return this.#states.size;
	}
}
