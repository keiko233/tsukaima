import { convertSchemaToJsonSchema, type AnyTool, type ContentPart } from "@tanstack/ai";
import { MODEL_CAPABILITIES, type PluginLiveInteractionTool } from "@tsukaima/sdk";
import { GEMINI_LIVE_FALLBACK_MODEL } from "../ai-provider-live-gemini.ts";
import type { ResolvedModelRole } from "../model-role-routing.ts";
import type { RealtimeSessionModelBroker } from "../realtime/realtime-session-core.ts";
import type {
	RealtimeWsBridgeScheduler,
	RealtimeWsDict,
	RealtimeWsFunctionCall,
	RealtimeWsFunctionResult,
} from "../realtime/realtime-ws-bridge.ts";
import type { GoalTargetLeasePort } from "./goal-runner.ts";

const MAX_TOOL_RESULT_STRING_CHARS = 8_000;

export const GOAL_VERDICT_PREFIX =
	/^(?:GOAL_DONE|GOAL_WAIT|GOAL_ATTENTION|GOAL_CONTINUE|GOAL_FAST_SUBGOAL):/mu;

export const MUTATING_DEVICE_TOOLS = new Set<string>([
	"device_act",
	"device-control.act",
	"device_exec",
	"device-control.exec",
	"device_policy",
	"device-control.policy",
	"device_autopilot",
	"device-control.autopilot",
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

export function toLiveInteractionTools(
	tools: readonly AnyTool[],
): readonly PluginLiveInteractionTool[] {
	return tools.map((tool) => {
		const converted =
			tool.inputSchema === undefined ? undefined : convertSchemaToJsonSchema(tool.inputSchema);
		const parameters: Readonly<Record<string, unknown>> = isRecord(converted)
			? {
					...converted,
					...(converted.type === undefined ? { type: "object" } : {}),
					...(converted.type === undefined || converted.type === "object"
						? converted.properties === undefined
							? { properties: {} }
							: {}
						: {}),
				}
			: { properties: {}, type: "object" };
		return { description: tool.description, name: tool.name, parameters };
	});
}

function sanitizeToolValue(value: unknown, depth = 0): unknown {
	if (value === null || value === undefined) return null;
	if (typeof value === "string") {
		if (/^data:[^;]+;base64,/iu.test(value) || value.length > MAX_TOOL_RESULT_STRING_CHARS) {
			return `${value.slice(0, MAX_TOOL_RESULT_STRING_CHARS)}[truncated]`;
		}
		return value;
	}
	if (typeof value === "number" || typeof value === "boolean") return value;
	if (depth >= 4) return "[nested]";
	if (Array.isArray(value)) {
		return value.slice(0, 50).map((item) => sanitizeToolValue(item, depth + 1));
	}
	if (isRecord(value)) {
		if (value.type === "image" && isRecord(value.source) && value.source.type === "data") {
			return { text: "[inline image streamed via video feed]", type: "text" };
		}
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value).slice(0, 50)) {
			out[key] = sanitizeToolValue(entry, depth + 1);
		}
		return out;
	}
	return String(value).slice(0, MAX_TOOL_RESULT_STRING_CHARS);
}

export function normalizeLiveToolResult(value: unknown): RealtimeWsDict {
	const sanitized = sanitizeToolValue(value);
	if (isRecord(sanitized)) return sanitized;
	return { ok: true, output: sanitized };
}

export function extractInlineImage(
	parts: readonly ContentPart[],
): { readonly data: string; readonly mimeType: string } | undefined {
	for (const part of parts) {
		if (
			part.type === "image" &&
			"source" in part &&
			isRecord(part.source) &&
			part.source.type === "data" &&
			typeof part.source.value === "string" &&
			part.source.value.length > 0
		) {
			const mimeType =
				typeof part.source.mimeType === "string" && part.source.mimeType.length > 0
					? part.source.mimeType
					: "image/jpeg";
			return { data: part.source.value, mimeType };
		}
	}
	return undefined;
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

export function isTurnCompleteEvent(event: RealtimeWsDict): boolean {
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
	const payload = isRecord(event.usage)
		? event.usage
		: isRecord(event.interaction) && isRecord(event.interaction.usage)
			? event.interaction.usage
			: isRecord(event.usage_update)
				? event.usage_update
				: undefined;
	if (payload === undefined) return;
	const input = payload.total_input_tokens;
	if (typeof input === "number" && Number.isFinite(input) && input >= 0) {
		totals.inputTokens = Math.max(totals.inputTokens, Math.trunc(input));
	}
	const output = payload.total_output_tokens;
	if (typeof output === "number" && Number.isFinite(output) && output >= 0) {
		totals.outputTokens = Math.max(totals.outputTokens, Math.trunc(output));
	}
}

export async function createInteractionWithQuotaFallback(input: {
	readonly broker: RealtimeSessionModelBroker;
	readonly enableVideo: boolean;
	readonly prompt: string;
	readonly resolved: ResolvedModelRole;
	readonly signal: AbortSignal;
	readonly tools: readonly PluginLiveInteractionTool[];
}) {
	const buildReq = (modelId: string, providerId: string) => ({
		actionReliabilityMode: "duplex_collab" as const,
		enableVideo: input.enableVideo,
		inputSteps: [
			{ content: [{ text: input.prompt, type: "text" as const }], type: "user_input" as const },
		],
		modelId,
		providerId,
		signal: input.signal,
		systemInstruction: LIVE_DEVICE_GOAL_SYSTEM_INSTRUCTION,
		...(input.tools.length === 0 ? {} : { tools: input.tools }),
		transport: "server_ws" as const,
	});
	try {
		return await input.broker.createLiveInteraction(
			buildReq(input.resolved.target.modelId, input.resolved.target.providerId),
		);
	} catch (error) {
		if (input.signal.aborted) throw error;
		const fallbackModelId = quotaFallbackModelId(error, input.resolved.target.modelId);
		if (fallbackModelId === undefined) throw error;
		const models = await input.broker
			.listModels({
				capability: MODEL_CAPABILITIES.liveInteractive,
				providerId: input.resolved.target.providerId,
			})
			.catch(() => []);
		const fallbackModel = models.find((model) => model.id === fallbackModelId);
		if (fallbackModel === undefined) throw error;
		return await input.broker.createLiveInteraction(
			buildReq(fallbackModel.id, fallbackModel.providerId),
		);
	}
}

export async function executeLiveGoalToolCall(input: {
	readonly call: RealtimeWsFunctionCall;
	readonly onExecuted: () => void;
	readonly onRejected: (code: string, summary: string) => void;
	readonly signal: AbortSignal;
	readonly targetId: string | null;
	readonly targetLease?: GoalTargetLeasePort | undefined;
	readonly toolMap: ReadonlyMap<string, AnyTool>;
}): Promise<RealtimeWsFunctionResult> {
	if (input.signal.aborted) {
		return {
			isError: true,
			result: { aborted: true, code: "TURN_ABORTED", reason: "Goal step was aborted" },
		};
	}
	const tool = input.toolMap.get(input.call.name);
	if (tool === undefined || typeof tool.execute !== "function") {
		input.onRejected("TOOL_NOT_ALLOWED", `${input.call.name} rejected (not in goal toolset)`);
		return {
			isError: true,
			result: {
				aborted: true,
				code: "TOOL_NOT_ALLOWED",
				reason: `Tool "${input.call.name}" is not available on this goal`,
			},
		};
	}
	if (
		MUTATING_DEVICE_TOOLS.has(input.call.name) &&
		input.targetId !== null &&
		input.targetLease?.isLockedByRealtime(input.targetId) === true
	) {
		input.onRejected(
			"TARGET_LOCKED_BY_REALTIME",
			`${input.call.name} deferred (realtime target lease active)`,
		);
		return {
			isError: true,
			result: {
				aborted: true,
				code: "TARGET_LOCKED_BY_REALTIME",
				reason: "Target is currently locked by an active Realtime Co-Pilot action",
			},
		};
	}
	input.onExecuted();
	try {
		const raw = await tool.execute(input.call.arguments);
		return { isError: false, result: normalizeLiveToolResult(raw) };
	} catch (error) {
		return {
			isError: true,
			result: {
				aborted: true,
				code: "TOOL_EXECUTION_FAILED",
				reason: errorMessageOf(error).slice(0, 512),
			},
		};
	}
}
