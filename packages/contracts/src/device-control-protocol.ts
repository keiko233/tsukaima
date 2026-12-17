import { z } from "zod";
import {
	deviceActRequestSchema,
	deviceAutopilotStateSchema,
	deviceExecRequestSchema,
	deviceObserveOptionsSchema,
	deviceTargetDescriptorSchema,
	normalizedBoundsSchema,
} from "./device-control.ts";
import {
	deviceStreamCodecSchema,
	deviceStreamKeyframeCommandSchema,
	deviceStreamStartCommandSchema,
	deviceStreamStopCommandSchema,
} from "./device-control-binary.ts";
import {
	ActionChunkSchema,
	HexNonce64Schema,
	SafeMonotonicCounterSchema,
} from "./fast-path-contracts.ts";

export const deviceWatcherConditionSchema = z.discriminatedUnion("kind", [
	z.object({
		caseSensitive: z.boolean().optional(),
		kind: z.literal("text_match"),
		pattern: z.string().trim().min(1).max(256),
	}),
	z.object({
		checked: z.boolean().optional(),
		enabled: z.boolean().optional(),
		focused: z.boolean().optional(),
		kind: z.literal("ui_selector"),
		labelContains: z.string().trim().min(1).max(256).optional(),
		resourceId: z.string().trim().min(1).max(256).optional(),
		role: z.string().trim().min(1).max(128).optional(),
	}),
	z.object({
		kind: z.literal("frame_delta"),
		roi: normalizedBoundsSchema.optional(),
		threshold: z.number().min(0.001).max(1).default(0.08),
	}),
	z.object({
		comparator: z.enum(["lt", "gt"]).default("lt"),
		kind: z.literal("roi_luma"),
		roi: normalizedBoundsSchema,
		threshold: z.number().min(0).max(255),
	}),
]);
export type DeviceWatcherCondition = z.infer<typeof deviceWatcherConditionSchema>;

export const deviceWatcherSpecSchema = z.object({
	condition: deviceWatcherConditionSchema,
	conversationId: z.string().trim().min(1).max(128).optional(),
	createdAtMs: z.number().int().nonnegative(),
	goalId: z.string().trim().min(1).max(128).optional(),
	intervalMs: z.number().int().min(200).max(60_000).default(1_000),
	label: z.string().trim().min(1).max(256).optional(),
	once: z.boolean().default(true),
	targetId: z.string().trim().min(1).max(128),
	watcherId: z.string().trim().min(1).max(128),
});
export type DeviceWatcherSpec = z.infer<typeof deviceWatcherSpecSchema>;

export const deviceActionPolicyRequestSchema = z.object({
	action: z.enum(["start", "stop", "status", "emergency_stop"]),
	backendUrl: z.string().url().max(512).optional(),
	executionId: z.string().trim().min(1).max(128).optional(),
	fps: z.number().min(0.5).max(30).default(10),
	goal: z.string().trim().min(1).max(1_024).optional(),
	goalId: z.string().trim().min(1).max(128).optional(),
	maxDurationMs: z.number().int().min(500).max(600_000).default(30_000),
	model: z.string().trim().min(1).max(256).optional(),
	requestTimeoutMs: z.number().int().min(500).max(60_000).optional(),
	targetId: z.string().trim().min(1).max(128).optional(),
	yieldOnHumanInput: z.boolean().default(true),
});
export type DeviceActionPolicyRequest = z.infer<typeof deviceActionPolicyRequestSchema>;
export const deviceAutopilotRequestSchema = deviceActionPolicyRequestSchema;
export type DeviceAutopilotRequest = DeviceActionPolicyRequest;

export const deviceNodeEventPayloadSchema = z.discriminatedUnion("event", [
	z.object({
		detail: z.string().max(1_024),
		event: z.literal("watcher.triggered"),
		eventSeq: z.number().int().nonnegative().optional(),
		goalId: z.string().trim().min(1).max(128).optional(),
		occurredAtMs: z.number().int().nonnegative(),
		targetId: z.string().trim().min(1).max(128),
		watcherId: z.string().trim().min(1).max(128),
	}),
	z.object({
		agentBootNonce: HexNonce64Schema.optional(),
		cooldownMs: z.number().int().nonnegative(),
		devicePreemptSeq: SafeMonotonicCounterSchema.optional(),
		event: z.literal("human.intervened"),
		occurredAtMs: z.number().int().nonnegative(),
		reason: z.string().max(256),
		targetId: z.string().trim().min(1).max(128),
	}),
	z.object({
		autopilot: deviceAutopilotStateSchema,
		event: z.literal("autopilot.status"),
		occurredAtMs: z.number().int().nonnegative(),
		reason: z.string().max(256).optional(),
		targetId: z.string().trim().min(1).max(128),
	}),
	z.object({
		event: z.literal("action_policy.status"),
		occurredAtMs: z.number().int().nonnegative(),
		policy: deviceAutopilotStateSchema,
		reason: z.string().max(256).optional(),
		targetId: z.string().trim().min(1).max(128),
	}),
	z.object({
		event: z.literal("targets.updated"),
		occurredAtMs: z.number().int().nonnegative(),
		targets: z.array(deviceTargetDescriptorSchema).max(64),
		topologyVersion: SafeMonotonicCounterSchema.optional(),
	}),
]);
export type DeviceNodeEventPayload = z.infer<typeof deviceNodeEventPayloadSchema>;

export const deviceNodeEnvelopeSchema = z.discriminatedUnion("type", [
	z.object({
		agentBootNonce: HexNonce64Schema.optional(),
		binaryFrames: z.boolean().optional(),
		extensions: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
		hostname: z.string().trim().min(1).max(256).optional(),
		nodeId: z.string().trim().min(1).max(128),
		nodeName: z.string().trim().min(1).max(256),
		protocolVersion: z.number().int().min(1).max(2).optional(),
		targets: z.array(deviceTargetDescriptorSchema).max(64),
		type: z.literal("node.hello"),
		version: z.string().trim().min(1).max(64),
		videoCodecs: z.array(deviceStreamCodecSchema).max(8).optional(),
	}),
	z.object({
		nodeId: z.string().trim().min(1).max(128),
		sentAtMs: z.number().int().nonnegative(),
		targets: z.array(deviceTargetDescriptorSchema).max(64).optional(),
		type: z.literal("node.heartbeat"),
	}),
	z.object({
		error: z.string().max(2_048).optional(),
		ok: z.boolean(),
		payload: z.unknown().optional(),
		requestId: z.string().trim().min(1).max(128),
		type: z.literal("node.result"),
	}),
	z.object({
		nodeId: z.string().trim().min(1).max(128),
		payload: deviceNodeEventPayloadSchema,
		type: z.literal("node.event"),
	}),
]);
export type DeviceNodeEnvelope = z.infer<typeof deviceNodeEnvelopeSchema>;

export const deviceHostCommandPayloadSchema = z.discriminatedUnion("command", [
	z.object({ command: z.literal("observe"), options: deviceObserveOptionsSchema }),
	z.object({ command: z.literal("act"), request: deviceActRequestSchema }),
	z.object({
		chunk: ActionChunkSchema,
		command: z.literal("act.chunk"),
		targetId: z.string().trim().min(1).max(128),
	}),
	z.object({ command: z.literal("exec"), request: deviceExecRequestSchema }),
	z.object({ command: z.literal("watch.upsert"), watcher: deviceWatcherSpecSchema }),
	z.object({
		command: z.literal("watch.remove"),
		watcherId: z.string().trim().min(1).max(128),
	}),
	z.object({ command: z.literal("action_policy"), request: deviceActionPolicyRequestSchema }),
	z.object({ command: z.literal("autopilot"), request: deviceAutopilotRequestSchema }),
	z.object({
		clearWatchers: z.boolean().optional(),
		command: z.literal("emergency_stop"),
		targetId: z.string().trim().min(1).max(128).optional(),
	}),
	deviceStreamStartCommandSchema,
	deviceStreamStopCommandSchema,
	deviceStreamKeyframeCommandSchema,
]);
export type DeviceHostCommandPayload = z.infer<typeof deviceHostCommandPayloadSchema>;

export const deviceHostEnvelopeSchema = z.discriminatedUnion("type", [
	z.object({
		acceptedAtMs: z.number().int().nonnegative(),
		agentBootNonce: HexNonce64Schema.optional(),
		binaryFrames: z.boolean().optional(),
		blockedAppPatterns: z.array(z.string().trim().min(1).max(128)).max(64).optional(),
		extensions: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
		heartbeatIntervalMs: z.number().int().min(1_000).max(60_000),
		nodeId: z.string().trim().min(1).max(128),
		protocolVersion: z.number().int().min(1).max(2).optional(),
		type: z.literal("host.welcome"),
	}),
	z.object({
		payload: deviceHostCommandPayloadSchema,
		requestId: z.string().trim().min(1).max(128),
		type: z.literal("host.command"),
	}),
	z.object({
		sentAtMs: z.number().int().nonnegative(),
		type: z.literal("host.ping"),
	}),
]);
export type DeviceHostEnvelope = z.infer<typeof deviceHostEnvelopeSchema>;
