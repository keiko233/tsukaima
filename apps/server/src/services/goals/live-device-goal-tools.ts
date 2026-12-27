import { convertSchemaToJsonSchema, type AnyTool, type ContentPart } from "@tanstack/ai";
import type { PluginLiveInteractionTool } from "@tsukaima/sdk";
import type {
	RealtimeWsDict,
	RealtimeWsFunctionCall,
	RealtimeWsFunctionResult,
} from "../realtime/realtime-ws-bridge.ts";
import type { GoalTargetLeasePort } from "./goal-runner.ts";
import { errorMessageOf, isRecord, MUTATING_DEVICE_TOOLS } from "./live-device-goal-protocol.ts";

const MAX_TOOL_RESULT_STRING_CHARS = 8_000;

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
