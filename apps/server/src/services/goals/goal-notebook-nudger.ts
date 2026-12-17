import type { AuditEntry } from "@tsukaima/sdk";
import type { GoalToolActivityBus, GoalToolActivityEvent } from "./goal-tool-activity.ts";

export const DEFAULT_GOAL_NOTEBOOK_NUDGE_TOOL_CALLS = 30;
export const GOAL_NOTEBOOK_NUDGE_TEXT =
	"Pause briefly and record what you have learned so far in the Goal notebook with mem_patch: useful UI coordinates, stage mechanics, and mistakes or dead ends. Keep reusable details under ui/, strategy/, and pitfalls.md, and add this run's observations to log/<goalId>.md. Then continue the Goal.";

const MEMORY_TOOL_PREFIXES = ["memory.", "mem_", "memory_"] as const;
const GOAL_CONVERSATION_PREFIX = "goal:";

export interface GoalNotebookNudgerOptions {
	readonly activity: GoalToolActivityBus;
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	/** Lazily read for each counted tool finish so runtime changes take effect. */
	readonly threshold: () => number;
}

interface NotebookWindow {
	count: number;
	pending: boolean;
}

function isMemoryToolName(toolName: string): boolean {
	return MEMORY_TOOL_PREFIXES.some((prefix) => toolName.startsWith(prefix));
}

/**
 * Counts completed non-memory tool calls per running Goal and arms one ephemeral notebook
 * reminder per window. State is process-local: a restart loses at most one unconsumed nudge.
 */
export class GoalNotebookNudger {
	readonly #audit: GoalNotebookNudgerOptions["audit"];
	readonly #threshold: GoalNotebookNudgerOptions["threshold"];
	readonly #windows = new Map<string, NotebookWindow>();
	readonly #unsubscribe: () => void;

	constructor(options: GoalNotebookNudgerOptions) {
		this.#audit = options.audit;
		this.#threshold = options.threshold;
		this.#unsubscribe = options.activity.subscribeAll((event) => {
			this.#observe(event);
		});
	}

	/** A confirmed write into this Goal's own notebook resets and disarms the current window. */
	noteNotebookPatched(durableConversationId: string): void {
		const window = this.#windows.get(durableConversationId);
		if (window === undefined) return;
		window.count = 0;
		window.pending = false;
	}

	/** Returns the nudge once, then starts a fresh window and records the audit event. */
	consumeNudge(durableConversationId: string): string | undefined {
		const window = this.#windows.get(durableConversationId);
		if (window === undefined || !window.pending) return undefined;
		const threshold = this.#threshold();
		if (!Number.isFinite(threshold) || threshold <= 0) {
			this.forget(durableConversationId);
			return undefined;
		}
		window.pending = false;
		window.count = 0;
		const goalId = durableConversationId.startsWith(GOAL_CONVERSATION_PREFIX)
			? durableConversationId.slice(GOAL_CONVERSATION_PREFIX.length)
			: durableConversationId;
		try {
			void Promise.resolve(
				this.#audit?.({
					action: "goal.notebook.nudge",
					actorKind: "system",
					payload: { conversationId: durableConversationId },
					result: "ok",
					targetId: goalId,
					targetKind: "goal",
				}),
			).catch(() => undefined);
		} catch {
			// Auditing must never break the model round that consumes the nudge.
		}
		return GOAL_NOTEBOOK_NUDGE_TEXT;
	}

	forget(durableConversationId: string): void {
		this.#windows.delete(durableConversationId);
	}

	dispose(): void {
		this.#unsubscribe();
		this.#windows.clear();
	}

	#observe(event: GoalToolActivityEvent | undefined): void {
		if (event === undefined || event.phase !== "finished") return;
		const { conversationId, toolName } = event;
		if (!conversationId.startsWith(GOAL_CONVERSATION_PREFIX) || isMemoryToolName(toolName)) return;
		const threshold = this.#threshold();
		if (!Number.isFinite(threshold) || threshold <= 0) {
			this.forget(conversationId);
			return;
		}
		const window = this.#windows.get(conversationId) ?? { count: 0, pending: false };
		window.count += 1;
		if (!window.pending && window.count >= Math.trunc(threshold)) window.pending = true;
		this.#windows.set(conversationId, window);
	}
}
