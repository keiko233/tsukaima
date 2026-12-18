import { describe, expect, test } from "bun:test";
import {
	LIVE_INTERACTION_MODELS,
	clientCallFenceHintSchema,
	realtimeActArgsSchema,
	realtimeGoalControlArgsSchema,
	realtimeInspectArgsSchema,
	realtimeSessionCreateInputSchema,
	realtimeSessionTicketSchema,
	realtimeToolCallSchema,
	deviceControlTargetSnapshotSchema,
	isRealtimeEligibleDeviceTarget,
	realtimeToolInvokeInputSchema,
	realtimeUsageSnapshotSchema,
} from "./index.ts";

const SESSION_ID = `rtc_${"a".repeat(24)}`;
const TEARDOWN_TOKEN = "b".repeat(64);
const CONTROL_WS_PATH = "/ws/realtime/session";

describe("realtime co-pilot contracts", () => {
	test("lists the supported live interaction models", () => {
		expect(LIVE_INTERACTION_MODELS).toEqual(["gemini-live-duplex-1", "gemini-live-1"]);
	});

	test("applies session create defaults and rejects unknown fields", () => {
		expect(realtimeSessionCreateInputSchema.parse({ conversationId: "conv-synthetic" })).toEqual({
			actionReliabilityMode: "auto",
			backchannelLevel: "omit",
			conversationId: "conv-synthetic",
			enableVideo: false,
			greetFirst: false,
			interruptionLevel: "omit",
			maxDurationSeconds: 900,
			overlayMode: "som_grid_and_hud",
			preset: "live_coach",
			supersedeExisting: true,
			transport: "webrtc",
		});
		expect(
			realtimeSessionCreateInputSchema.safeParse({
				conversationId: "conv-synthetic",
				unexpected: true,
			}).success,
		).toBe(false);
		expect(
			realtimeSessionCreateInputSchema.safeParse({
				conversationId: "conv-synthetic",
				maxDurationSeconds: 59,
			}).success,
		).toBe(false);
		expect(
			realtimeSessionCreateInputSchema.safeParse({
				conversationId: "conv-synthetic",
				overlayMode: "grid_only",
			}).success,
		).toBe(false);
	});

	test("validates session tickets with exact ids, tokens and control path", () => {
		const ticket = {
			authToken: "ephemeral-token",
			authTokenExpiresAt: "2026-12-18T00:15:00.000Z",
			capabilities: {
				emitsOutputInterrupted: true,
				supportsDiscreteTextInput: true,
				supportsFullDuplex: false,
			},
			controlWsPath: CONTROL_WS_PATH,
			hardDeadlineAt: "2026-12-18T00:30:00.000Z",
			interactionId: "interaction-synthetic",
			modelId: "gemini-live-1",
			personaName: "Co-Pilot",
			providerId: "provider-synthetic",
			realtimeSessionId: SESSION_ID,
			targetId: "device-synthetic",
			teardownToken: TEARDOWN_TOKEN,
			transport: "webrtc",
			webrtcEndpointUrl: "https://example.test/v1beta/interactions/x:webrtc",
		} as const;
		expect(realtimeSessionTicketSchema.parse(ticket)).toEqual(ticket);
		expect(
			realtimeSessionTicketSchema.safeParse({
				...ticket,
				controlWsPath: "/ws/realtime-wrong",
			}).success,
		).toBe(false);
		expect(
			realtimeSessionTicketSchema.safeParse({
				...ticket,
				realtimeSessionId: "rtc_short",
			}).success,
		).toBe(false);
		expect(
			realtimeSessionTicketSchema.safeParse({
				...ticket,
				realtimeSessionId: `rtc_${"A".repeat(24)}`,
			}).success,
		).toBe(false);
		expect(
			realtimeSessionTicketSchema.safeParse({
				...ticket,
				teardownToken: "c".repeat(63),
			}).success,
		).toBe(false);
		expect(
			realtimeSessionTicketSchema.safeParse({
				...ticket,
				teardownToken: `${"c".repeat(63)}z`,
			}).success,
		).toBe(false);
	});

	test("applies call fence defaults and rejects unknown fields", () => {
		expect(
			clientCallFenceHintSchema.parse({
				callId: "call-synthetic",
				clientSpeechEpochAtCall: 2,
				clientSpeechEpochNow: 2,
			}),
		).toEqual({
			callId: "call-synthetic",
			clientBargeInDetected: false,
			clientSpeechEpochAtCall: 2,
			clientSpeechEpochNow: 2,
		});
		expect(
			clientCallFenceHintSchema.safeParse({
				callId: "call-synthetic",
				clientSpeechEpochAtCall: 2,
				clientSpeechEpochNow: 2,
				unexpected: true,
			}).success,
		).toBe(false);
	});

	test("strictly validates tool argument schemas", () => {
		expect(realtimeInspectArgsSchema.parse({ resetZoom: true })).toEqual({ resetZoom: true });
		expect(
			realtimeInspectArgsSchema.parse({
				roi: { height: 100, width: 200, x: 10, y: 20 },
			}),
		).toEqual({ roi: { height: 100, width: 200, x: 10, y: 20 } });
		expect(realtimeInspectArgsSchema.safeParse({ resetZoom: true, unexpected: true }).success).toBe(
			false,
		);
		expect(
			realtimeInspectArgsSchema.safeParse({
				roi: { height: 100, width: 200, x: 10, y: 1_001 },
			}).success,
		).toBe(false);

		const act = {
			candidateIds: ["c1"],
			intentSummary: "Tap the synthetic button",
			referenceFrameSeq: 2,
			steps: [{ action: "click" as const, kind: "pointer" as const, x: 500, y: 500 }],
		};
		expect(realtimeActArgsSchema.parse(act)).toEqual(act);
		expect(realtimeActArgsSchema.safeParse({ ...act, unexpected: true }).success).toBe(false);
		expect(realtimeActArgsSchema.safeParse({ ...act, steps: [] }).success).toBe(false);

		const goal = {
			action: "steer",
			goalId: "goal-synthetic",
			message: "Keep going",
			mode: "follow_up",
		} as const;
		expect(realtimeGoalControlArgsSchema.parse(goal)).toEqual(goal);
		expect(realtimeGoalControlArgsSchema.safeParse({ ...goal, mode: "replace" }).success).toBe(
			false,
		);
		expect(realtimeGoalControlArgsSchema.safeParse({ ...goal, unexpected: true }).success).toBe(
			false,
		);
	});

	test("discriminates tool calls by tool name", () => {
		const inspect = {
			arguments: { resetZoom: true },
			toolName: "realtime_device_inspect",
		} as const;
		expect(realtimeToolCallSchema.parse(inspect)).toEqual(inspect);

		const act = {
			arguments: {
				candidateIds: ["c1"],
				intentSummary: "Tap the synthetic button",
				referenceFrameSeq: 2,
				steps: [{ action: "click" as const, kind: "pointer" as const, x: 500, y: 500 }],
			},
			toolName: "realtime_device_act" as const,
		};
		expect(realtimeToolCallSchema.parse(act)).toEqual(act);

		const goal = {
			arguments: { action: "status", goalId: "goal-synthetic" },
			toolName: "realtime_goal_control",
		} as const;
		expect(realtimeToolCallSchema.parse(goal)).toEqual(goal);

		expect(
			realtimeToolCallSchema.safeParse({
				arguments: { intentSummary: "Tap", referenceFrameSeq: 1, steps: [] },
				toolName: "realtime_device_inspect",
			}).success,
		).toBe(false);
		expect(
			realtimeToolCallSchema.safeParse({
				arguments: {},
				toolName: "realtime_device_shell",
			}).success,
		).toBe(false);
	});

	test("strictly wraps tool invocations", () => {
		const input = {
			call: {
				arguments: { resetZoom: true },
				toolName: "realtime_device_inspect",
			},
			fence: {
				callId: "call-synthetic",
				clientSpeechEpochAtCall: 1,
				clientSpeechEpochNow: 1,
			},
			realtimeSessionId: SESSION_ID,
		} as const;
		expect(realtimeToolInvokeInputSchema.parse(input)).toEqual({
			...input,
			fence: { ...input.fence, clientBargeInDetected: false },
		});
		expect(realtimeToolInvokeInputSchema.safeParse({ ...input, unexpected: true }).success).toBe(
			false,
		);
		expect(
			realtimeToolInvokeInputSchema.safeParse({ ...input, realtimeSessionId: "rtc_short" }).success,
		).toBe(false);
	});

	test("defaults usage snapshots and rejects negative or fractional token counts", () => {
		expect(realtimeUsageSnapshotSchema.parse({ billingMode: "duration_plus_thinking" })).toEqual({
			billingMode: "duration_plus_thinking",
			cachedInputTokens: 0,
			estimatedSessionSeconds: 0,
			inputTokens: 0,
			outputTokens: 0,
			thoughtTokens: 0,
			toolUseTokens: 0,
			totalAudioSeconds: 0,
			totalAudioVideoSeconds: 0,
			totalTokens: 0,
			webrtcZeroTurnMinApplied: false,
		});
		expect(
			realtimeUsageSnapshotSchema.parse({
				billingMode: "token",
				estimatedSessionSeconds: 12.5,
				inputTokens: 100,
				totalAudioSeconds: 3.5,
			}),
		).toMatchObject({
			billingMode: "token",
			estimatedSessionSeconds: 12.5,
			inputTokens: 100,
			totalAudioSeconds: 3.5,
		});
		expect(
			realtimeUsageSnapshotSchema.safeParse({
				billingMode: "token",
				inputTokens: -1,
			}).success,
		).toBe(false);
		expect(
			realtimeUsageSnapshotSchema.safeParse({
				billingMode: "token",
				totalTokens: 1.5,
			}).success,
		).toBe(false);
	});

	test("strips sensitive node/snapshot fields and aligns realtime device eligibility", () => {
		const parsed = deviceControlTargetSnapshotSchema.parse({
			activeAutopilots: 1,
			allowRemoteShell: false,
			enabled: true,
			events: [{ detail: "synthetic", id: "e1" }],
			hostAdbEnabled: true,
			listening: true,
			nodes: [
				{
					authActorId: "admin:secret",
					authKind: "machine-token",
					hostname: "private-host.internal",
					nodeId: "node-synthetic-1",
					nodeName: "Synthetic Remote",
					remoteAddress: "10.99.0.12",
					targets: [
						{
							capabilities: ["frame.capture", "pointer"],
							extraSecretField: "must-strip",
							humanYieldUntilMs: 1_770_000_050_000,
							label: "Synthetic Display",
							platform: "linux",
							resolution: { height: 1_080, width: 1_920 },
							targetId: "linux:synthetic:0",
						},
						{
							capabilities: ["shell"],
							label: "Synthetic Shell Only",
							platform: "linux",
							resolution: { height: 720, width: 1_280 },
							targetId: "ssh:synthetic:22",
						},
					],
					tskbExtFenceV1: true,
					version: "0.66.0",
				},
			],
			watchers: [],
		});
		expect(Object.keys(parsed).toSorted()).toEqual(["enabled", "listening", "nodes"]);
		const node = parsed.nodes[0]!;
		expect("remoteAddress" in node).toBe(false);
		expect("hostname" in node).toBe(false);
		expect("authActorId" in node).toBe(false);
		expect("extraSecretField" in node.targets[0]!).toBe(false);
		expect(isRealtimeEligibleDeviceTarget(node, node.targets[0]!)).toBe(true);
		expect(isRealtimeEligibleDeviceTarget(node, node.targets[1]!)).toBe(false);
		expect(
			isRealtimeEligibleDeviceTarget(
				{ builtin: false, tskbExtFenceV1: undefined },
				node.targets[0]!,
			),
		).toBe(false);
		expect(isRealtimeEligibleDeviceTarget({ builtin: true }, node.targets[0]!)).toBe(true);
	});
});
