import type { UserInput } from "@tanstack/ai-harness";
import type { MessagePart } from "@tsukaima/contracts";

export interface QueuedInputEntry {
	readonly createdAt: string;
	readonly delivery: "queue" | "steer";
	readonly id: string;
	readonly text: string;
}

export type WorkspaceQueueCancelStatus = "cancelled" | "already_started" | "not_found";
export type WorkspaceQueuePromoteStatus =
	| "promoted"
	| "already_started"
	| "not_found"
	| "unsupported";

export function userInputToText(message: UserInput): string {
	if (typeof message === "string") return message;
	return message
		.filter((part): part is { content: string; type: "text" } => part.type === "text")
		.map((part) => part.content)
		.join("\n");
}

export interface ProviderQueuedItem {
	readonly context: string | undefined;
	readonly createdAt: string;
	readonly id: string;
	readonly parts: readonly MessagePart[] | undefined;
	readonly prompt: string;
	state: "queued" | "started" | "cancelled";
}

/**
 * Atomic FIFO queue for turn-based workspace providers that have no inline harness session.
 * Every state transition (`queued` -> `started` | `cancelled`) runs synchronously before any
 * `await`, so cancel and dispatcher pickup cannot both win on the same item.
 */
export class ProviderFollowUpQueue {
	readonly #items: ProviderQueuedItem[] = [];
	readonly #seen = new Set<string>();

	enqueue(item: Omit<ProviderQueuedItem, "state">): ProviderQueuedItem {
		const entry: ProviderQueuedItem = { ...item, state: "queued" };
		this.#items.push(entry);
		this.#seen.add(entry.id);
		return entry;
	}

	list(): QueuedInputEntry[] {
		return this.#items
			.filter((item) => item.state === "queued")
			.map((item) => ({
				createdAt: item.createdAt,
				delivery: "queue" as const,
				id: item.id,
				text: item.prompt,
			}));
	}

	hasPending(): boolean {
		return this.#items.some((item) => item.state === "queued");
	}

	claimNext(): ProviderQueuedItem | undefined {
		while (this.#items.length > 0) {
			const head = this.#items.shift()!;
			if (head.state === "queued") {
				head.state = "started";
				return head;
			}
		}
		return undefined;
	}

	cancel(id: string): WorkspaceQueueCancelStatus {
		const index = this.#items.findIndex((item) => item.id === id);
		if (index >= 0) {
			const item = this.#items[index]!;
			if (item.state !== "queued") return "already_started";
			item.state = "cancelled";
			this.#items.splice(index, 1);
			return "cancelled";
		}
		if (this.#seen.has(id)) return "already_started";
		return "not_found";
	}

	promote(id: string): WorkspaceQueuePromoteStatus {
		const item = this.#items.find((entry) => entry.id === id);
		if (item !== undefined) {
			return item.state === "queued" ? "unsupported" : "already_started";
		}
		if (this.#seen.has(id)) return "already_started";
		return "not_found";
	}

	clear(): void {
		for (const item of this.#items) {
			item.state = "cancelled";
		}
		this.#items.length = 0;
	}
}
