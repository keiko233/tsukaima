import {
	evaluateCommitJitDeviceGuard,
	type CommitJitGuardDecision,
	type CommitJitGuardInput,
	type CommitJitObservationSnapshot,
	type CommitJitReceiptKind,
	type CommitJitVisualDiff,
} from "./commit-jit-guard.ts";

export {
	evaluateCommitJitDeviceGuard,
	type CommitJitGuardDecision,
	type CommitJitGuardInput,
	type CommitJitObservationSnapshot,
	type CommitJitReceiptKind,
	type CommitJitVisualDiff,
};

export type DuplexControlSymbol = "<|speak|>" | "<|listen|>" | "<|delegate|>" | "<|wait|>";

export const DEFAULT_BACKCHANNEL_MAX_DURATION_MS = 600;
export const DEFAULT_SLOW_TASK_BUDGET_MS = 4_500;
export const REDUNDANT_DELEGATION_PENALTY = 0.2;

const BACKCHANNEL_TOKENS = new Set([
	"嗯",
	"嗯嗯",
	"哦",
	"哦哦",
	"好",
	"好的",
	"啊",
	"对",
	"是",
	"行",
	"呃",
	"uh-huh",
	"uhhuh",
	"mm-hmm",
	"mmhmm",
	"mhm",
	"hmm",
	"yeah",
	"yep",
	"yup",
	"ok",
	"okay",
	"right",
	"sure",
	"got it",
]);
const BARGE_IN_DIRECTIVE_RE =
	/(?:不对|不是|等等|等一下|停下?|暂停|中止|终止|慢点|不行|打住|别|不要|取消|重来|重写|改成|换成|先停|算了|\b(?:wait|stop|hold|no|nope|cancel|abort|halt|freeze|quit|enough|undo|actually|instead|don'?t|never\s*mind|pause)\b)/iu;

export interface InterruptionClassificationInput {
	readonly durationMs: number;
	readonly text: string;
}
export interface InterruptionClassification {
	readonly controlSymbol: DuplexControlSymbol;
	readonly kind: "backchannel" | "barge_in";
	readonly reason: string;
	readonly shouldCancelSlowTasks: boolean;
}

/** Brief (<= 600ms) acknowledgment tokens pass as non-interrupting backchannels; directives/sustained speech barge in. */
export function classifyRealtimeInterruption(
	input: InterruptionClassificationInput,
	maxBackchannelDurationMs = DEFAULT_BACKCHANNEL_MAX_DURATION_MS,
): InterruptionClassification {
	const normalized = input.text
		.toLowerCase()
		.replace(/[.,!?;:~。，！？；：～…]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	const durationMs = Number.isFinite(input.durationMs) ? Math.max(0, input.durationMs) : 0;
	if (normalized.length > 0 && BARGE_IN_DIRECTIVE_RE.test(normalized)) {
		return {
			controlSymbol: "<|listen|>",
			kind: "barge_in",
			reason: "directive_or_correction_token",
			shouldCancelSlowTasks: true,
		};
	}
	if (durationMs <= maxBackchannelDurationMs) {
		if (normalized.length === 0) {
			return {
				controlSymbol: "<|wait|>",
				kind: "backchannel",
				reason: "brief_non_lexical_audio",
				shouldCancelSlowTasks: false,
			};
		}
		const parts = normalized.split(" ");
		if (
			BACKCHANNEL_TOKENS.has(normalized) ||
			(parts.length <= 2 && parts.every((p) => BACKCHANNEL_TOKENS.has(p)))
		) {
			return {
				controlSymbol: "<|wait|>",
				kind: "backchannel",
				reason: "brief_acknowledgment_backchannel",
				shouldCancelSlowTasks: false,
			};
		}
	}
	return {
		controlSymbol: "<|listen|>",
		kind: "barge_in",
		reason: durationMs > maxBackchannelDurationMs ? "sustained_speech" : "substantive_utterance",
		shouldCancelSlowTasks: true,
	};
}

export interface DuplexTaskFence {
	readonly referenceFrameSeq: number;
	readonly speechEpoch: number;
	readonly turnFenceId: number;
}
export interface DuplexSlowTaskRecord {
	readonly abortController: AbortController;
	readonly controlSymbol: "<|delegate|>";
	readonly deadlineMs: number;
	readonly fence: DuplexTaskFence;
	readonly label?: string | undefined;
	status: "cancelled" | "completed" | "expired" | "running";
	readonly streamedChunks: string[];
	readonly taskId: string;
	readonly toolBacked: boolean;
}
export interface DuplexDelegationMetrics {
	readonly costPenalty: number;
	readonly delegationCount: number;
	readonly effectiveToolDelegations: number;
	readonly efficiencyScore: number;
	readonly redundantDelegations: number;
}
interface SessionState {
	delegationCount: number;
	effectiveToolDelegations: number;
	lastReferenceFrameSeq: number;
	nextTaskSeq: number;
	redundantDelegations: number;
	speechEpoch: number;
	tasks: Map<string, DuplexSlowTaskRecord>;
	turnFenceId: number;
}
export interface DuplexFastSlowCoordinatorOptions {
	readonly chunkSizeTokens?: number | undefined;
	readonly maxSessions?: number | undefined;
	readonly maxTasksPerSession?: number | undefined;
	readonly now?: (() => number) | undefined;
	readonly taskBudgetMs?: number | undefined;
}
export interface DispatchSlowTaskInput {
	readonly label?: string | undefined;
	readonly nowMs?: number | undefined;
	readonly referenceFrameSeq: number;
	readonly sessionId: string;
	readonly toolBacked: boolean;
}
export interface PushResultChunkInput {
	readonly fence: DuplexTaskFence;
	readonly isFinal?: boolean | undefined;
	readonly nowMs?: number | undefined;
	readonly sessionId: string;
	readonly taskId: string;
	readonly tokens: readonly string[];
}
export type PushResultChunkOutcome =
	| {
			readonly acceptedChunks: readonly string[];
			readonly ok: true;
			readonly status: "completed" | "running";
	  }
	| {
			readonly ok: false;
			readonly reason:
				| "STALE_TURN_FENCE"
				| "TASK_BUDGET_EXCEEDED"
				| "TASK_CANCELLED"
				| "TASK_NOT_FOUND";
	  };

/** Full-duplex System-1/System-2 coordinator with monotonic turn fences, <= 4.5s budget, and SALMONN-duo metrics. */
export class DuplexFastSlowCoordinator {
	readonly #chunkSizeTokens: number;
	readonly #maxSessions: number;
	readonly #maxTasksPerSession: number;
	readonly #now: () => number;
	readonly #sessions = new Map<string, SessionState>();
	readonly #taskBudgetMs: number;

	constructor(options: DuplexFastSlowCoordinatorOptions = {}) {
		this.#chunkSizeTokens = Math.max(1, Math.trunc(options.chunkSizeTokens ?? 8));
		this.#maxSessions = Math.max(1, Math.trunc(options.maxSessions ?? 128));
		this.#maxTasksPerSession = Math.max(1, Math.trunc(options.maxTasksPerSession ?? 32));
		this.#now = options.now ?? Date.now;
		this.#taskBudgetMs = Math.min(
			DEFAULT_SLOW_TASK_BUDGET_MS,
			Math.max(100, Math.trunc(options.taskBudgetMs ?? DEFAULT_SLOW_TASK_BUDGET_MS)),
		);
	}

	#abortRunningTasks(session: SessionState, reason: string): void {
		for (const task of session.tasks.values()) {
			if (task.status === "running") {
				task.status = "cancelled";
				task.abortController.abort(reason);
			}
		}
	}

	#getSession(sessionId: string): SessionState {
		const existing = this.#sessions.get(sessionId);
		if (existing !== undefined) {
			this.#sessions.delete(sessionId);
			this.#sessions.set(sessionId, existing);
			return existing;
		}
		const created: SessionState = {
			delegationCount: 0,
			effectiveToolDelegations: 0,
			lastReferenceFrameSeq: 0,
			nextTaskSeq: 1,
			redundantDelegations: 0,
			speechEpoch: 0,
			tasks: new Map(),
			turnFenceId: 1,
		};
		this.#sessions.set(sessionId, created);
		while (this.#sessions.size > this.#maxSessions) {
			const oldest = this.#sessions.keys().next().value;
			if (oldest === undefined) break;
			const evicted = this.#sessions.get(oldest);
			if (evicted !== undefined) {
				this.#abortRunningTasks(evicted, "session_evicted");
			}
			this.#sessions.delete(oldest);
		}
		return created;
	}

	currentFence(sessionId: string): DuplexTaskFence {
		const s = this.#getSession(sessionId);
		return {
			referenceFrameSeq: s.lastReferenceFrameSeq,
			speechEpoch: s.speechEpoch,
			turnFenceId: s.turnFenceId,
		};
	}

	dispatchSlowTask(input: DispatchSlowTaskInput): DuplexSlowTaskRecord {
		const s = this.#getSession(input.sessionId);
		const nowMs = input.nowMs ?? this.#now();
		s.lastReferenceFrameSeq = Math.max(s.lastReferenceFrameSeq, input.referenceFrameSeq);
		s.delegationCount += 1;
		if (input.toolBacked) s.effectiveToolDelegations += 1;
		else s.redundantDelegations += 1;
		const taskId = `slow-${s.nextTaskSeq++}`;
		const record: DuplexSlowTaskRecord = {
			abortController: new AbortController(),
			controlSymbol: "<|delegate|>",
			deadlineMs: nowMs + this.#taskBudgetMs,
			fence: {
				referenceFrameSeq: input.referenceFrameSeq,
				speechEpoch: s.speechEpoch,
				turnFenceId: s.turnFenceId,
			},
			...(input.label === undefined ? {} : { label: input.label }),
			status: "running",
			streamedChunks: [],
			taskId,
			toolBacked: input.toolBacked,
		};
		s.tasks.set(taskId, record);
		while (s.tasks.size > this.#maxTasksPerSession) {
			const oldest = s.tasks.keys().next().value;
			if (oldest === undefined) break;
			const evictedTask = s.tasks.get(oldest);
			if (evictedTask !== undefined && evictedTask.status === "running") {
				evictedTask.status = "cancelled";
				evictedTask.abortController.abort("task_evicted");
			}
			s.tasks.delete(oldest);
		}
		return record;
	}

	handleUserUtterance(input: {
		readonly durationMs: number;
		readonly sessionId: string;
		readonly speechEpoch?: number | undefined;
		readonly text: string;
	}): InterruptionClassification & {
		readonly cancelledTaskIds: readonly string[];
		readonly fence: DuplexTaskFence;
	} {
		const s = this.#getSession(input.sessionId);
		if (input.speechEpoch !== undefined) s.speechEpoch = Math.max(s.speechEpoch, input.speechEpoch);
		const classification = classifyRealtimeInterruption({
			durationMs: input.durationMs,
			text: input.text,
		});
		const cancelledTaskIds: string[] = [];
		if (classification.shouldCancelSlowTasks) {
			s.turnFenceId += 1;
			s.speechEpoch += 1;
			for (const task of s.tasks.values()) {
				if (task.status === "running") {
					task.status = "cancelled";
					task.abortController.abort("barge_in");
					cancelledTaskIds.push(task.taskId);
				}
			}
		}
		return { ...classification, cancelledTaskIds, fence: this.currentFence(input.sessionId) };
	}

	pushResultChunk(input: PushResultChunkInput): PushResultChunkOutcome {
		const s = this.#getSession(input.sessionId);
		const task = s.tasks.get(input.taskId);
		if (task === undefined) return { ok: false, reason: "TASK_NOT_FOUND" };
		if (task.status === "cancelled" || task.abortController.signal.aborted) {
			return { ok: false, reason: "TASK_CANCELLED" };
		}
		if (
			input.fence.turnFenceId !== s.turnFenceId ||
			input.fence.speechEpoch !== s.speechEpoch ||
			task.fence.turnFenceId !== s.turnFenceId
		) {
			task.status = "cancelled";
			task.abortController.abort("stale_turn_fence");
			return { ok: false, reason: "STALE_TURN_FENCE" };
		}
		if ((input.nowMs ?? this.#now()) > task.deadlineMs) {
			task.status = "expired";
			task.abortController.abort("budget_exceeded");
			return { ok: false, reason: "TASK_BUDGET_EXCEEDED" };
		}
		const acceptedChunks: string[] = [];
		for (let i = 0; i < input.tokens.length; i += this.#chunkSizeTokens) {
			const slice = input.tokens.slice(i, i + this.#chunkSizeTokens).join("");
			if (slice.length > 0) {
				task.streamedChunks.push(slice);
				acceptedChunks.push(slice);
			}
		}
		if (input.isFinal === true) task.status = "completed";
		return {
			acceptedChunks,
			ok: true,
			status: task.status === "completed" ? "completed" : "running",
		};
	}

	getDelegationMetrics(sessionId: string): DuplexDelegationMetrics {
		const s = this.#getSession(sessionId);
		const costPenalty = Number((s.redundantDelegations * REDUNDANT_DELEGATION_PENALTY).toFixed(4));
		const rawScore =
			s.delegationCount === 0 ? 1 : (s.effectiveToolDelegations - costPenalty) / s.delegationCount;
		return {
			costPenalty,
			delegationCount: s.delegationCount,
			effectiveToolDelegations: s.effectiveToolDelegations,
			efficiencyScore: Number(Math.max(0, Math.min(1, rawScore)).toFixed(4)),
			redundantDelegations: s.redundantDelegations,
		};
	}
}
