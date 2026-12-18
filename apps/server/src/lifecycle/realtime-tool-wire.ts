import type { AnyTool } from "@tanstack/ai";
import {
	realtimeActArgsSchema,
	realtimeGoalControlArgsSchema,
	realtimeInspectArgsSchema,
	type DeviceTargetFenceState,
	type RealtimePendingApproval,
	type RealtimeToolInvokeInput,
} from "@tsukaima/contracts";
import type { TsukaimaToolRegistration } from "@tsukaima/core";
import type { PluginLiveInteractionTool } from "@tsukaima/sdk";
import { z } from "zod";
import { computeActiveAppFocusWindowHash } from "../services/goals/fast-path-port-wiring.ts";
import type { PendingRealtimeApproval } from "../services/realtime/realtime-approval-store.ts";
import {
	type RealtimeFramePrivacyBlockEvent,
	type RealtimeRedactedFrame,
} from "../services/realtime/realtime-frame-poller.ts";
import type {
	RealtimeControlServerEvent,
	RealtimePortFunctionResult,
} from "../services/realtime/realtime-runtime-port.ts";
import type { RealtimeToolFunctionResult } from "../services/realtime/realtime-tool-result.ts";
import type {
	RealtimeWsBridgeScheduler,
	RealtimeWsFunctionCall,
} from "../services/realtime/realtime-ws-bridge.ts";
import type { RealtimeLiveFence } from "../services/realtime/stale-call-gate.ts";
import { assembleRealtimeSurfaceTools } from "./surface-tool-assembler.ts";

export const REALTIME_FENCE_EVENT_TYPE = "realtime.frame";

export const REALTIME_APPROVAL_NOT_FOUND: RealtimeToolFunctionResult = Object.freeze({
	call_id: "realtime_approval",
	event_type: "function_result",
	is_error: true,
	name: "realtime_approval",
	result: { aborted: true, code: "APPROVAL_NOT_FOUND", reason: "approval_not_found" },
});

export type RealtimeCoordinatorScheduler = RealtimeWsBridgeScheduler;

export const DEFAULT_REALTIME_COORDINATOR_SCHEDULER: RealtimeCoordinatorScheduler = {
	clearInterval(handle) {
		clearInterval(handle as ReturnType<typeof setInterval>);
	},
	clearTimeout(handle) {
		clearTimeout(handle as ReturnType<typeof setTimeout>);
	},
	setInterval(callback, intervalMs) {
		const handle = setInterval(callback, intervalMs);
		handle.unref?.();
		return handle;
	},
	setTimeout(callback, delayMs) {
		const handle = setTimeout(callback, delayMs);
		handle.unref?.();
		return handle;
	},
};

interface RealtimeToolDefinition {
	readonly description: string;
	readonly name: string;
	readonly schema: z.ZodType;
}

const REALTIME_TOOL_DEFINITIONS: readonly RealtimeToolDefinition[] = [
	{
		description:
			"Inspect the latest edge-redacted frame of the selected device target and return grounded candidate elements plus a frame sequence for follow-up actions.",
		name: "realtime_device_inspect",
		schema: realtimeInspectArgsSchema,
	},
	{
		description:
			"Act on the selected device target using a fresh reference frame, grounded candidates, and fenced action steps.",
		name: "realtime_device_act",
		schema: realtimeActArgsSchema,
	},
	{
		description:
			"Inspect or control Goals bound to the selected device target. Start, resume, emergency stop, and steer require operator approval.",
		name: "realtime_goal_control",
		schema: realtimeGoalControlArgsSchema,
	},
];

export function createRealtimeToolRegistrations(): TsukaimaToolRegistration[] {
	return REALTIME_TOOL_DEFINITIONS.map((definition) => ({
		name: definition.name,
		surface: "realtime",
		tool: {
			description: definition.description,
			name: definition.name,
		} as unknown as AnyTool,
	}));
}

export function buildRealtimeInteractionTools(): readonly PluginLiveInteractionTool[] {
	const definitions = new Map(
		REALTIME_TOOL_DEFINITIONS.map((definition) => [definition.name, definition]),
	);
	return assembleRealtimeSurfaceTools(createRealtimeToolRegistrations()).map((registration) => {
		const definition = definitions.get(registration.name);
		if (definition === undefined) {
			throw new Error(`Realtime tool definition missing: ${registration.name}`);
		}
		return {
			description: definition.description,
			name: registration.name,
			parameters: z.toJSONSchema(definition.schema) as Readonly<Record<string, unknown>>,
		};
	});
}

export function parseWsToolCall(
	call: RealtimeWsFunctionCall,
): RealtimeToolInvokeInput["call"] | undefined {
	try {
		if (call.name === "realtime_device_inspect") {
			return {
				arguments: realtimeInspectArgsSchema.parse(call.arguments),
				toolName: "realtime_device_inspect",
			};
		}
		if (call.name === "realtime_device_act") {
			return {
				arguments: realtimeActArgsSchema.parse(call.arguments),
				toolName: "realtime_device_act",
			};
		}
		if (call.name === "realtime_goal_control") {
			return {
				arguments: realtimeGoalControlArgsSchema.parse(call.arguments),
				toolName: "realtime_goal_control",
			};
		}
	} catch {
		return undefined;
	}
	return undefined;
}

export function recordOf(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: { value: value ?? null };
}

export function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function toPendingApproval(approval: PendingRealtimeApproval): RealtimePendingApproval {
	return {
		approvalId: approval.approvalId,
		call: approval.call,
		expiresAt: new Date(approval.expiresAtMs).toISOString(),
	};
}

export function toPortFunctionResult(
	result: RealtimeToolFunctionResult,
): RealtimePortFunctionResult {
	return {
		callId: result.call_id,
		isError: result.is_error,
		name: result.name,
		result: recordOf(result.result),
	};
}

export function toLiveFence(state: DeviceTargetFenceState): RealtimeLiveFence | undefined {
	if (!state.supported) return undefined;
	const activeApp = state.activeApp;
	const activeAppId = activeApp?.appId ?? activeApp?.packageName ?? activeApp?.title ?? "unknown";
	const tokens = [activeApp?.appId, activeApp?.packageName, activeApp?.title]
		.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
		.join(" ")
		.toLowerCase();
	return {
		activeAppId,
		...(activeApp?.title === undefined ? {} : { activeAppTitle: activeApp.title }),
		dualFence: {
			agentBootNonce: state.agentBootNonce,
			devicePreemptSeq: state.devicePreemptSeq,
			runnerRunEpoch: state.allocatedRunnerRunEpoch ?? 0,
			topologyVersion: state.topologyVersion,
		},
		focusWindowHash: computeActiveAppFocusWindowHash(activeApp),
		hasSelfUiRedaction: tokens.includes("tsukaima webui") || tokens.includes("tsukaima-webui"),
		isSensitiveWindow: false,
	};
}

export function targetIdFromRpcInput(input: unknown): string | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	const targetId = (input as { readonly targetId?: unknown }).targetId;
	return typeof targetId === "string" && targetId.trim().length > 0 ? targetId : undefined;
}

export function buildRealtimeFrameEvent(
	realtimeSessionId: string,
	frame: RealtimeRedactedFrame,
): RealtimeControlServerEvent {
	return {
		activeAppId: frame.activeAppId,
		capturedAtMs: frame.capturedAtMs,
		dualFence: frame.dualFence,
		focusWindowHash: frame.focusWindowHash,
		frameSeq: frame.frameSeq,
		imageBase64: Buffer.from(frame.imageBytes).toString("base64"),
		imageMime: frame.imageMime,
		outputFrame: frame.outputFrame,
		realtimeSessionId,
		targetId: frame.targetId,
		type: REALTIME_FENCE_EVENT_TYPE,
	};
}

export function buildRealtimePrivacyBlockEvent(
	realtimeSessionId: string,
	event: RealtimeFramePrivacyBlockEvent,
): RealtimeControlServerEvent {
	return {
		activeAppId: event.activeAppId,
		capturedAtMs: event.capturedAtMs,
		frameSeq: event.frameSeq,
		reason: event.reason,
		realtimeSessionId,
		targetId: event.targetId,
		type: "realtime.frame.privacy_blocked",
	};
}

export function buildRealtimeToolResultEvent(
	realtimeSessionId: string,
	result: RealtimeToolFunctionResult,
): RealtimeControlServerEvent {
	return {
		callId: result.call_id,
		isError: result.is_error,
		name: result.name,
		realtimeSessionId,
		result: recordOf(result.result),
		type: "realtime.tool_result",
	};
}

export function buildRealtimeApprovalEvent(
	realtimeSessionId: string,
	pendingApproval: RealtimePendingApproval | null,
): RealtimeControlServerEvent {
	return { pendingApproval, realtimeSessionId, type: "realtime.approval" };
}

export function buildRealtimeAudioOutputEvent(
	realtimeSessionId: string,
	data: string,
): RealtimeControlServerEvent {
	return {
		data,
		format: "s16le",
		realtimeSessionId,
		sampleRateHz: 24_000,
		type: "realtime.audio.output",
	};
}

export function buildRealtimeAudioInterruptedEvent(
	realtimeSessionId: string,
	flushedBytes: number,
): RealtimeControlServerEvent {
	return { flushedBytes, realtimeSessionId, type: "realtime.audio.interrupted" };
}

export function buildRealtimeSessionClosedEvent(
	realtimeSessionId: string,
	reason: string,
): RealtimeControlServerEvent {
	return { reason, realtimeSessionId, type: "realtime.session.closed" };
}
