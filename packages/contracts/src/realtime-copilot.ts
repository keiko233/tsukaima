import { z } from "zod";
import {
	deviceActionStepSchema,
	deviceCapabilitySchema,
	devicePlatformSchema,
	deviceResolutionSchema,
	normalizedBoundsSchema,
} from "./device-control.ts";
import { goalControlModeSchema } from "./goals.ts";

export const LIVE_INTERACTION_MODELS = ["gemini-live-duplex-1", "gemini-live-1"] as const;

export const liveTransportKindSchema = z.enum(["webrtc", "server_ws"]);
export type LiveTransportKind = z.infer<typeof liveTransportKindSchema>;

export const actionReliabilityModeSchema = z.enum(["auto", "duplex_collab", "deterministic_agent"]);
export type ActionReliabilityMode = z.infer<typeof actionReliabilityModeSchema>;

export const duplexKnobLevelSchema = z.enum(["omit", "low", "high"]);
export type DuplexKnobLevel = z.infer<typeof duplexKnobLevelSchema>;

export const duplexBehaviorPresetSchema = z.enum([
	"balanced",
	"warm_listener",
	"live_coach",
	"quiet_listener",
	"custom",
]);
export type DuplexBehaviorPreset = z.infer<typeof duplexBehaviorPresetSchema>;

export const liveThinkingLevelSchema = z.enum(["minimal", "low", "medium", "high"]);
export type LiveThinkingLevel = z.infer<typeof liveThinkingLevelSchema>;

export const realtimeVideoOverlayModeSchema = z.enum(["clean", "som_grid", "som_grid_and_hud"]);
export type RealtimeVideoOverlayMode = z.infer<typeof realtimeVideoOverlayModeSchema>;

export const realtimeSessionCreateInputSchema = z
	.object({
		actionReliabilityMode: actionReliabilityModeSchema.default("auto"),
		backchannelLevel: duplexKnobLevelSchema.default("omit"),
		conversationId: z.string().trim().min(1).max(128),
		enableVideo: z.boolean().default(false),
		greetFirst: z.boolean().default(false),
		interruptionLevel: duplexKnobLevelSchema.default("omit"),
		languageCode: z.string().trim().min(2).max(16).optional(),
		maxDurationSeconds: z.number().int().min(60).max(3_600).default(900),
		modelId: z.string().trim().min(1).max(128).optional(),
		overlayMode: realtimeVideoOverlayModeSchema.default("som_grid_and_hud"),
		preset: duplexBehaviorPresetSchema.default("live_coach"),
		providerId: z.string().trim().min(1).max(128).optional(),
		supersedeExisting: z.boolean().default(true),
		targetId: z.string().trim().min(1).max(128).optional(),
		thinkingLevel: liveThinkingLevelSchema.optional(),
		transport: liveTransportKindSchema.default("webrtc"),
		voiceName: z.string().trim().min(1).max(64).optional(),
	})
	.strict();
export type RealtimeSessionCreateParams = z.input<typeof realtimeSessionCreateInputSchema>;
export type RealtimeSessionCreateInput = z.output<typeof realtimeSessionCreateInputSchema>;

export const realtimeSessionTicketSchema = z.object({
	authToken: z.string().min(1).optional(),
	authTokenExpiresAt: z.string(),
	capabilities: z.object({
		emitsOutputInterrupted: z.boolean(),
		supportsDiscreteTextInput: z.boolean(),
		supportsFullDuplex: z.boolean(),
	}),
	controlWsPath: z.literal("/ws/realtime/session"),
	hardDeadlineAt: z.string(),
	interactionId: z.string().min(1),
	modelId: z.string().min(1),
	personaName: z.string().optional(),
	providerId: z.string().min(1),
	realtimeSessionId: z.string().regex(/^rtc_[0-9a-f]{24}$/u),
	targetId: z.string().nullable(),
	teardownToken: z.string().regex(/^[0-9a-f]{64}$/u),
	transport: liveTransportKindSchema,
	webrtcEndpointUrl: z.string().url().optional(),
});
export type RealtimeSessionTicket = z.infer<typeof realtimeSessionTicketSchema>;

export const clientCallFenceHintSchema = z
	.object({
		callId: z.string().trim().min(1).max(128),
		clientBargeInDetected: z.boolean().default(false),
		clientSpeechEpochAtCall: z.number().int().nonnegative(),
		clientSpeechEpochNow: z.number().int().nonnegative(),
		referenceFrameSeq: z.number().int().nonnegative().optional(),
	})
	.strict();
export type ClientCallFenceHint = z.output<typeof clientCallFenceHintSchema>;

export const realtimeInspectArgsSchema = z
	.object({
		resetZoom: z.boolean().optional(),
		roi: normalizedBoundsSchema.optional(),
	})
	.strict();

export const realtimeActArgsSchema = z
	.object({
		candidateIds: z.array(z.string().trim().min(1).max(32)).max(4).optional(),
		intentSummary: z.string().trim().min(1).max(120),
		referenceFrameSeq: z.number().int().nonnegative(),
		steps: z.array(deviceActionStepSchema).min(1).max(4),
	})
	.strict();

export const realtimeGoalControlArgsSchema = z
	.object({
		action: z.enum(["start", "steer", "pause", "resume", "stop", "status"]),
		emergency: z.boolean().optional(),
		goalId: z.string().trim().min(1).max(128).optional(),
		message: z.string().trim().min(1).max(2_000).optional(),
		mode: goalControlModeSchema.optional(),
		objective: z.string().trim().min(1).max(2_000).optional(),
	})
	.strict();

export const realtimeToolCallSchema = z.discriminatedUnion("toolName", [
	z.object({
		arguments: realtimeInspectArgsSchema,
		toolName: z.literal("realtime_device_inspect"),
	}),
	z.object({ arguments: realtimeActArgsSchema, toolName: z.literal("realtime_device_act") }),
	z.object({
		arguments: realtimeGoalControlArgsSchema,
		toolName: z.literal("realtime_goal_control"),
	}),
]);

export const realtimeToolInvokeInputSchema = z
	.object({
		call: realtimeToolCallSchema,
		fence: clientCallFenceHintSchema,
		realtimeSessionId: z.string().regex(/^rtc_[0-9a-f]{24}$/u),
	})
	.strict();
export type RealtimeToolInvokeInput = z.output<typeof realtimeToolInvokeInputSchema>;

export const realtimeUsageSnapshotSchema = z.object({
	billingMode: z.enum(["duration_plus_thinking", "token"]),
	cachedInputTokens: z.number().int().nonnegative().default(0),
	estimatedSessionSeconds: z.number().nonnegative().default(0),
	inputTokens: z.number().int().nonnegative().default(0),
	outputTokens: z.number().int().nonnegative().default(0),
	thoughtTokens: z.number().int().nonnegative().default(0),
	toolUseTokens: z.number().int().nonnegative().default(0),
	totalAudioSeconds: z.number().nonnegative().default(0),
	totalAudioVideoSeconds: z.number().nonnegative().default(0),
	totalTokens: z.number().int().nonnegative().default(0),
	webrtcZeroTurnMinApplied: z.boolean().default(false),
});
export type RealtimeUsageSnapshot = z.output<typeof realtimeUsageSnapshotSchema>;

export const realtimeDeviceTargetItemSchema = z.object({
	autopilot: z.object({ active: z.boolean() }).optional(),
	capabilities: z.array(deviceCapabilitySchema).min(1).max(16),
	humanYieldUntilMs: z.number().int().nonnegative().optional(),
	label: z.string().trim().min(1).max(256),
	platform: devicePlatformSchema,
	resolution: deviceResolutionSchema,
	targetId: z.string().trim().min(1).max(128),
});
export type RealtimeDeviceTargetItem = z.infer<typeof realtimeDeviceTargetItemSchema>;

export const realtimeDeviceNodeSummarySchema = z.object({
	builtin: z.boolean().optional(),
	nodeId: z.string().trim().min(1).max(128),
	nodeName: z.string().trim().min(1).max(256),
	targets: z.array(realtimeDeviceTargetItemSchema).readonly(),
	tskbExtFenceV1: z.boolean().optional(),
});
export type RealtimeDeviceNodeSummary = z.infer<typeof realtimeDeviceNodeSummarySchema>;

export const deviceControlTargetSnapshotSchema = z.object({
	enabled: z.boolean(),
	listening: z.boolean(),
	nodes: z.array(realtimeDeviceNodeSummarySchema).readonly(),
});
export type DeviceControlTargetSnapshot = z.infer<typeof deviceControlTargetSnapshotSchema>;

export function isRealtimeEligibleDeviceTarget(
	node: Pick<RealtimeDeviceNodeSummary, "builtin" | "tskbExtFenceV1">,
	target: Pick<RealtimeDeviceTargetItem, "capabilities">,
): boolean {
	return (
		target.capabilities.includes("frame.capture") &&
		(node.builtin === true || node.tskbExtFenceV1 === true)
	);
}
