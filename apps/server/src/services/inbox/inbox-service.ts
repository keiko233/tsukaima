import {
	INBOX_HANDLED_LIMIT,
	INBOX_HANDLED_MAX_WINDOW_MS,
	type InboxHandled,
	type InboxItem,
	type InboxListInput,
	type InboxListOutput,
	type InboxSource,
} from "@tsukaima/contracts";
import type { Logger } from "../../logging.ts";
import {
	loadGoalItems,
	loadHandledRequests,
	loadHandledTasks,
	loadMemoryItems,
	loadRequestItems,
	loadTaskItems,
	loadUpgradeItems,
	loadVoiceItems,
	type InboxPorts,
} from "./inbox-adapters.ts";

const DEFAULT_HANDLED_WINDOW_MS = 24 * 60 * 60 * 1_000;

export interface InboxServiceOptions {
	readonly logger: Logger;
	readonly now?: (() => number) | undefined;
	readonly ports: InboxPorts;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function epochOrInfinity(iso: string | null): number {
	if (iso === null) return Number.POSITIVE_INFINITY;
	const parsed = Date.parse(iso);
	return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function epochOrZero(iso: string): number {
	const parsed = Date.parse(iso);
	return Number.isFinite(parsed) ? parsed : 0;
}

function compareInboxItems(left: InboxItem, right: InboxItem): number {
	if (left.blocking !== right.blocking) return left.blocking ? -1 : 1;
	const leftExp = epochOrInfinity(left.expiresAt);
	const rightExp = epochOrInfinity(right.expiresAt);
	const leftHasExp = Number.isFinite(leftExp);
	const rightHasExp = Number.isFinite(rightExp);
	if (leftHasExp !== rightHasExp) return leftHasExp ? -1 : 1;
	if (leftHasExp && rightHasExp && leftExp !== rightExp) return leftExp - rightExp;
	const leftSince = epochOrZero(left.since);
	const rightSince = epochOrZero(right.since);
	if (leftSince !== rightSince) return leftSince - rightSince;
	return left.id.localeCompare(right.id);
}

/**
 * Read-only projection over the six operator inbox sources plus recent handled records.
 * Holds no state of its own and isolates per-source failures into `failedSources`.
 */
export class InboxService {
	readonly #logger: Logger;
	readonly #now: () => number;
	readonly #ports: InboxPorts;

	constructor(options: InboxServiceOptions) {
		this.#logger = options.logger.child("tsukaima::server::inbox");
		this.#now = options.now ?? Date.now;
		this.#ports = options.ports;
	}

	async list(input?: InboxListInput): Promise<InboxListOutput> {
		const nowMs = this.#now();
		const minSinceMs = nowMs - INBOX_HANDLED_MAX_WINDOW_MS;
		const parsedSince =
			input?.handledSince === undefined
				? nowMs - DEFAULT_HANDLED_WINDOW_MS
				: Date.parse(input.handledSince);
		const sinceMs = Number.isFinite(parsedSince) ? Math.max(parsedSince, minSinceMs) : minSinceMs;
		const sinceIso = new Date(sinceMs).toISOString();

		const failed = new Set<InboxSource>();
		const runSource = async <T>(
			source: InboxSource,
			loader: () => Promise<T[]> | T[],
		): Promise<T[]> => {
			try {
				return await loader();
			} catch (error) {
				failed.add(source);
				this.#logger.warn("inbox source failed", {
					error: errorMessage(error),
					source,
				});
				return [];
			}
		};

		const [
			taskItems,
			voiceItems,
			goalItems,
			requestItems,
			memoryItems,
			upgradeItems,
			handledRequests,
			handledTasks,
		] = await Promise.all([
			runSource("task", () => loadTaskItems(this.#ports)),
			runSource("voice", () => loadVoiceItems(this.#ports)),
			runSource("goal", () => loadGoalItems(this.#ports)),
			runSource("request", () => loadRequestItems(this.#ports)),
			runSource("memory", () => loadMemoryItems(this.#ports)),
			runSource("upgrade", () => loadUpgradeItems(this.#ports)),
			runSource("request", () => loadHandledRequests(this.#ports, sinceIso, sinceMs)),
			runSource("task", () => loadHandledTasks(this.#ports, sinceIso, sinceMs)),
		]);

		const items: InboxItem[] = [
			...taskItems,
			...voiceItems,
			...goalItems,
			...requestItems,
			...memoryItems,
			...upgradeItems,
		].toSorted(compareInboxItems);

		const handled: InboxHandled[] = [...handledRequests, ...handledTasks]
			.toSorted((left, right) => {
				const delta = epochOrZero(right.handledAt) - epochOrZero(left.handledAt);
				return delta !== 0 ? delta : left.id.localeCompare(right.id);
			})
			.slice(0, INBOX_HANDLED_LIMIT);

		return {
			failedSources: [...failed],
			handled,
			items,
		};
	}
}
