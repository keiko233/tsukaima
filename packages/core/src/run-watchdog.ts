import type { LiveRunSnapshot } from "./harness/chat-host-types.ts";

export type RunProgress =
	| { readonly kind: "working"; readonly milestone: string }
	| { readonly kind: "delegated"; readonly sessionId: string };

interface WatchState {
	activeToolNames: string[];
	delegated: boolean;
	flushed: boolean;
	lastNoticeAtMs: number;
	queue: Promise<void>;
	settled: boolean;
	timer: ReturnType<typeof setTimeout>;
	visible: boolean;
	workingAttempts: number;
	workingDeliveredCount: number;
	readonly requestId: string;
}

export function spawnedWorkspaceId(
	tool: Pick<LiveRunSnapshot["tools"][number], "isError" | "output" | "toolName">,
): string | undefined {
	if (tool.toolName !== "workspace_spawn" && tool.toolName !== "sandbox_spawn") return undefined;
	if (tool.output === undefined || tool.isError === true) return undefined;
	try {
		const result: unknown = JSON.parse(tool.output);
		if (typeof result !== "object" || result === null) return undefined;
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

/** Per-conversation idle watchdog. Delivery never runs under the agent execution lock. */
export class RunWatchdog {
	readonly #delayMs: number;
	readonly #intervalMs: number;
	readonly #maxWorkingAttempts: number;
	readonly #maxWorkingNotices: number;
	readonly #notify: (
		conversationId: string,
		requestId: string,
		toolNames: readonly string[],
		progress: RunProgress,
	) => Promise<boolean>;
	readonly #now: () => number;
	readonly #states = new Map<string, WatchState>();
	readonly #deliveredDelegations = new Set<string>();

	constructor(options: {
		readonly delayMs: number;
		readonly intervalMs?: number;
		readonly maxWorkingNotices?: number;
		readonly maxWorkingRetries?: number;
		readonly notify: (
			conversationId: string,
			requestId: string,
			toolNames: readonly string[],
			progress: RunProgress,
		) => Promise<boolean>;
		readonly now?: () => number;
	}) {
		this.#delayMs = Math.max(1, options.delayMs);
		this.#intervalMs = Math.max(this.#delayMs, options.intervalMs ?? 60_000);
		this.#maxWorkingNotices = Math.max(0, Math.floor(options.maxWorkingNotices ?? 1));
		this.#maxWorkingAttempts = 1 + Math.max(0, Math.floor(options.maxWorkingRetries ?? 1));
		this.#notify = options.notify;
		this.#now = options.now ?? Date.now;
	}

	start(conversationId: string, requestId: string, join = false): void {
		if (join && this.#states.has(conversationId)) return;
		this.stop(conversationId);
		this.#states.set(conversationId, {
			activeToolNames: [],
			delegated: false,
			flushed: false,
			lastNoticeAtMs: 0,
			queue: Promise.resolve(),
			settled: false,
			timer: this.#schedule(conversationId, requestId, this.#delayMs),
			visible: false,
			workingAttempts: 0,
			workingDeliveredCount: 0,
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
			.filter((tool) => tool.status !== "done")
			.map((tool) => tool.toolName);
		state.visible ||= visible;
		const delegated = delegatedWorkspaceId(tools);
		if (delegated !== undefined) {
			void this.delegate(conversationId, delegated.toolName, delegated.sessionId);
		}
	}

	delegate(conversationId: string, toolName: string, sessionId: string): Promise<void> {
		const state = this.#states.get(conversationId);
		if (this.#deliveredDelegations.has(sessionId)) return Promise.resolve();
		if (state === undefined) {
			this.#deliveredDelegations.add(sessionId);
			return Promise.resolve();
		}
		state.delegated = true;
		clearTimeout(state.timer);
		return this.#enqueue(state, conversationId, state.requestId, async () => {
			const delivered = await this.#notify(conversationId, state.requestId, [toolName], {
				kind: "delegated",
				sessionId,
			}).catch(() => false);
			if (delivered) this.#deliveredDelegations.add(sessionId);
		});
	}

	visible(conversationId: string): void {
		const state = this.#states.get(conversationId);
		if (state === undefined) return;
		state.visible = true;
		clearTimeout(state.timer);
	}

	async flush(conversationId: string): Promise<boolean> {
		const state = this.#states.get(conversationId);
		if (state === undefined) return false;
		while (state.delegated && !state.flushed && this.#states.get(conversationId) === state) {
			await state.queue;
			await Bun.sleep(0);
		}
		return state.delegated;
	}

	stop(conversationId: string): void {
		const state = this.#states.get(conversationId);
		if (state === undefined) return;
		state.settled = true;
		clearTimeout(state.timer);
		this.#states.delete(conversationId);
	}

	stopAll(): void {
		for (const conversationId of this.#states.keys()) this.stop(conversationId);
	}

	#schedule(
		conversationId: string,
		requestId: string,
		delayMs: number,
	): ReturnType<typeof setTimeout> {
		const timer = setTimeout(() => {
			const state = this.#states.get(conversationId);
			if (state === undefined || state.settled) return;
			this.#enqueue(state, conversationId, requestId, async () => {
				if (state.settled || this.#states.get(conversationId) !== state) return;
				if (
					state.delegated ||
					state.visible ||
					state.workingDeliveredCount >= this.#maxWorkingNotices ||
					state.workingAttempts >= this.#maxWorkingAttempts
				) {
					return;
				}
				state.workingAttempts += 1;
				const delivered = await this.#notify(conversationId, requestId, state.activeToolNames, {
					kind: "working",
					milestone: `idle:${this.#now()}`,
				}).catch(() => false);
				if (delivered) {
					state.workingDeliveredCount += 1;
					state.lastNoticeAtMs = this.#now();
				} else {
					state.lastNoticeAtMs = 0;
				}
			});
		}, delayMs);
		timer.unref?.();
		return timer;
	}

	#reschedule(conversationId: string, state: WatchState, requestId: string): void {
		if (state.settled || this.#states.get(conversationId) !== state) return;
		clearTimeout(state.timer);
		if (state.delegated) {
			state.flushed = true;
			return;
		}
		if (
			state.visible ||
			state.workingDeliveredCount >= this.#maxWorkingNotices ||
			state.workingAttempts >= this.#maxWorkingAttempts
		) {
			return;
		}
		const elapsed = this.#now() - state.lastNoticeAtMs;
		state.timer = this.#schedule(
			conversationId,
			requestId,
			state.lastNoticeAtMs === 0 ? this.#delayMs : Math.max(1, this.#intervalMs - elapsed),
		);
	}

	#enqueue(
		state: WatchState,
		conversationId: string,
		requestId: string,
		task: () => Promise<void>,
	): Promise<void> {
		const run = state.queue.catch(() => undefined).then(task);
		state.queue = run.finally(() => this.#reschedule(conversationId, state, requestId));
		return state.queue;
	}
}
