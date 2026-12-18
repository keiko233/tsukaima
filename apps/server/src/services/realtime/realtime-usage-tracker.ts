import {
	realtimeUsageSnapshotSchema,
	type LiveTransportKind,
	type RealtimeUsageSnapshot,
} from "@tsukaima/contracts";
import type { ModelUsageLedger } from "@tsukaima/core";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk";
import { isRecord } from "../../records.ts";

export type RealtimeUsageBillingMode = RealtimeUsageSnapshot["billingMode"];

/** USD rates for duration-plus-thinking billing; token rates apply to thinking input/output. */
export interface RealtimeUsageRateTable {
	readonly audioPerMinuteUsd: number;
	readonly audioVideoPerMinuteUsd: number;
	readonly thinkingInputPerMillionUsd: number;
	readonly thinkingOutputPerMillionUsd: number;
}

export const DEFAULT_DUPLEX_USAGE_RATES: RealtimeUsageRateTable = {
	audioPerMinuteUsd: 0.09,
	audioVideoPerMinuteUsd: 0.105,
	thinkingInputPerMillionUsd: 1.5,
	thinkingOutputPerMillionUsd: 7.5,
};

export const WEBRTC_ZERO_TURN_FLOOR_SECONDS = 15;

export interface RealtimeUsageTrackerOptions {
	readonly billingMode?: RealtimeUsageBillingMode | undefined;
	readonly ledger: ModelUsageLedger;
	readonly modelId: string;
	readonly now?: (() => number) | undefined;
	readonly providerId: string;
	readonly rates?: RealtimeUsageRateTable | undefined;
	readonly startedAtMs?: number | undefined;
	readonly transport?: LiveTransportKind | undefined;
}

interface UsageTotals {
	cachedInputTokens: number;
	inputTokens: number;
	outputTokens: number;
	thoughtTokens: number;
	toolUseTokens: number;
	totalAudioSeconds: number;
	totalAudioVideoSeconds: number;
}

type UsageFieldKind = "integer" | "number";
type UsageField = readonly [source: string, target: keyof UsageTotals, kind: UsageFieldKind];

const USAGE_FIELDS: readonly UsageField[] = [
	["total_input_tokens", "inputTokens", "integer"],
	["total_cached_tokens", "cachedInputTokens", "integer"],
	["total_output_tokens", "outputTokens", "integer"],
	["total_thought_tokens", "thoughtTokens", "integer"],
	["total_tool_use_tokens", "toolUseTokens", "integer"],
	["total_audio_seconds", "totalAudioSeconds", "number"],
	["total_audio_video_seconds", "totalAudioVideoSeconds", "number"],
];

function emptyTotals(): UsageTotals {
	return {
		cachedInputTokens: 0,
		inputTokens: 0,
		outputTokens: 0,
		thoughtTokens: 0,
		toolUseTokens: 0,
		totalAudioSeconds: 0,
		totalAudioVideoSeconds: 0,
	};
}

function readNumber(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
	return value;
}

function readInteger(value: unknown): number | undefined {
	const parsed = readNumber(value);
	return parsed === undefined ? undefined : Math.trunc(parsed);
}

function hasUsageField(payload: Record<string, unknown>): boolean {
	return USAGE_FIELDS.some(([source]) => source in payload);
}

function readUsageField(
	payload: Record<string, unknown>,
	source: string,
	kind: UsageFieldKind,
): number | undefined {
	return kind === "integer" ? readInteger(payload[source]) : readNumber(payload[source]);
}

function applyCumulative(totals: UsageTotals, payload: Record<string, unknown>): void {
	for (const [source, target, kind] of USAGE_FIELDS) {
		const incoming = readUsageField(payload, source, kind);
		if (incoming !== undefined) totals[target] = Math.max(totals[target], incoming);
	}
}

function applyIncremental(totals: UsageTotals, payload: Record<string, unknown>): void {
	for (const [source, target, kind] of USAGE_FIELDS) {
		totals[target] += readUsageField(payload, source, kind) ?? 0;
	}
}

function isUsageUpdateEvent(event: Record<string, unknown>): boolean {
	const type = event.event_type ?? event.type;
	return type === undefined || type === "usage_update" || isRecord(event.usage_update);
}

function extractUsagePayload(event: Record<string, unknown>): Record<string, unknown> | undefined {
	if (isRecord(event.usage)) return event.usage;
	if (isRecord(event.interaction) && isRecord(event.interaction.usage)) {
		return event.interaction.usage;
	}
	if (isRecord(event.usage_update)) return event.usage_update;
	if (hasUsageField(event)) return event;
	return undefined;
}

function computeCostUsd(totals: UsageTotals, rates: RealtimeUsageRateTable): number {
	const thinkingOutputTokens = totals.outputTokens + totals.thoughtTokens;
	return (
		(totals.totalAudioSeconds / 60) * rates.audioPerMinuteUsd +
		(totals.totalAudioVideoSeconds / 60) * rates.audioVideoPerMinuteUsd +
		(totals.inputTokens / 1_000_000) * rates.thinkingInputPerMillionUsd +
		(thinkingOutputTokens / 1_000_000) * rates.thinkingOutputPerMillionUsd
	);
}

function subtractTotals(current: UsageTotals, recorded: UsageTotals): UsageTotals {
	return {
		cachedInputTokens: Math.max(0, current.cachedInputTokens - recorded.cachedInputTokens),
		inputTokens: Math.max(0, current.inputTokens - recorded.inputTokens),
		outputTokens: Math.max(0, current.outputTokens - recorded.outputTokens),
		thoughtTokens: Math.max(0, current.thoughtTokens - recorded.thoughtTokens),
		toolUseTokens: Math.max(0, current.toolUseTokens - recorded.toolUseTokens),
		totalAudioSeconds: Math.max(0, current.totalAudioSeconds - recorded.totalAudioSeconds),
		totalAudioVideoSeconds: Math.max(
			0,
			current.totalAudioVideoSeconds - recorded.totalAudioVideoSeconds,
		),
	};
}

function hasNonZeroTotals(totals: UsageTotals): boolean {
	return (
		totals.cachedInputTokens > 0 ||
		totals.inputTokens > 0 ||
		totals.outputTokens > 0 ||
		totals.thoughtTokens > 0 ||
		totals.toolUseTokens > 0 ||
		totals.totalAudioSeconds > 0 ||
		totals.totalAudioVideoSeconds > 0
	);
}

/**
 * Dual-path realtime usage accounting:
 * - `duration_plus_thinking` (Duplex 1): cumulative usage reports tracked at high-water.
 * - `token` (Live 1): incremental `usage_update` deltas accumulated.
 *
 * The ledger receives usage deltas: the first record increments `calls` by 1 and periodic flushes
 * carry `count: 0`, keeping totals exact without inflating the call count across a session.
 */
export class RealtimeUsageTracker {
	readonly #billingMode: RealtimeUsageBillingMode;
	readonly #ledger: ModelUsageLedger;
	readonly #modelId: string;
	readonly #now: () => number;
	readonly #providerId: string;
	readonly #rates: RealtimeUsageRateTable | undefined;
	readonly #startedAtMs: number;
	readonly #totals = emptyTotals();
	readonly #transport: LiveTransportKind;
	#finalizedAtMs: number | undefined;
	#frozenSnapshot: RealtimeUsageSnapshot | undefined;
	#hasLedgerRecord = false;
	#hasUsageReport = false;
	#recorded = emptyTotals();
	#webrtcZeroTurnMinApplied = false;

	constructor(options: RealtimeUsageTrackerOptions) {
		this.#billingMode =
			options.billingMode ??
			(options.modelId === "gemini-live-duplex-1" ? "duration_plus_thinking" : "token");
		this.#ledger = options.ledger;
		this.#modelId = options.modelId;
		this.#now = options.now ?? Date.now;
		this.#providerId = options.providerId;
		this.#rates =
			options.rates ??
			(this.#billingMode === "duration_plus_thinking" ? DEFAULT_DUPLEX_USAGE_RATES : undefined);
		this.#startedAtMs = options.startedAtMs ?? this.#now();
		this.#transport = options.transport ?? "webrtc";
	}

	/** Current cumulative snapshot without flushing or finalizing. */
	snapshot(): RealtimeUsageSnapshot {
		return this.#frozenSnapshot ?? this.#buildSnapshot(this.#now());
	}

	/** Ingest one wire event and return the updated cumulative snapshot. */
	recordEvent(event: unknown): RealtimeUsageSnapshot {
		if (this.#frozenSnapshot !== undefined) return this.#frozenSnapshot;
		const now = this.#now();
		if (isRecord(event)) {
			const isDuplex = this.#billingMode === "duration_plus_thinking";
			if (isDuplex || isUsageUpdateEvent(event)) {
				const payload = extractUsagePayload(event);
				if (payload !== undefined) {
					if (hasUsageField(payload)) this.#hasUsageReport = true;
					if (isDuplex) applyCumulative(this.#totals, payload);
					else applyIncremental(this.#totals, payload);
				}
			}
		}
		return this.#buildSnapshot(now);
	}

	/** Persist any unrecorded usage delta; repeated calls without new usage are no-ops. */
	flush(): RealtimeUsageSnapshot {
		if (this.#frozenSnapshot !== undefined) return this.#frozenSnapshot;
		const now = this.#now();
		this.#flushToLedger();
		return this.#buildSnapshot(now);
	}

	/**
	 * Apply the WebRTC zero-turn floor when no usage report arrived, persist any final delta, and
	 * freeze the session totals. Repeated calls return the same snapshot and never touch the ledger.
	 */
	finalize(): RealtimeUsageSnapshot {
		if (this.#frozenSnapshot !== undefined) return this.#frozenSnapshot;
		const finalizedAtMs = this.#now();
		this.#finalizedAtMs = finalizedAtMs;
		if (
			this.#billingMode === "duration_plus_thinking" &&
			this.#transport === "webrtc" &&
			!this.#hasUsageReport
		) {
			this.#totals.totalAudioSeconds = Math.max(
				this.#totals.totalAudioSeconds,
				WEBRTC_ZERO_TURN_FLOOR_SECONDS,
			);
			this.#webrtcZeroTurnMinApplied = true;
		}
		this.#flushToLedger();
		this.#frozenSnapshot = this.#buildSnapshot(finalizedAtMs);
		return this.#frozenSnapshot;
	}

	#flushToLedger(): void {
		const delta = subtractTotals(this.#totals, this.#recorded);
		if (this.#hasLedgerRecord && !hasNonZeroTotals(delta)) return;
		const isInitialRecord = !this.#hasLedgerRecord;
		const deltaCostUsd = this.#rates === undefined ? undefined : computeCostUsd(delta, this.#rates);
		this.#ledger.recordUsage({
			audioSeconds: delta.totalAudioSeconds,
			audioVideoSeconds: delta.totalAudioVideoSeconds,
			cachedInputTokens: delta.cachedInputTokens,
			capability: MODEL_CAPABILITIES.liveInteractive,
			count: isInitialRecord ? 1 : 0,
			...(deltaCostUsd === undefined ? {} : { costUsd: deltaCostUsd }),
			inputTokens: delta.inputTokens,
			kind: "audio",
			modelId: this.#modelId,
			outputTokens: delta.outputTokens,
			providerId: this.#providerId,
			thoughtTokens: delta.thoughtTokens,
		});
		this.#hasLedgerRecord = true;
		this.#recorded = { ...this.#totals };
	}

	#buildSnapshot(nowMs: number): RealtimeUsageSnapshot {
		const endMs = this.#finalizedAtMs ?? nowMs;
		const totalTokens =
			this.#totals.inputTokens +
			this.#totals.outputTokens +
			this.#totals.thoughtTokens +
			this.#totals.toolUseTokens;
		return realtimeUsageSnapshotSchema.parse({
			billingMode: this.#billingMode,
			cachedInputTokens: this.#totals.cachedInputTokens,
			estimatedSessionSeconds: Math.max(0, (endMs - this.#startedAtMs) / 1_000),
			inputTokens: this.#totals.inputTokens,
			outputTokens: this.#totals.outputTokens,
			thoughtTokens: this.#totals.thoughtTokens,
			toolUseTokens: this.#totals.toolUseTokens,
			totalAudioSeconds: this.#totals.totalAudioSeconds,
			totalAudioVideoSeconds: this.#totals.totalAudioVideoSeconds,
			totalTokens,
			webrtcZeroTurnMinApplied: this.#webrtcZeroTurnMinApplied,
		});
	}
}
