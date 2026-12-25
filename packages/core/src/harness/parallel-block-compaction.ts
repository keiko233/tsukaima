/**
 * Literature Basis:
 * - Parallel Context Compaction (Cim et al., arXiv:2605.23296, May 2026): Sequential compaction
 *   output volume is input/prompt-invariant (48x input yields only ~3x output with unpredictable
 *   90-99% loss). Partitioning older turns into fixed-size immutable blocks summarized in parallel
 *   via `Promise.all` gives predictable output volume, lowers wall-time, keeps recent turns raw,
 *   and preserves prefix KV-cache immutability.
 * - LLMs Get Lost in Multi-Turn Conversation (Laban et al., arXiv:2505.06120, May 2025): Sharded
 *   multi-turn constraints drop performance by -35% avg; once an early wrong assumption occurs,
 *   models rarely recover. Maintaining a structured constraint ledger enables single-turn spec
 *   re-synthesis and clean reset upon derailment.
 * - Scaling Long-Horizon LLM Agent via Context-Folding (Sun et al., arXiv:2510.11967, ICML 2026):
 *   Isolating noisy sub-task execution inside disposable branches and folding back structured
 *   summaries with deterministic IDs matches 327K ReAct context within 32K active tokens.
 */

export interface CompactableMessage {
	readonly content: string;
	readonly id: string;
	readonly role: "assistant" | "system" | "tool" | "user";
	readonly tokenEstimate?: number | undefined;
}

export interface CompactionBlockSummary {
	readonly blockKey: string;
	readonly endMessageId: string;
	readonly messageCount: number;
	readonly startMessageId: string;
	readonly summary: string;
}

export interface ParallelCompactionOptions {
	readonly blockSizeMessages?: number | undefined;
	readonly blockTokenBudget?: number | undefined;
	readonly cache?: Map<string, CompactionBlockSummary> | undefined;
	readonly preserveRecentMessages?: number | undefined;
	readonly summarizeBlock: (messages: readonly CompactableMessage[]) => Promise<string>;
}

export interface ParallelCompactionResult {
	readonly blockSummaries: readonly CompactionBlockSummary[];
	readonly cacheHits: number;
	readonly cacheMisses: number;
	readonly preservedRecent: readonly CompactableMessage[];
}

function estimateTokens(msg: CompactableMessage): number {
	return msg.tokenEstimate ?? Math.max(1, Math.ceil(msg.content.length / 4));
}

function partitionIntoBlocks(
	messages: readonly CompactableMessage[],
	maxMessages: number,
	maxTokens: number,
): CompactableMessage[][] {
	const blocks: CompactableMessage[][] = [];
	let current: CompactableMessage[] = [];
	let currentTokens = 0;

	for (const msg of messages) {
		const tok = estimateTokens(msg);
		const exceedsCount = current.length >= maxMessages;
		const exceedsTokens = current.length > 0 && currentTokens + tok > maxTokens;
		if (exceedsCount || exceedsTokens) {
			blocks.push(current);
			current = [];
			currentTokens = 0;
		}
		current.push(msg);
		currentTokens += tok;
	}
	if (current.length > 0) blocks.push(current);
	return blocks;
}

/**
 * Summarizes older transcript blocks concurrently via `Promise.all` while keeping the newest
 * turns verbatim and caching immutable `(startId..endId)` block summaries for KV-cache stability.
 */
export async function runParallelBlockCompaction(
	messages: readonly CompactableMessage[],
	options: ParallelCompactionOptions,
): Promise<ParallelCompactionResult> {
	const preserveCount = Math.max(0, options.preserveRecentMessages ?? 6);
	const splitIdx = Math.max(0, messages.length - preserveCount);
	const older = messages.slice(0, splitIdx);
	const preservedRecent = messages.slice(splitIdx);

	if (older.length === 0) {
		return { blockSummaries: [], cacheHits: 0, cacheMisses: 0, preservedRecent };
	}

	const blocks = partitionIntoBlocks(
		older,
		Math.max(2, options.blockSizeMessages ?? 8),
		Math.max(256, options.blockTokenBudget ?? 4_096),
	);
	const cache = options.cache ?? new Map<string, CompactionBlockSummary>();
	let cacheHits = 0;
	let cacheMisses = 0;

	const blockSummaries = await Promise.all(
		blocks.map(async (block): Promise<CompactionBlockSummary> => {
			const startId = block[0]!.id;
			const endId = block[block.length - 1]!.id;
			const blockKey = `${startId}..${endId}:${block.length}`;
			const cached = cache.get(blockKey);
			if (cached !== undefined) {
				cacheHits += 1;
				return cached;
			}
			cacheMisses += 1;
			const summary = (await options.summarizeBlock(block)).trim();
			const record: CompactionBlockSummary = {
				blockKey,
				endMessageId: endId,
				messageCount: block.length,
				startMessageId: startId,
				summary,
			};
			cache.set(blockKey, record);
			return record;
		}),
	);

	return { blockSummaries, cacheHits, cacheMisses, preservedRecent };
}

export interface ConstraintEntry {
	readonly key: string;
	readonly sourceTurnId: string;
	readonly value: string;
}

/**
 * `SNOWBALL`-inspired structured intent/constraint ledger preventing multi-turn sharded drift.
 */
export class MultiTurnConstraintLedger {
	private readonly constraints = new Map<string, ConstraintEntry>();
	private consecutiveCorrections = 0;

	upsert(key: string, value: string, sourceTurnId: string, isCorrection = false): void {
		const normKey = key.trim().toLowerCase();
		if (normKey.length === 0) return;
		this.constraints.set(normKey, { key: normKey, sourceTurnId, value: value.trim() });
		this.consecutiveCorrections = isCorrection ? this.consecutiveCorrections + 1 : 0;
	}

	shouldResetFromLedger(correctionThreshold = 2): boolean {
		return this.consecutiveCorrections >= Math.max(1, correctionThreshold);
	}

	acknowledgeReset(): void {
		this.consecutiveCorrections = 0;
	}

	renderSingleTurnSpec(goalObjective: string): string {
		const lines = [`Objective: ${goalObjective.trim()}`];
		const entries = Array.from(this.constraints.values()).toSorted((a, b) =>
			a.key.localeCompare(b.key),
		);
		if (entries.length > 0) {
			lines.push("Active Constraints:");
			for (const entry of entries) {
				lines.push(`- ${entry.key}: ${entry.value} (turn ${entry.sourceTurnId})`);
			}
		}
		return lines.join("\n");
	}

	snapshot(): readonly ConstraintEntry[] {
		return Array.from(this.constraints.values());
	}
}

export interface FoldedSubtaskEnvelope {
	readonly evidenceRefs: readonly string[];
	readonly openIssues: readonly string[];
	readonly preservedIds: readonly string[];
	readonly result: string;
	readonly status: "completed" | "failed" | "partial";
	readonly subtaskId: string;
}

/**
 * Context-Folding structured branch return formatter preserving deterministic IDs and evidence
 * references while discarding raw intermediate tool noise from the main planning thread.
 */
export function formatFoldedSubtaskEnvelope(envelope: FoldedSubtaskEnvelope): string {
	const lines = [
		`<folded-subtask id="${envelope.subtaskId}" status="${envelope.status}">`,
		`Result: ${envelope.result.trim()}`,
	];
	if (envelope.preservedIds.length > 0) {
		lines.push(`Preserved-IDs: ${envelope.preservedIds.join(", ")}`);
	}
	if (envelope.evidenceRefs.length > 0) {
		lines.push(`Evidence-Refs: ${envelope.evidenceRefs.join(", ")}`);
	}
	if (envelope.openIssues.length > 0) {
		lines.push(`Open-Issues: ${envelope.openIssues.join("; ")}`);
	}
	lines.push("</folded-subtask>");
	return lines.join("\n");
}
