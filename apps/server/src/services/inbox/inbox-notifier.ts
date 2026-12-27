import type { HookBus } from "../hook-bus.ts";

export const DEFAULT_INBOX_COALESCE_MS = 50;

export interface InboxChangeNotifierOptions {
	readonly coalesceMs?: number | undefined;
	readonly hooks: Pick<HookBus, "emitDetached">;
	readonly now?: (() => number) | undefined;
}

/**
 * Coalesces bursts of inbox source mutations into a single `inbox.changed` live event.
 */
export class InboxChangeNotifier {
	readonly #coalesceMs: number;
	readonly #hooks: Pick<HookBus, "emitDetached">;
	readonly #now: () => number;
	#disposed = false;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: InboxChangeNotifierOptions) {
		this.#coalesceMs = Math.max(0, Math.floor(options.coalesceMs ?? DEFAULT_INBOX_COALESCE_MS));
		this.#hooks = options.hooks;
		this.#now = options.now ?? Date.now;
	}

	notify(): void {
		if (this.#disposed || this.#timer !== undefined) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			if (this.#disposed) return;
			this.#hooks.emitDetached("inbox.changed", {
				timestamp: new Date(this.#now()).toISOString(),
			});
		}, this.#coalesceMs);
		this.#timer.unref?.();
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#timer !== undefined) {
			clearTimeout(this.#timer);
			this.#timer = undefined;
		}
	}
}
