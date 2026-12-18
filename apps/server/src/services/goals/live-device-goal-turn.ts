import type { AnyTool, ContentPart } from "@tanstack/ai";
import type { GoalRecord } from "@tsukaima/contracts";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk";
import type { ModelRoleResolver, ResolvedModelRole } from "../model-role-routing.ts";
import type { RealtimeSessionModelBroker } from "../realtime/realtime-session-core.ts";
import {
	RealtimeWsBridge,
	type RealtimeWsBridgeScheduler,
	type RealtimeWsFunctionCall,
	type RealtimeWsFunctionResult,
} from "../realtime/realtime-ws-bridge.ts";
import type { GoalTurnImage } from "./goal-adapter.ts";
import type { GoalTargetLeasePort } from "./goal-runner.ts";
import { goalStepModelTraceFields, type GoalStepTraceInput } from "./goal-step-trace.ts";
import {
	createInteractionWithQuotaFallback,
	DEFAULT_LIVE_TURN_SCHEDULER,
	errorCodeOf,
	executeLiveGoalToolCall,
	extractInlineImage,
	extractModelTextFromEvent,
	formatLiveEventDiagnostics,
	GOAL_VERDICT_PREFIX,
	isTurnCompleteEvent,
	readTokenTotals,
	recordLiveEventType,
	toLiveInteractionTools,
} from "./live-device-goal-protocol.ts";

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_RESPONSE_TIMEOUT_MS = 25_000;
const DEFAULT_VERDICT_SETTLE_MS = 400;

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
	readonly signal: AbortSignal;
	readonly targetLease?: GoalTargetLeasePort | undefined;
	readonly traceStep?: ((input: GoalStepTraceInput) => void) | undefined;
	readonly verdictSettleMs?: number | undefined;
}

export type LiveDeviceGoalTurnResult =
	| { readonly kind: "completed"; readonly text: string }
	| { readonly kind: "fallback"; readonly reason: string };

/**
 * Executes one bounded device-goal turn through the `audio.live_interactive` Live Interactions
 * protocol, reusing `RealtimeSessionModelBroker`, `RealtimeWsBridge`, and the Goal's constructively
 * isolated toolset. Returns `{ kind: "fallback" }` on unavailable/handshake/quota/pre-action
 * failures so the caller can seamlessly fall back to `chat.reply` + `decision.fast`.
 */
export async function runLiveDeviceGoalTurn(
	input: LiveDeviceGoalTurnInput,
): Promise<LiveDeviceGoalTurnResult> {
	if (input.signal.aborted) throw new Error("goal_turn_aborted");
	const now = input.now ?? Date.now;
	const scheduler = input.scheduler ?? DEFAULT_LIVE_TURN_SCHEDULER;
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
			if (image !== undefined) bridge?.pushVideoFrame(image);
		},
		surface: "goal",
	});
	const toolMap = new Map<string, AnyTool>(tools.map((tool) => [tool.name, tool]));
	const liveTools = toLiveInteractionTools(tools);

	let created: Awaited<ReturnType<RealtimeSessionModelBroker["createLiveInteraction"]>>;
	try {
		created = await createInteractionWithQuotaFallback({
			broker: input.broker,
			enableVideo: (input.images?.length ?? 0) > 0 || toolMap.has("device_observe"),
			prompt: input.prompt,
			resolved,
			signal: input.signal,
			tools: liveTools,
		});
	} catch (error) {
		if (input.signal.aborted) throw error;
		const code = errorCodeOf(error, "live_create_failed");
		trace(
			{
				durationMs: elapsedMs(),
				errorCode: code,
				kind: "escalate",
				ok: false,
				summary: `Live interaction creation failed (${code}); falling back to chat.reply`,
			},
			{ ...resolved.target, source: resolved.source },
		);
		return { kind: "fallback", reason: code };
	}

	const activeTarget = {
		modelId: created.modelId,
		providerId: created.providerId,
		source: resolved.source,
	};
	const usageTotals = { inputTokens: 0, outputTokens: 0 };
	const seenEventTypes = new Map<string, number>();
	const initialImagePresent = input.images?.[0] !== undefined;
	const eventDiagnostics = (): string =>
		formatLiveEventDiagnostics(seenEventTypes, {
			initialImagePresent,
			toolCount: liveTools.length,
		});
	let accumulatedText = "";
	let totalToolCalls = 0;
	let executedToolCalls = 0;
	let activeToolCalls = 0;
	let sawAnyModelActivity = false;
	let pendingSettleAfterTools = false;
	let completedNormally = false;
	const inFlightTools = new Set<Promise<void>>();

	let settleTurn!: (outcome: LiveDeviceGoalTurnResult) => void;
	let rejectTurn!: (error: Error) => void;
	let turnSettled = false;
	const turnPromise = new Promise<LiveDeviceGoalTurnResult>((resolve, reject) => {
		settleTurn = (outcome) => {
			if (turnSettled) return;
			turnSettled = true;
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
		clearTurnTimers();
		const text =
			accumulatedText.trim() ||
			(executedToolCalls > 0
				? `GOAL_CONTINUE: live interaction completed ${executedToolCalls} tool call(s).`
				: "");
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

	const scheduleVerdictSettle = (): void => {
		if (verdictTimer !== undefined) scheduler.clearTimeout(verdictTimer);
		verdictTimer = scheduler.setTimeout(
			() => {
				verdictTimer = undefined;
				if (activeToolCalls === 0) finishTurnWithText();
				else pendingSettleAfterTools = true;
			},
			Math.max(1, input.verdictSettleMs ?? DEFAULT_VERDICT_SETTLE_MS),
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

	const onAbort = (): void => {
		clearTurnTimers();
		rejectTurn(new Error("goal_turn_aborted"));
	};
	input.signal.addEventListener("abort", onAbort, { once: true });

	bridge = new RealtimeWsBridge({
		broker: input.broker,
		enableVideo: true,
		interactionId: created.interactionId,
		modelId: created.modelId,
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
			const textPart = extractModelTextFromEvent(event);
			if (textPart !== null) {
				sawAnyModelActivity = true;
				if (responseTimer !== undefined) {
					scheduler.clearTimeout(responseTimer);
					responseTimer = undefined;
				}
				accumulatedText = textPart.replace ? textPart.text : `${accumulatedText}${textPart.text}`;
				if (GOAL_VERDICT_PREFIX.test(accumulatedText.trim()) && activeToolCalls === 0) {
					scheduleVerdictSettle();
				}
			}
			if (isTurnCompleteEvent(event)) {
				if (activeToolCalls === 0) finishTurnWithText();
				else pendingSettleAfterTools = true;
			}
		},
		onFunctionCall,
		providerId: created.providerId,
		scheduler,
		signal: input.signal,
	});

	let handshakeTimer: unknown;
	try {
		await Promise.race([
			bridge.connect(),
			new Promise<never>((_resolve, reject) => {
				handshakeTimer = scheduler.setTimeout(
					() =>
						reject(
							Object.assign(new Error("live_handshake_timeout"), {
								code: "live_handshake_timeout",
							}),
						),
					Math.max(1, input.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS),
				);
			}),
		]);
	} catch (error) {
		if (handshakeTimer !== undefined) scheduler.clearTimeout(handshakeTimer);
		input.signal.removeEventListener("abort", onAbort);
		await bridge.detach().catch(() => undefined);
		await input.broker
			.cancelLiveInteraction({
				interactionId: created.interactionId,
				providerId: created.providerId,
			})
			.catch(() => undefined);
		if (input.signal.aborted) throw error;
		const code = errorCodeOf(error, "live_handshake_failed");
		trace(
			{
				durationMs: elapsedMs(),
				errorCode: code,
				kind: "escalate",
				ok: false,
				summary: `Live WebSocket handshake failed (${code}); falling back to chat.reply`,
			},
			activeTarget,
		);
		return { kind: "fallback", reason: code };
	}
	if (handshakeTimer !== undefined) scheduler.clearTimeout(handshakeTimer);

	const initialImage = input.images?.[0];
	if (initialImage !== undefined) {
		bridge.pushVideoFrame({ data: initialImage.data, mimeType: initialImage.mimeType });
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
		if (input.signal.aborted || !completedNormally) {
			await bridge.detach().catch(() => undefined);
			await input.broker
				.cancelLiveInteraction({
					interactionId: created.interactionId,
					providerId: created.providerId,
				})
				.catch(() => undefined);
		} else {
			const completeRes = await bridge
				.complete()
				.catch(() => ({ cancelled: false, completed: false }));
			if (!completeRes.completed && !completeRes.cancelled) {
				await input.broker
					.cancelLiveInteraction({
						interactionId: created.interactionId,
						providerId: created.providerId,
					})
					.catch(() => undefined);
			}
		}
	}
}
