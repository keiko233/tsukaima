import type { LiveRunSnapshot } from "./harness/chat-host-types.ts";
import { isSilentBackgroundTool } from "./run-hooks.ts";

/**
 * Passive, non-verbal transport progress signal emitted while a turn is working before its
 * first visible output. The harness never fabricates chat text on the agent's behalf.
 */
export type RunProgress = { readonly kind: "typing" };

interface WatchState {
	activeToolNames: string[];
	delegated: boolean;
	settled: boolean;
	typingSent: boolean;
	typingTimer: ReturnType<typeof setTimeout> | undefined;
	visible: boolean;
	readonly requestId: string;
}

export function spawnedWorkspaceId(
	tool: Pick<LiveRunSnapshot["tools"][number], "isError" | "output" | "toolName">,
): string | undefined {
	if (
		tool.toolName !== "workspace_spawn" &&
		tool.toolName !== "sandbox_spawn" &&
		tool.toolName !== "agent_spawn"
	) {
		return undefined;
	}
	if (tool.output === undefined || tool.isError === true) return undefined;
	try {
		const result: unknown = JSON.parse(tool.output);
		if (typeof result !== "object" || result === null) return undefined;
		if (tool.toolName === "agent_spawn") {
			const sub = result as { readonly ok?: unknown; readonly run?: { readonly runId?: unknown } };
			return sub.ok === true && typeof sub.run?.runId === "string" ? sub.run.runId : undefined;
		}
		const record = result as { readonly sessionId?: unknown; readonly status?: unknown };
		return record.status === "spawned" && typeof record.sessionId === "string"
			? record.sessionId
			: undefined;
	} catch {
		return undefined;
	}
}

export function delegatedWorkspaceId(
	tools: readonly LiveRunSnapshot["tools"][number][],
): { readonly sessionId: string; readonly toolName: string } | undefined {
	for (const tool of tools) {
		const sessionId = spawnedWorkspaceId(tool);
		if (sessionId !== undefined) return { sessionId, toolName: tool.toolName };
	}
	return undefined;
}

/**
 * Per-conversation passive typing watchdog and workspace-delegation state tracker.
 *
 * Emits at most one non-verbal `typing` signal per turn before visible output appears, and
 * latches whether the turn delegated to a background workspace without synthesizing any text.
 */
export class RunWatchdog {
	readonly #typingDelayMs: number;
	readonly #isSilentBackgroundTool?: ((toolName: string) => boolean) | undefined;
	readonly #notify: (
		conversationId: string,
		requestId: string,
		toolNames: readonly string[],
		progress: RunProgress,
	) => Promise<boolean>;
	readonly #states = new Map<string, WatchState>();

	constructor(options: {
		readonly isSilentBackgroundTool?: ((toolName: string) => boolean) | undefined;
		readonly typingDelayMs: number;
		readonly notify: (
			conversationId: string,
			requestId: string,
			toolNames: readonly string[],
			progress: RunProgress,
		) => Promise<boolean>;
	}) {
		this.#isSilentBackgroundTool = options.isSilentBackgroundTool;
		this.#typingDelayMs = Math.max(1, options.typingDelayMs);
		this.#notify = options.notify;
	}

	start(conversationId: string, requestId: string, join = false): void {
		if (join && this.#states.has(conversationId)) return;
		this.stop(conversationId);
		this.#states.set(conversationId, {
			activeToolNames: [],
			delegated: false,
			settled: false,
			typingSent: false,
			typingTimer: this.#scheduleTyping(conversationId, requestId, this.#typingDelayMs),
			visible: false,
			requestId,
		});
	}

	observe(
		conversationId: string,
		tools: readonly LiveRunSnapshot["tools"][number][],
		visible: boolean,
	): void {
		const state = this.#states.get(conversationId);
		if (state === undefined) return;
		state.activeToolNames = tools
			.filter(
				(tool) =>
					!isSilentBackgroundTool(tool.toolName, this.#isSilentBackgroundTool) &&
					tool.status !== "done",
			)
			.map((tool) => tool.toolName);
		state.visible ||= visible;
		if (state.visible) {
			this.#clearTimer(state);
		}
		const delegated = delegatedWorkspaceId(tools);
		if (delegated !== undefined) {
			this.delegate(conversationId);
		}
	}

	delegate(conversationId: string): void {
		const state = this.#states.get(conversationId);
		if (state === undefined) return;
		state.delegated = true;
		this.#clearTimer(state);
	}

	isDelegated(conversationId: string): boolean {
		return this.#states.get(conversationId)?.delegated === true;
	}

	visible(conversationId: string): void {
		const state = this.#states.get(conversationId);
		if (state === undefined) return;
		state.visible = true;
		this.#clearTimer(state);
	}

	stop(conversationId: string): void {
		const state = this.#states.get(conversationId);
		if (state === undefined) return;
		state.settled = true;
		this.#clearTimer(state);
		this.#states.delete(conversationId);
	}

	stopAll(): void {
		for (const conversationId of this.#states.keys()) this.stop(conversationId);
	}

	#clearTimer(state: WatchState): void {
		if (state.typingTimer !== undefined) {
			clearTimeout(state.typingTimer);
			state.typingTimer = undefined;
		}
	}

	#scheduleTyping(
		conversationId: string,
		requestId: string,
		delayMs: number,
	): ReturnType<typeof setTimeout> {
		const timer = setTimeout(() => {
			const state = this.#states.get(conversationId);
			if (state === undefined || state.settled || state.delegated || state.visible) return;
			if (state.typingSent) return;
			state.typingSent = true;
			void this.#notify(conversationId, requestId, state.activeToolNames, {
				kind: "typing",
			}).catch(() => false);
		}, delayMs);
		timer.unref?.();
		return timer;
	}
}
