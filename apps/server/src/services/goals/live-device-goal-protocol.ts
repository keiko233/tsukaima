import { MODEL_CAPABILITIES, type PluginLiveInteractionTool } from "@tsukaima/sdk";
import {
	GEMINI_LIVE_1_MODEL,
	GEMINI_LIVE_DUPLEX_MODEL,
	GEMINI_LIVE_FALLBACK_MODEL,
} from "../ai-provider-live-gemini.ts";
import type { ResolvedModelRole } from "../model-role-routing.ts";
import type { RealtimeSessionModelBroker } from "../realtime/realtime-session-core.ts";
import type { RealtimeWsBridgeScheduler, RealtimeWsDict } from "../realtime/realtime-ws-bridge.ts";

export const GOAL_VERDICT_PREFIX =
	/^(?:GOAL_DONE|GOAL_WAIT|GOAL_ATTENTION|GOAL_CONTINUE|GOAL_FAST_SUBGOAL):/u;

/**
 * Extracts a valid trailing `GOAL_*:` verdict from model output.
 *
 * Accepts either:
 * - the final non-empty line when it starts with a `GOAL_*:` prefix (ignoring earlier prose or
 *   superseded verdict lines, and never promoting an embedded/quoted `GOAL_DONE:` followed by
 *   trailing prose), or
 * - a trailing multiline `GOAL_FAST_SUBGOAL: { ... }` JSON payload block.
 */
export function extractTrailingGoalVerdict(rawText: string): string | undefined {
	const trimmed = rawText.trim();
	if (trimmed.length === 0) return undefined;
	const lines = trimmed.split(/\r?\n/u);
	let lastIdx = lines.length - 1;
	while (lastIdx >= 0 && (lines[lastIdx]?.trim().length ?? 0) === 0) {
		lastIdx -= 1;
	}
	if (lastIdx < 0) return undefined;
	const lastLine = lines[lastIdx]?.trim() ?? "";
	if (GOAL_VERDICT_PREFIX.test(lastLine)) {
		return lastLine;
	}
	if (lastLine.endsWith("}")) {
		for (let idx = lastIdx; idx >= 0; idx -= 1) {
			const line = lines[idx]?.trim() ?? "";
			if (!line.startsWith("GOAL_FAST_SUBGOAL:")) continue;
			const block = [line, ...lines.slice(idx + 1, lastIdx + 1)].join("\n").trim();
			const payload = block.slice("GOAL_FAST_SUBGOAL:".length).trim();
			if (payload.startsWith("{") && payload.endsWith("}")) return block;
			break;
		}
	}
	return undefined;
}

export const MUTATING_DEVICE_TOOLS = new Set<string>([
	"device_act",
	"device-control.act",
	"device_exec",
	"device-control.exec",
	"device_ground_and_act",
	"device-control.ground_and_act",
	"device_policy",
	"device-control.policy",
	"device_autopilot",
	"device-control.autopilot",
	"device_servo_drag",
	"device-control.servo_drag",
]);

export const LIVE_DEVICE_GOAL_SYSTEM_INSTRUCTION = [
	"You are operating a Tsukaima Device Goal over a live multimodal session.",
	"Inspect the streamed [0, 1000] SoM screen frames and use only the declared Goal tools to observe, act, watch, or update the Goal notebook.",
	"Never claim an action succeeded before receiving its tool function_result.",
	"Finish your turn with one concise line prefixed by GOAL_DONE:, GOAL_WAIT:, GOAL_ATTENTION:, GOAL_FAST_SUBGOAL:, or GOAL_CONTINUE:.",
].join(" ");

export const DEFAULT_LIVE_TURN_SCHEDULER: RealtimeWsBridgeScheduler = {
	clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
	setInterval: (fn, ms) => setInterval(fn, ms),
	setTimeout: (fn, ms) => setTimeout(fn, ms),
};

export function isRecord(value: unknown): value is RealtimeWsDict {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorCodeOf(error: unknown, fallback: string): string {
	if (isRecord(error) && typeof error.code === "string" && error.code.trim().length > 0) {
		return error.code.trim();
	}
	return fallback;
}

export function errorMessageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function quotaFallbackModelId(error: unknown, currentModelId: string): string | undefined {
	if (!isRecord(error) || error.code !== "LIVE_QUOTA_EXHAUSTED") return undefined;
	const preferred =
		typeof error.fallbackModelId === "string" && error.fallbackModelId.trim().length > 0
			? error.fallbackModelId.trim()
			: GEMINI_LIVE_FALLBACK_MODEL;
	return preferred === currentModelId ? undefined : preferred;
}

function firstText(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (isRecord(value) && typeof value.text === "string") return value.text;
	return undefined;
}

const MAX_TRACKED_EVENT_TYPES = 12;
const MAX_EVENT_TYPE_CHARS = 48;

export function liveEventTypeOf(event: RealtimeWsDict): string {
	return (
		typeof event.event_type === "string"
			? event.event_type
			: typeof event.type === "string"
				? event.type
				: "unknown"
	)
		.trim()
		.slice(0, MAX_EVENT_TYPE_CHARS)
		.toLowerCase();
}

export function recordLiveEventType(counts: Map<string, number>, event: RealtimeWsDict): void {
	const type = liveEventTypeOf(event) || "unknown";
	const existing = counts.get(type);
	if (existing !== undefined) {
		counts.set(type, existing + 1);
		return;
	}
	if (counts.size < MAX_TRACKED_EVENT_TYPES) {
		counts.set(type, 1);
		return;
	}
	counts.set("other", (counts.get("other") ?? 0) + 1);
}

export function formatLiveEventDiagnostics(
	counts: ReadonlyMap<string, number>,
	meta: { readonly initialImagePresent: boolean; readonly toolCount: number },
): string {
	const events =
		counts.size === 0
			? "none"
			: [...counts.entries()].map(([type, count]) => `${type}:${count}`).join(",");
	return `events=${events} initialImage=${meta.initialImagePresent ? "yes" : "no"} tools=${meta.toolCount}`;
}

export function extractModelTextFromEvent(event: RealtimeWsDict): {
	readonly replace?: boolean;
	readonly text: string;
} | null {
	const type = liveEventTypeOf(event);
	const serverContent = isRecord(event.server_content)
		? event.server_content
		: isRecord(event.serverContent)
			? event.serverContent
			: undefined;
	if (serverContent !== undefined) {
		const out = firstText(serverContent.output_transcription ?? serverContent.outputTranscription);
		if (out !== undefined && out.length > 0) return { text: out };
		const modelTurn = isRecord(serverContent.model_turn)
			? serverContent.model_turn
			: isRecord(serverContent.modelTurn)
				? serverContent.modelTurn
				: undefined;
		if (modelTurn !== undefined && Array.isArray(modelTurn.parts)) {
			const joined = modelTurn.parts
				.map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
				.join("");
			if (joined.length > 0) return { text: joined };
		}
	}
	const explicitSource =
		typeof event.source === "string"
			? event.source.toLowerCase()
			: typeof event.role === "string"
				? event.role.toLowerCase()
				: undefined;
	if (explicitSource === "user" || explicitSource === "input" || type.includes("input")) {
		return null;
	}
	if (type === "output.transcript.delta" || type === "output.transcription.delta") {
		if (
			typeof event.transcription_type === "string" &&
			event.transcription_type.trim().toLowerCase() === "interim"
		) {
			return null;
		}
		const text =
			firstText(event.text) ??
			firstText(event.delta) ??
			firstText(event.transcript) ??
			firstText(event.transcription);
		if (text !== undefined && text.length > 0) return { text };
		return null;
	}
	if (type === "step.delta" && (explicitSource === "model" || explicitSource === "assistant")) {
		const text = firstText(event.delta) ?? firstText(event.text);
		if (text !== undefined && text.length > 0) return { text };
		return null;
	}
	if (
		type === "output.text.delta" ||
		type === "output.text" ||
		type === "output.text.done" ||
		type === "output.transcript" ||
		type === "output.transcription" ||
		type === "text"
	) {
		const text =
			firstText(event.delta) ??
			firstText(event.text) ??
			firstText(event.transcript) ??
			firstText(event.transcription);
		if (text !== undefined && text.length > 0) {
			return { replace: type === "output.text.done" && event.delta === undefined, text };
		}
	}
	if (type === "interaction.completed") {
		const text = firstText(event.text);
		if (text !== undefined && text.length > 0) return { replace: true, text };
	}
	return null;
}

export function isModelTranscriptStopEvent(event: RealtimeWsDict): boolean {
	const type = liveEventTypeOf(event);
	if (type !== "output.transcript.stop" && type !== "output.transcription.stop") return false;
	const explicitSource =
		typeof event.source === "string"
			? event.source.toLowerCase()
			: typeof event.role === "string"
				? event.role.toLowerCase()
				: undefined;
	return explicitSource !== "user" && explicitSource !== "input";
}

export function isTurnCompleteEvent(event: RealtimeWsDict, sawModelActivity = true): boolean {
	const type = liveEventTypeOf(event);
	if (
		type === "interaction.completed" ||
		type === "turn.complete" ||
		type === "interaction.turn_complete" ||
		type === "output.done" ||
		type === "output.text.done"
	) {
		return true;
	}
	if (
		sawModelActivity &&
		type === "interaction.status_update" &&
		typeof event.status === "string" &&
		event.status.trim().toLowerCase() === "idle"
	) {
		return true;
	}
	const serverContent = isRecord(event.server_content)
		? event.server_content
		: isRecord(event.serverContent)
			? event.serverContent
			: undefined;
	return serverContent?.turn_complete === true || serverContent?.turnComplete === true;
}

export function readTokenTotals(
	event: RealtimeWsDict,
	totals: { inputTokens: number; outputTokens: number },
): void {
	const type = liveEventTypeOf(event);
	const payload = isRecord(event.usage)
		? event.usage
		: isRecord(event.interaction) && isRecord(event.interaction.usage)
			? event.interaction.usage
			: isRecord(event.usage_update)
				? event.usage_update
				: type === "interaction.status_update"
					? event
					: undefined;
	if (payload === undefined) return;
	const input =
		typeof payload.total_input_tokens === "number" && Number.isFinite(payload.total_input_tokens)
			? payload.total_input_tokens
			: payload.input_tokens;
	if (typeof input === "number" && Number.isFinite(input) && input >= 0) {
		totals.inputTokens = Math.max(totals.inputTokens, Math.trunc(input));
	}
	const hasTotalOutput =
		typeof payload.total_output_tokens === "number" &&
		Number.isFinite(payload.total_output_tokens) &&
		payload.total_output_tokens >= 0;
	const thoughtTokens =
		typeof payload.thought_tokens === "number" &&
		Number.isFinite(payload.thought_tokens) &&
		payload.thought_tokens >= 0
			? payload.thought_tokens
			: 0;
	const outputTokens =
		typeof payload.output_tokens === "number" &&
		Number.isFinite(payload.output_tokens) &&
		payload.output_tokens >= 0
			? payload.output_tokens
			: 0;
	const output = hasTotalOutput
		? (payload.total_output_tokens as number)
		: outputTokens + thoughtTokens;
	if (hasTotalOutput || output > 0) {
		totals.outputTokens = Math.max(totals.outputTokens, Math.trunc(output));
	}
}

export interface DeterministicGoalLiveModelSelection {
	readonly actionReliabilityMode: "deterministic_agent" | "duplex_collab";
	readonly modelId: string;
	readonly providerId: string;
	readonly thinkingLevel?: "low" | undefined;
}

/**
 * Autonomous Device Goals lack a live microphone stream and rely on discrete text turns plus
 * deterministic multi-step tool calling, so prefer `gemini-live-1` over `gemini-live-duplex-1`
 * whenever the provider advertises it.
 */
export async function resolveDeterministicGoalLiveModel(input: {
	readonly broker: Pick<RealtimeSessionModelBroker, "listModels">;
	readonly resolved: ResolvedModelRole;
}): Promise<DeterministicGoalLiveModelSelection> {
	const current = input.resolved.target;
	if (current.modelId === GEMINI_LIVE_1_MODEL) {
		return {
			actionReliabilityMode: "deterministic_agent",
			modelId: current.modelId,
			providerId: current.providerId,
			thinkingLevel: "low",
		};
	}
	if (current.modelId === GEMINI_LIVE_DUPLEX_MODEL) {
		const models = await input.broker
			.listModels({
				capability: MODEL_CAPABILITIES.liveInteractive,
				providerId: current.providerId,
			})
			.catch(() => []);
		const live1 = models.find((model) => model.id === GEMINI_LIVE_1_MODEL);
		if (live1 !== undefined) {
			return {
				actionReliabilityMode: "deterministic_agent",
				modelId: live1.id,
				providerId: live1.providerId,
				thinkingLevel: "low",
			};
		}
	}
	return {
		actionReliabilityMode: "duplex_collab",
		modelId: current.modelId,
		providerId: current.providerId,
	};
}

export async function createInteractionWithQuotaFallback(input: {
	readonly broker: RealtimeSessionModelBroker;
	readonly enableVideo: boolean;
	readonly omitInitialInput?: boolean | undefined;
	readonly prompt: string;
	readonly resolved: ResolvedModelRole;
	readonly selection?: DeterministicGoalLiveModelSelection | undefined;
	readonly signal: AbortSignal;
	readonly tools: readonly PluginLiveInteractionTool[];
}) {
	const initialModelId = input.selection?.modelId ?? input.resolved.target.modelId;
	const initialProviderId = input.selection?.providerId ?? input.resolved.target.providerId;
	const buildReq = (modelId: string, providerId: string) => {
		const isLive1 = modelId === GEMINI_LIVE_1_MODEL;
		const inputSteps =
			input.omitInitialInput === true && isLive1
				? []
				: [
						{
							content: [{ text: input.prompt, type: "text" as const }],
							type: "user_input" as const,
						},
					];
		return {
			actionReliabilityMode: isLive1
				? ("deterministic_agent" as const)
				: ("duplex_collab" as const),
			enableVideo: input.enableVideo,
			inputSteps,
			modelId,
			providerId,
			signal: input.signal,
			systemInstruction: LIVE_DEVICE_GOAL_SYSTEM_INSTRUCTION,
			...(isLive1 ? { thinkingLevel: "low" as const } : {}),
			...(input.tools.length === 0 ? {} : { tools: input.tools }),
			transport: "server_ws" as const,
		};
	};
	try {
		return await input.broker.createLiveInteraction(buildReq(initialModelId, initialProviderId));
	} catch (error) {
		if (input.signal.aborted) throw error;
		const fallbackModelId = quotaFallbackModelId(error, initialModelId);
		if (fallbackModelId === undefined) throw error;
		const models = await input.broker
			.listModels({
				capability: MODEL_CAPABILITIES.liveInteractive,
				providerId: initialProviderId,
			})
			.catch(() => []);
		const fallbackModel = models.find((model) => model.id === fallbackModelId);
		if (fallbackModel === undefined) throw error;
		return await input.broker.createLiveInteraction(
			buildReq(fallbackModel.id, fallbackModel.providerId),
		);
	}
}
