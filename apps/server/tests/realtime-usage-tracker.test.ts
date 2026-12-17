import { describe, expect, test } from "bun:test";
import type { LiveTransportKind } from "@tsukaima/contracts";
import { ModelUsageLedger } from "@tsukaima/core";
import { aggregateRoleUsage } from "../src/rpc/model-routing-view.ts";
import {
	DEFAULT_DUPLEX_USAGE_RATES,
	RealtimeUsageTracker,
	type RealtimeUsageRateTable,
} from "../src/services/realtime/realtime-usage-tracker.ts";

const START_MS = 1_000_000;

function fixture(
	options: {
		readonly billingMode?: "duration_plus_thinking" | "token";
		readonly clock?: { current: number };
		readonly modelId?: string;
		readonly rates?: RealtimeUsageRateTable;
		readonly transport?: LiveTransportKind;
	} = {},
) {
	const ledger = new ModelUsageLedger();
	const clock = options.clock ?? { current: START_MS };
	const tracker = new RealtimeUsageTracker({
		...(options.billingMode === undefined ? {} : { billingMode: options.billingMode }),
		ledger,
		modelId: options.modelId ?? "gemini-live-duplex-1",
		now: () => clock.current,
		providerId: "provider-a",
		...(options.rates === undefined ? {} : { rates: options.rates }),
		...(options.transport === undefined ? {} : { transport: options.transport }),
	});
	return { clock, ledger, tracker };
}

describe("RealtimeUsageTracker", () => {
	test("tracks Duplex cumulative usage at high-water and ignores regressions", () => {
		const { tracker } = fixture();
		const initial = tracker.recordEvent({
			event_type: "status_update",
			usage: {
				total_audio_seconds: 12.5,
				total_audio_video_seconds: 4,
				total_cached_tokens: 30,
				total_input_tokens: 120,
				total_output_tokens: 40,
				total_thought_tokens: 80,
				total_tool_use_tokens: 5,
			},
		});
		expect(initial).toEqual({
			billingMode: "duration_plus_thinking",
			cachedInputTokens: 30,
			estimatedSessionSeconds: 0,
			inputTokens: 120,
			outputTokens: 40,
			thoughtTokens: 80,
			toolUseTokens: 5,
			totalAudioSeconds: 12.5,
			totalAudioVideoSeconds: 4,
			totalTokens: 245,
			webrtcZeroTurnMinApplied: false,
		});

		const regressed = tracker.recordEvent({
			event_type: "status_update",
			usage: {
				total_audio_seconds: 3,
				total_audio_video_seconds: 1,
				total_cached_tokens: 5,
				total_input_tokens: 50,
				total_output_tokens: 10,
				total_thought_tokens: 20,
				total_tool_use_tokens: 0,
			},
		});
		expect(regressed).toEqual(initial);

		const advanced = tracker.recordEvent({
			event_type: "interaction.completed",
			interaction: {
				usage: { total_audio_seconds: 15, total_input_tokens: 150 },
			},
		});
		expect(advanced).toEqual({
			...initial,
			inputTokens: 150,
			totalAudioSeconds: 15,
			totalTokens: 275,
		});
	});

	test("captures thought tokens and prices thinking input/output tokens", () => {
		const { ledger, tracker } = fixture();
		const snapshot = tracker.recordEvent({
			event_type: "status_update",
			usage: {
				total_audio_seconds: 60,
				total_input_tokens: 1_000_000,
				total_output_tokens: 100_000,
				total_thought_tokens: 500_000,
			},
		});
		expect(snapshot.thoughtTokens).toBe(500_000);
		expect(snapshot.totalTokens).toBe(1_600_000);

		tracker.flush();
		expect(ledger.records).toHaveLength(1);
		const record = ledger.records[0]!;
		expect(record).toMatchObject({
			audioSeconds: 60,
			audioVideoSeconds: 0,
			cachedInputTokens: 0,
			capability: "audio.live_interactive",
			count: 1,
			inputTokens: 1_000_000,
			kind: "audio",
			modelId: "gemini-live-duplex-1",
			outputTokens: 100_000,
			providerId: "provider-a",
			thoughtTokens: 500_000,
		});
		expect(record.costUsd).toBeCloseTo(6.09, 10);
	});

	test("applies the 15s WebRTC zero-turn floor on finalize", () => {
		const { clock, ledger, tracker } = fixture();
		expect(tracker.snapshot().totalAudioSeconds).toBe(0);
		expect(tracker.snapshot().webrtcZeroTurnMinApplied).toBe(false);

		clock.current += 2_000;
		const finalized = tracker.finalize();
		expect(finalized).toEqual({
			billingMode: "duration_plus_thinking",
			cachedInputTokens: 0,
			estimatedSessionSeconds: 2,
			inputTokens: 0,
			outputTokens: 0,
			thoughtTokens: 0,
			toolUseTokens: 0,
			totalAudioSeconds: 15,
			totalAudioVideoSeconds: 0,
			totalTokens: 0,
			webrtcZeroTurnMinApplied: true,
		});
		expect(ledger.records).toHaveLength(1);
		expect(ledger.records[0]).toMatchObject({
			audioSeconds: 15,
			audioVideoSeconds: 0,
			capability: "audio.live_interactive",
			count: 1,
			inputTokens: 0,
			outputTokens: 0,
			thoughtTokens: 0,
		});
		expect(ledger.records[0]!.costUsd).toBeCloseTo(0.0225, 10);
	});

	test("does not apply the WebRTC zero-turn floor to server_ws or reported usage", () => {
		const serverWs = fixture({ transport: "server_ws" });
		const serverWsSnapshot = serverWs.tracker.finalize();
		expect(serverWsSnapshot.totalAudioSeconds).toBe(0);
		expect(serverWsSnapshot.webrtcZeroTurnMinApplied).toBe(false);
		expect(serverWs.ledger.records).toHaveLength(1);
		expect(serverWs.ledger.records[0]!.count).toBe(1);

		const reported = fixture({ transport: "webrtc" });
		reported.tracker.recordEvent({
			event_type: "status_update",
			usage: { total_input_tokens: 0, total_audio_seconds: 0 },
		});
		const reportedSnapshot = reported.tracker.finalize();
		expect(reportedSnapshot.totalAudioSeconds).toBe(0);
		expect(reportedSnapshot.webrtcZeroTurnMinApplied).toBe(false);
	});

	test("accumulates Live-1 usage_update deltas and estimates session seconds", () => {
		const clock = { current: START_MS };
		const { ledger, tracker } = fixture({ clock, modelId: "gemini-live-1" });
		clock.current += 15_000;
		tracker.recordEvent({
			event_type: "usage_update",
			usage: {
				total_audio_seconds: 3.5,
				total_cached_tokens: 20,
				total_input_tokens: 100,
				total_output_tokens: 10,
				total_thought_tokens: 5,
				total_tool_use_tokens: 1,
			},
		});
		clock.current += 15_000;
		const snapshot = tracker.recordEvent({
			event_type: "usage_update",
			usage: {
				total_audio_seconds: 1.5,
				total_cached_tokens: 10,
				total_input_tokens: 50,
				total_output_tokens: 4,
				total_thought_tokens: 7,
				total_tool_use_tokens: 2,
			},
		});
		expect(snapshot).toEqual({
			billingMode: "token",
			cachedInputTokens: 30,
			estimatedSessionSeconds: 30,
			inputTokens: 150,
			outputTokens: 14,
			thoughtTokens: 12,
			toolUseTokens: 3,
			totalAudioSeconds: 5,
			totalAudioVideoSeconds: 0,
			totalTokens: 179,
			webrtcZeroTurnMinApplied: false,
		});

		const ignored = tracker.recordEvent({
			event_type: "interaction.completed",
			usage: { total_input_tokens: 999 },
		});
		expect(ignored).toEqual(snapshot);

		tracker.flush();
		expect(ledger.records).toHaveLength(1);
		const record = ledger.records[0]!;
		expect(record).toMatchObject({
			audioSeconds: 5,
			cachedInputTokens: 30,
			capability: "audio.live_interactive",
			count: 1,
			inputTokens: 150,
			kind: "audio",
			modelId: "gemini-live-1",
			outputTokens: 14,
			providerId: "provider-a",
			thoughtTokens: 12,
		});
		expect("costUsd" in record).toBe(false);
	});

	test("records exactly one call across periodic flushes and finalization", () => {
		const { clock, ledger, tracker } = fixture();
		clock.current += 15_000;
		tracker.recordEvent({
			event_type: "status_update",
			usage: {
				total_audio_seconds: 10,
				total_input_tokens: 100,
				total_output_tokens: 20,
				total_thought_tokens: 50,
			},
		});
		tracker.flush();
		expect(ledger.records).toHaveLength(1);
		tracker.flush();
		expect(ledger.records).toHaveLength(1);

		clock.current += 15_000;
		tracker.recordEvent({
			event_type: "status_update",
			usage: {
				total_audio_seconds: 15,
				total_input_tokens: 150,
				total_output_tokens: 30,
				total_thought_tokens: 70,
			},
		});
		tracker.flush();
		expect(ledger.records).toHaveLength(2);

		clock.current += 15_000;
		const finalized = tracker.finalize();
		expect(finalized.totalAudioSeconds).toBe(15);
		expect(ledger.records).toHaveLength(2);

		const aggregate = aggregateRoleUsage(ledger.records);
		expect(aggregate.calls).toBe(1);
		expect(aggregate.inputTokens).toBe(150);
		expect(aggregate.outputTokens).toBe(30);
		expect(aggregate.thoughtTokens).toBe(70);
		expect(aggregate.audioSeconds).toBe(15);
		expect(aggregate.costUsd).toBeCloseTo(0.023475, 10);
		expect(ledger.records.map((record) => record.count)).toEqual([1, 0]);
	});

	test("finalize is idempotent and freezes the session snapshot", () => {
		const { clock, ledger, tracker } = fixture({ transport: "webrtc" });
		const first = tracker.finalize();
		const second = tracker.finalize();
		expect(second).toEqual(first);
		expect(ledger.records).toHaveLength(1);
		expect(ledger.records[0]!.count).toBe(1);
		expect(ledger.records[0]!.audioSeconds).toBe(15);

		clock.current += 30_000;
		expect(tracker.snapshot()).toEqual(first);
		expect(tracker.flush()).toEqual(first);
		expect(
			tracker.recordEvent({
				event_type: "status_update",
				usage: { total_audio_seconds: 99 },
			}),
		).toEqual(first);
		expect(ledger.records).toHaveLength(1);
	});

	test("prices audio, audio-video, and thinking tokens with overridable rates", () => {
		const usage = {
			total_audio_seconds: 120,
			total_audio_video_seconds: 60,
			total_input_tokens: 1_000_000,
			total_output_tokens: 1_000_000,
			total_thought_tokens: 1_000_000,
		};
		const defaults = fixture();
		defaults.tracker.recordEvent({ event_type: "status_update", usage });
		defaults.tracker.flush();
		expect(defaults.ledger.records[0]!.costUsd).toBeCloseTo(16.785, 10);

		const rates: RealtimeUsageRateTable = {
			...DEFAULT_DUPLEX_USAGE_RATES,
			audioPerMinuteUsd: 0.18,
			audioVideoPerMinuteUsd: 0.21,
			thinkingInputPerMillionUsd: 3,
			thinkingOutputPerMillionUsd: 15,
		};
		const custom = fixture({ rates });
		custom.tracker.recordEvent({ event_type: "status_update", usage });
		custom.tracker.flush();
		expect(custom.ledger.records[0]!.costUsd).toBeCloseTo(33.57, 10);
	});

	test("prices Live-1 token usage only when a rate table is configured", () => {
		const rates: RealtimeUsageRateTable = {
			...DEFAULT_DUPLEX_USAGE_RATES,
			thinkingInputPerMillionUsd: 2,
			thinkingOutputPerMillionUsd: 8,
		};
		const { ledger, tracker } = fixture({ modelId: "gemini-live-1", rates });
		tracker.recordEvent({
			event_type: "usage_update",
			usage: {
				total_audio_seconds: 30,
				total_input_tokens: 500_000,
				total_output_tokens: 250_000,
				total_thought_tokens: 250_000,
			},
		});
		tracker.flush();
		expect(ledger.records[0]!.costUsd).toBeCloseTo(5.045, 10);
	});
});
