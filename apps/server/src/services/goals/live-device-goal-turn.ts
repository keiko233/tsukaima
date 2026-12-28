import type { AnyTool, ContentPart } from "@tanstack/ai";
import type { GoalRecord } from "@tsukaima/contracts";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk";
import { GEMINI_LIVE_1_MODEL } from "../ai-provider-live-gemini.ts";
import type { ModelRoleResolver, ResolvedModelRole } from "../model-role-routing.ts";
import { extractSessionResumptionUpdate } from "../realtime/live-session-pool.ts";
import type { RealtimeSessionModelBroker } from "../realtime/realtime-session-core.ts";
import type {
	RealtimeWsBridge,
	RealtimeWsBridgeScheduler,
	RealtimeWsFunctionCall,
	RealtimeWsFunctionResult,
	RealtimeWsTurnHandlers,
} from "../realtime/realtime-ws-bridge.ts";
import type { GoalTurnImage } from "./goal-adapter.ts";
import type { GoalTargetLeasePort } from "./goal-runner.ts";
import { goalStepModelTraceFields, type GoalStepTraceInput } from "./goal-step-trace.ts";
import {
	acquireGoalLiveSession,
	finalizeGoalLiveSession,
	GoalLiveAcquireError,
	type AcquiredGoalLiveSession,
	type GoalLiveSessionLease,
	type GoalLiveSessionPool,
} from "./live-device-goal-pool.ts";
import {
	DEFAULT_LIVE_TURN_SCHEDULER,
	errorCodeOf,
	extractModelTextFromEvent,
	extractTrailingGoalVerdict,
	formatLiveEventDiagnostics,
	isModelTranscriptStopEvent,
	isTurnCompleteEvent,
	readTokenTotals,
	recordLiveEventType,
	resolveDeterministicGoalLiveModel,
	type DeterministicGoalLiveModelSelection,
} from "./live-device-goal-protocol.ts";
import {
	executeLiveGoalToolCall,
	extractInlineImage,
	toLiveInteractionTools,
} from "./live-device-goal-tools.ts";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_RESPONSE_TIMEOUT_MS = 25_000;
const DEFAULT_VERDICT_SETTLE_MS = 400;
const DEFAULT_NON_VERDICT_TRANSCRIPT_STOP_SETTLE_MS = 1_500;

export interface LiveDeviceGoalToolHost {
	resolveToolsForConversation?(
		conversationId: string,
		options?: {
			readonly onEphemeralToolImages?:
				| ((callId: string, parts: readonly ContentPart[]) => void)
				| undefined;
			readonly surface?: "chat" | "workspace" | "goal" | undefined;
		},
	): Promise<readonly AnyTool[]>;
}

export interface LiveDeviceGoalTurnInput {
	readonly broker: RealtimeSessionModelBroker;
	readonly goal: GoalRecord;
	readonly handshakeTimeoutMs?: number | undefined;
	readonly host: LiveDeviceGoalToolHost;
	readonly images?: readonly GoalTurnImage[] | undefined;
	readonly modelRoleResolver: Pick<ModelRoleResolver, "resolve">;
	readonly now?: (() => number) | undefined;
	readonly prompt: string;
	readonly responseTimeoutMs?: number | undefined;
	readonly scheduler?: RealtimeWsBridgeScheduler | undefined;
	readonly sessionPool?: GoalLiveSessionPool | undefined;
	readonly signal: AbortSignal;
	readonly targetLease?: GoalTargetLeasePort | undefined;
	readonly traceStep?: ((input: GoalStepTraceInput) => void) | undefined;
	readonly verdictSettleMs?: number | undefined;
}

export type LiveDeviceGoalTurnResult =
	| { readonly kind: "completed"; readonly text: string }
	| { readonly kind: "fallback"; readonly reason: string };

/**
 * Executes one bounded device-goal turn through `audio.live_interactive`. When `sessionPool` is
 * supplied, prefers `gemini-live-1` (`deterministic_agent`) and reuses warm pooled WebSockets
 * across consecutive Goal steps; omits pooling on `gemini-live-duplex-1` or unpooled unit calls.
 */
export async function runLiveDeviceGoalTurn(
	input: LiveDeviceGoalTurnInput,
): Promise<LiveDeviceGoalTurnResult> {
	if (input.signal.aborted) throw new Error("goal_turn_aborted");
	const now = input.now ?? Date.now;
	const scheduler = input.scheduler ?? DEFAULT_LIVE_TURN_SCHEDULER;
	const handshakeTimeoutMs = Math.max(1, input.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
	const startedAtMs = now();
	const elapsedMs = (): number => Math.max(0, Math.round(now() - startedAtMs));

	const trace = (
		fields: Omit<
			GoalStepTraceInput,
			"modelId" | "modelRole" | "modelSource" | "providerId" | "source"
		>,
		target?: {
			readonly modelId?: string | undefined;
			readonly providerId?: string | undefined;
			readonly source?: ResolvedModelRole["source"] | undefined;
		},
	): void => {
		try {
			input.traceStep?.({
				...fields,
				...goalStepModelTraceFields("audio.live_interactive", target),
				source: "planner",
			});
		} catch {}
	};

	const resolved = await input.modelRoleResolver
		.resolve(MODEL_CAPABILITIES.liveInteractive)
		.catch(() => undefined);
	if (resolved === undefined || resolved.source === "native") {
		trace({
			durationMs: elapsedMs(),
			errorCode: "live_model_unavailable",
			kind: "escalate",
			ok: false,
			summary: "Live device goal model unavailable; falling back to chat.reply",
		});
		return { kind: "fallback", reason: "live_model_unavailable" };
	}

	if (input.host.resolveToolsForConversation === undefined) {
		trace(
			{
				durationMs: elapsedMs(),
				errorCode: "goal_tools_unavailable",
				kind: "escalate",
				ok: false,
				summary: "Goal tool resolver unavailable for live turn; falling back to chat.reply",
			},
			{ ...resolved.target, source: resolved.source },
		);
		return { kind: "fallback", reason: "goal_tools_unavailable" };
	}

	let bridge: RealtimeWsBridge | undefined;
	const tools = await input.host.resolveToolsForConversation(input.goal.durableConversationId, {
		onEphemeralToolImages: (_callId, parts) => {
			const image = extractInlineImage(parts);
			if (image !== undefined) {
				bridge?.pushVideoFrame(image);
				bridge?.flushVideoFrameNow();
			}
		},
		surface: "goal",
	});
	const toolMap = new Map<string, AnyTool>(tools.map((tool) => [tool.name, tool]));
	const liveTools = toLiveInteractionTools(tools);
	const enableVideo = (input.images?.length ?? 0) > 0 || toolMap.has("device_observe");
	const selection: DeterministicGoalLiveModelSelection | undefined =
		input.sessionPool !== undefined
			? await resolveDeterministicGoalLiveModel({ broker: input.broker, resolved })
			: undefined;
	const activeTarget = {
		modelId: selection?.modelId ?? resolved.target.modelId,
		providerId: selection?.providerId ?? resolved.target.providerId,
		source: resolved.source,
	};

	const usageTotals = { inputTokens: 0, outputTokens: 0 };
	const seenEventTypes = new Map<string, number>();
	const initialImage = input.images?.[0];
	const eventDiagnostics = (): string =>
		formatLiveEventDiagnostics(seenEventTypes, {
			initialImagePresent: initialImage !== undefined,
			toolCount: liveTools.length,
		});
	let accumulatedText = "";
	let totalToolCalls = 0;
	let executedToolCalls = 0;
	let activeToolCalls = 0;
	let sawAnyModelActivity = false;
	let pendingSettleAfterTools = false;
	let completedNormally = false;
	let fallbackReason: string | undefined;
	let lease: GoalLiveSessionLease | undefined;
	const inFlightTools = new Set<Promise<void>>();

	let settleTurn!: (outcome: LiveDeviceGoalTurnResult) => void;
	let rejectTurn!: (error: Error) => void;
	let turnSettled = false;
	const turnPromise = new Promise<LiveDeviceGoalTurnResult>((resolve, reject) => {
		settleTurn = (outcome) => {
			if (turnSettled) return;
			turnSettled = true;
			if (outcome.kind === "fallback") fallbackReason = outcome.reason;
			resolve(outcome);
		};
		rejectTurn = (error) => {
			if (turnSettled) return;
			turnSettled = true;
			reject(error);
		};
	});

	let responseTimer: unknown;
	let verdictTimer: unknown;
	const clearTurnTimers = (): void => {
		if (responseTimer !== undefined) {
			scheduler.clearTimeout(responseTimer);
			responseTimer = undefined;
		}
		if (verdictTimer !== undefined) {
			scheduler.clearTimeout(verdictTimer);
			verdictTimer = undefined;
		}
	};

	const finishTurnWithText = (): void => {
		if (turnSettled) return;
		clearTurnTimers();
		const rawText = accumulatedText.trim();
		const trailingVerdict = extractTrailingGoalVerdict(rawText);
		const text =
			rawText.length === 0
				? executedToolCalls > 0
					? `GOAL_CONTINUE: live interaction completed ${executedToolCalls} tool call(s).`
					: ""
				: executedToolCalls > 0 && trailingVerdict === undefined
					? `GOAL_CONTINUE: ${rawText}`
					: rawText;
		if (text.length === 0 && executedToolCalls === 0) {
			trace(
				{
					durationMs: elapsedMs(),
					errorCode: "live_empty_response",
					kind: "escalate",
					ok: false,
					summary: `Live interaction returned no output (${eventDiagnostics()}); falling back to chat.reply`,
				},
				activeTarget,
			);
			settleTurn({ kind: "fallback", reason: "live_empty_response" });
			return;
		}
		if (executedToolCalls === 0 && trailingVerdict === undefined) {
			trace(
				{
					durationMs: elapsedMs(),
					...(usageTotals.inputTokens > 0 ? { inputTokens: usageTotals.inputTokens } : {}),
					errorCode: "live_missing_verdict_no_tools",
					kind: "escalate",
					ok: false,
					...(usageTotals.outputTokens > 0 ? { outputTokens: usageTotals.outputTokens } : {}),
					summary: `Live turn returned non-verdict text with 0 tool calls (${eventDiagnostics()}); falling back to chat.reply`,
				},
				activeTarget,
			);
			settleTurn({ kind: "fallback", reason: "live_missing_verdict_no_tools" });
			return;
		}
		completedNormally = true;
		trace(
			{
				durationMs: elapsedMs(),
				...(usageTotals.inputTokens > 0 ? { inputTokens: usageTotals.inputTokens } : {}),
				kind: "decision",
				ok: true,
				...(usageTotals.outputTokens > 0 ? { outputTokens: usageTotals.outputTokens } : {}),
				summary: `Live turn completed (${totalToolCalls} tool calls)`,
			},
			activeTarget,
		);
		settleTurn({ kind: "completed", text });
	};

	const scheduleVerdictSettle = (delayOverrideMs?: number): void => {
		if (turnSettled) return;
		if (verdictTimer !== undefined) scheduler.clearTimeout(verdictTimer);
		verdictTimer = scheduler.setTimeout(
			() => {
				verdictTimer = undefined;
				if (turnSettled) return;
				if (activeToolCalls === 0) finishTurnWithText();
				else pendingSettleAfterTools = true;
			},
			Math.max(1, delayOverrideMs ?? input.verdictSettleMs ?? DEFAULT_VERDICT_SETTLE_MS),
		);
	};

	const onFunctionCall = (call: RealtimeWsFunctionCall): Promise<RealtimeWsFunctionResult> => {
		sawAnyModelActivity = true;
		activeToolCalls += 1;
		totalToolCalls += 1;
		if (responseTimer !== undefined) {
			scheduler.clearTimeout(responseTimer);
			responseTimer = undefined;
		}
		const run = executeLiveGoalToolCall({
			call,
			onExecuted: () => {
				executedToolCalls += 1;
			},
			onRejected: (errorCode, summary) => {
				trace(
					{ durationMs: 0, errorCode, kind: "tool", ok: false, summary, toolName: call.name },
					activeTarget,
				);
			},
			signal: input.signal,
			targetId: input.goal.targetId,
			targetLease: input.targetLease,
			toolMap,
		});
		const tracked = run
			.then(() => undefined)
			.finally(() => {
				inFlightTools.delete(tracked);
				activeToolCalls = Math.max(0, activeToolCalls - 1);
				if (activeToolCalls === 0 && pendingSettleAfterTools) {
					pendingSettleAfterTools = false;
					finishTurnWithText();
				}
			});
		inFlightTools.add(tracked);
		return run;
	};

	const handlers: RealtimeWsTurnHandlers = {
		onClose: () => {
			clearTurnTimers();
			if (turnSettled) return;
			if (executedToolCalls > 0) {
				finishTurnWithText();
				return;
			}
			trace(
				{
					durationMs: elapsedMs(),
					errorCode: "live_ws_closed",
					kind: "escalate",
					ok: false,
					summary: "Live WebSocket closed before response; falling back to chat.reply",
				},
				activeTarget,
			);
			settleTurn({ kind: "fallback", reason: "live_ws_closed" });
		},
		onError: (error) => {
			if (turnSettled || !bridge?.connected) return;
			clearTurnTimers();
			if (executedToolCalls > 0) {
				finishTurnWithText();
				return;
			}
			const code = errorCodeOf(error, "live_ws_error");
			trace(
				{
					durationMs: elapsedMs(),
					errorCode: code,
					kind: "escalate",
					ok: false,
					summary: `Live WebSocket error (${code}); falling back to chat.reply`,
				},
				activeTarget,
			);
			settleTurn({ kind: "fallback", reason: code });
		},
		onEvent: (event) => {
			recordLiveEventType(seenEventTypes, event);
			readTokenTotals(event, usageTotals);
			const resumption = extractSessionResumptionUpdate(event, now());
			if (resumption !== undefined)
				lease?.recordResumptionUpdate(resumption.handle, resumption.resumable);
			const textPart = extractModelTextFromEvent(event);
			if (textPart !== null) {
				sawAnyModelActivity = true;
				if (responseTimer !== undefined) {
					scheduler.clearTimeout(responseTimer);
					responseTimer = undefined;
				}
				accumulatedText = textPart.replace ? textPart.text : `${accumulatedText}${textPart.text}`;
				if (extractTrailingGoalVerdict(accumulatedText) !== undefined && activeToolCalls === 0) {
					scheduleVerdictSettle();
				}
			}
			if (isModelTranscriptStopEvent(event) && activeToolCalls === 0) {
				if (extractTrailingGoalVerdict(accumulatedText) !== undefined || executedToolCalls > 0) {
					scheduleVerdictSettle();
				} else if (accumulatedText.trim().length > 0) {
					scheduleVerdictSettle(
						Math.max(
							input.verdictSettleMs ?? DEFAULT_VERDICT_SETTLE_MS,
							DEFAULT_NON_VERDICT_TRANSCRIPT_STOP_SETTLE_MS,
						),
					);
				}
			}
			if (isTurnCompleteEvent(event, sawAnyModelActivity)) {
				if (activeToolCalls === 0) finishTurnWithText();
				else pendingSettleAfterTools = true;
			}
		},
		onFunctionCall,
	};

	const onAbort = (): void => {
		clearTurnTimers();
		rejectTurn(new Error("goal_turn_aborted"));
	};
	input.signal.addEventListener("abort", onAbort, { once: true });

	let acquired: AcquiredGoalLiveSession;
	const usePool =
		input.sessionPool !== undefined &&
		selection !== undefined &&
		selection.modelId === GEMINI_LIVE_1_MODEL;
	try {
		acquired = await acquireGoalLiveSession({
			broker: input.broker,
			enableVideo,
			goalId: input.goal.id,
			handlers,
			handshakeTimeoutMs,
			now,
			prompt: input.prompt,
			resolved,
			scheduler,
			selection,
			sessionPool: input.sessionPool,
			signal: input.signal,
			targetId: input.goal.targetId,
			tools: liveTools,
			usePool,
		});
		bridge = acquired.bridge;
		lease = acquired.lease;
		activeTarget.modelId = acquired.modelId;
		activeTarget.providerId = acquired.providerId;
	} catch (error) {
		input.signal.removeEventListener("abort", onAbort);
		if (input.signal.aborted) throw error;
		const code =
			error instanceof GoalLiveAcquireError ? error.code : errorCodeOf(error, "live_create_failed");
		const stageLabel =
			error instanceof GoalLiveAcquireError && error.stage === "handshake"
				? "Live WebSocket handshake failed"
				: "Live interaction creation failed";
		trace(
			{
				durationMs: elapsedMs(),
				errorCode: code,
				kind: "escalate",
				ok: false,
				summary: `${stageLabel} (${code}); falling back to chat.reply`,
			},
			activeTarget,
		);
		return { kind: "fallback", reason: code };
	}

	if (initialImage !== undefined) {
		bridge.pushVideoFrame({ data: initialImage.data, mimeType: initialImage.mimeType });
		bridge.flushVideoFrameNow();
	}
	if (lease !== undefined && !bridge.sendTextInput(input.prompt)) {
		input.signal.removeEventListener("abort", onAbort);
		bridge.setTurnHandlers({});
		lease.markUnhealthy("live_send_input_failed");
		await lease.release({ evict: true }).catch(() => undefined);
		trace(
			{
				durationMs: elapsedMs(),
				errorCode: "live_send_input_failed",
				kind: "escalate",
				ok: false,
				summary: "Warm live session rejected text input; falling back to chat.reply",
			},
			activeTarget,
		);
		return { kind: "fallback", reason: "live_send_input_failed" };
	}
	responseTimer = scheduler.setTimeout(
		() => {
			responseTimer = undefined;
			if (sawAnyModelActivity || turnSettled) return;
			trace(
				{
					durationMs: elapsedMs(),
					errorCode: "live_response_timeout",
					kind: "escalate",
					ok: false,
					summary: `Live model produced no response in time (${eventDiagnostics()}); falling back to chat.reply`,
				},
				activeTarget,
			);
			settleTurn({ kind: "fallback", reason: "live_response_timeout" });
		},
		Math.max(1, input.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS),
	);

	try {
		return await turnPromise;
	} finally {
		clearTurnTimers();
		input.signal.removeEventListener("abort", onAbort);
		if (inFlightTools.size > 0 && !input.signal.aborted) {
			await Promise.allSettled(inFlightTools);
			await Promise.resolve();
		}
		await finalizeGoalLiveSession({
			aborted: input.signal.aborted,
			broker: input.broker,
			completedNormally,
			fallbackReason,
			session: acquired,
		});
	}
}
