import { describe, expect, mock, test } from "bun:test";
import type { DeviceControlTargetSnapshot, RealtimeSessionTicket } from "@tsukaima/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import {
	classifyRealtimeCreateError,
	isRealtimeHardwareUnavailableReason,
} from "./realtime-copilot-logic";
import type { LiveRealtimeSession } from "./realtime-copilot-session-runtime";

const NOW_MS = 1_770_000_000_000;
const TARGET_LINUX = "linux:synthetic-desk:0";
const TARGET_ANDROID = "android:synthetic-phone:5555";
const TARGET_UNSUPPORTED = "ssh:synthetic-headless:22";

const MESSAGES: Record<string, () => string> = {
	realtime_copilot_approval_arming: () => "Preparing approval…",
	realtime_copilot_approval_expired: () => "Approval expired",
	realtime_copilot_approval_hint: () => "Review before allowing the co-pilot to act.",
	realtime_copilot_approval_resolving: () => "Resolving…",
	realtime_copilot_approval_title: () => "Action needs approval",
	realtime_copilot_approve: () => "Approve",
	realtime_copilot_captions: () => "Live captions",
	realtime_copilot_captions_empty: () => "Captions will appear here.",
	realtime_copilot_deny: () => "Deny",
	realtime_copilot_error_approval: () => "Unable to submit the approval decision.",
	realtime_copilot_error_connection: () => "Real-time connection failed.",
	realtime_copilot_error_generic: () => "Something went wrong.",
	realtime_copilot_error_mic: () => "Microphone is unavailable.",
	realtime_copilot_error_session: () => "Unable to start the co-pilot session.",
	realtime_copilot_error_target: () => "The selected device target is offline or unavailable.",
	realtime_copilot_privacy_blocked: () => "Video paused for privacy",
	realtime_copilot_start: () => "Start co-pilot",
	realtime_copilot_status_connecting: () => "Connecting…",
	realtime_copilot_status_error: () => "Error",
	realtime_copilot_status_idle: () => "Idle",
	realtime_copilot_status_live: () => "Live",
	realtime_copilot_status_reconnecting: () => "Reconnecting…",
	realtime_copilot_status_starting: () => "Starting…",
	realtime_copilot_status_stopped: () => "Stopped",
	realtime_copilot_status_stopping: () => "Stopping…",
	realtime_copilot_stop: () => "Stop co-pilot",
	realtime_copilot_target_badge_busy: () => "policy active",
	realtime_copilot_target_badge_takeover: () => "human takeover",
	realtime_copilot_target_badge_unsupported: () => "unsupported",
	realtime_copilot_target_disconnected_live: () =>
		"Target device disconnected. Screen vision and device actions are paused — stop the session to switch targets.",
	realtime_copilot_target_empty: () =>
		"No online device targets found. Connect a device or start in voice-only mode.",
	realtime_copilot_target_label: () => "Device target",
	realtime_copilot_target_load_failed: () =>
		"Unable to load device targets. Retry or continue in voice-only mode.",
	realtime_copilot_target_loading: () => "Loading connected devices…",
	realtime_copilot_target_locked_hint: () =>
		"Stop the active co-pilot session to switch device targets.",
	realtime_copilot_target_placeholder: () => "Select a device target…",
	realtime_copilot_target_plugin_disabled: () =>
		"Device Control plugin is disabled. Co-pilot will run in voice-only mode.",
	realtime_copilot_target_refresh: () => "Refresh targets",
	realtime_copilot_target_select_prompt: () =>
		"Choose a target device or select voice-only mode before starting.",
	realtime_copilot_target_unsupported_only: () =>
		"Connected devices do not support realtime screen fencing. Running in voice-only mode.",
	realtime_copilot_target_voice_only: () => "Voice only (no device control)",
	realtime_copilot_target_went_offline: () =>
		"The previously selected device went offline. Please choose another target.",
	realtime_copilot_title: () => "Realtime Co-Pilot",
	voice_call_assistant: () => "Assistant",
	voice_call_you: () => "You",
};

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(MESSAGES, {
		get(target, prop) {
			if (typeof prop === "string" && prop in target) return target[prop];
			return () => String(prop);
		},
	}),
}));

mock.module("@/lib/api", () => ({ client: {}, orpc: {} }));

const hadLocation = "location" in globalThis;
const prevLocation = globalThis.location;
if (!hadLocation || prevLocation === undefined) {
	Object.defineProperty(globalThis, "location", {
		configurable: true,
		value: { origin: "http://127.0.0.1:7421" },
	});
}
const { createLiveRealtimeSession, stopLiveSessionGracefully } =
	await import("./realtime-copilot-session-runtime");
const { VOICE_ONLY_TARGET_VALUE, deriveRealtimeTargetSelectorState, isDeviceControlPluginEnabled } =
	await import("./use-realtime-device-targets");
const { RealtimeTargetSelector } = await import("./realtime-target-selector");
const { RealtimeCopilotPanel } = await import("./realtime-copilot-panel");
if (!hadLocation) {
	Reflect.deleteProperty(globalThis, "location");
}

function snapshotWith(nodes: DeviceControlTargetSnapshot["nodes"]): DeviceControlTargetSnapshot {
	return {
		enabled: true,
		listening: true,
		nodes,
	};
}

function makeFakeLive(): {
	readonly live: LiveRealtimeSession;
	readonly wsCloses: number[];
} {
	const wsCloses: number[] = [];
	const ticket: RealtimeSessionTicket = {
		authToken: "auth_tokens/synthetic",
		authTokenExpiresAt: new Date(NOW_MS + 600_000).toISOString(),
		capabilities: {
			emitsOutputInterrupted: false,
			supportsDiscreteTextInput: false,
			supportsFullDuplex: true,
		},
		controlWsPath: "/ws/realtime/session",
		hardDeadlineAt: new Date(NOW_MS + 900_000).toISOString(),
		interactionId: "interaction-syn",
		modelId: "gemini-live-duplex-1",
		providerId: "provider-syn",
		realtimeSessionId: "rtc_0123456789abcdef01234567",
		targetId: TARGET_LINUX,
		teardownToken: "b2".repeat(32),
		transport: "webrtc",
	};
	const live = createLiveRealtimeSession({
		audio: { pause: () => {}, srcObject: null } as unknown as HTMLAudioElement,
		canvas: { height: 720, width: 1_280 } as unknown as HTMLCanvasElement,
		client: {
			complete: async () => ({ completed: true, usage: undefined }),
		} as unknown as LiveRealtimeSession["client"],
		micStream: {
			getTracks: () => [{ stop: () => {} }],
		} as unknown as MediaStream,
		ticket,
		ws: {
			close: (code: number) => {
				wsCloses.push(code);
			},
			readyState: 1,
		} as unknown as WebSocket,
	});
	return { live, wsCloses };
}

const SINGLE_NODE: DeviceControlTargetSnapshot["nodes"][number] = {
	builtin: true,
	nodeId: "builtin:host",
	nodeName: "Synthetic Host",
	targets: [
		{
			capabilities: ["frame.capture", "pointer", "keyboard"],
			humanYieldUntilMs: NOW_MS + 30_000,
			label: "Synthetic Linux Desktop",
			platform: "linux",
			resolution: { height: 1_080, width: 1_920 },
			targetId: TARGET_LINUX,
		},
	],
};

const SECOND_NODE: DeviceControlTargetSnapshot["nodes"][number] = {
	nodeId: "node-syn-2",
	nodeName: "Synthetic Phone Node",
	targets: [
		{
			autopilot: { active: true },
			capabilities: ["frame.capture", "touch"],
			label: "Synthetic Android",
			platform: "android",
			resolution: { height: 2_400, width: 1_080 },
			targetId: TARGET_ANDROID,
		},
	],
	tskbExtFenceV1: true,
};

const UNSUPPORTED_NODE: DeviceControlTargetSnapshot["nodes"][number] = {
	nodeId: "node-syn-legacy",
	nodeName: "Synthetic Legacy Node",
	targets: [
		{
			capabilities: ["frame.capture"],
			label: "Legacy Desktop",
			platform: "linux",
			resolution: { height: 720, width: 1_280 },
			targetId: TARGET_UNSUPPORTED,
		},
	],
};

describe("deriveRealtimeTargetSelectorState 9-state machine", () => {
	test("covers plugin_disabled, loading, rpc_error, and empty_targets (empty vs unsupported-only)", () => {
		expect(
			isDeviceControlPluginEnabled({
				config: { enabled: true },
				enabled: 1,
				lifecycle: {
					failureCount: 0,
					quarantineReason: null,
					quarantinedAt: null,
					retainData: true,
				},
				status: null,
			}),
		).toBe(true);
		expect(
			isDeviceControlPluginEnabled({
				config: { enabled: false },
				enabled: 1,
				status: null,
			}),
		).toBe(false);

		const disabled = deriveRealtimeTargetSelectorState({
			boundTargetId: undefined,
			nowMs: NOW_MS,
			pluginEnabled: false,
			pluginsLoading: false,
			rpcError: false,
			selectedValue: null,
			sessionActive: false,
			snapshot: undefined,
			snapshotLoading: false,
		});
		expect(disabled.kind).toBe("plugin_disabled");
		expect(disabled.canStart).toBe(true);
		expect(disabled.effectiveTargetId).toBeUndefined();

		const loading = deriveRealtimeTargetSelectorState({
			boundTargetId: undefined,
			nowMs: NOW_MS,
			pluginEnabled: true,
			pluginsLoading: false,
			rpcError: false,
			selectedValue: null,
			sessionActive: false,
			snapshot: undefined,
			snapshotLoading: true,
		});
		expect(loading.kind).toBe("loading");
		expect(loading.canStart).toBe(false);

		const rpcErrUnpicked = deriveRealtimeTargetSelectorState({
			boundTargetId: undefined,
			nowMs: NOW_MS,
			pluginEnabled: true,
			pluginsLoading: false,
			rpcError: true,
			selectedValue: null,
			sessionActive: false,
			snapshot: undefined,
			snapshotLoading: false,
		});
		expect(rpcErrUnpicked.kind).toBe("rpc_error");
		expect(rpcErrUnpicked.canStart).toBe(false);

		const rpcErrVoice = deriveRealtimeTargetSelectorState({
			boundTargetId: undefined,
			nowMs: NOW_MS,
			pluginEnabled: true,
			pluginsLoading: false,
			rpcError: true,
			selectedValue: VOICE_ONLY_TARGET_VALUE,
			sessionActive: false,
			snapshot: undefined,
			snapshotLoading: false,
		});
		expect(rpcErrVoice.kind).toBe("rpc_error");
		expect(rpcErrVoice.canStart).toBe(true);

		const empty = deriveRealtimeTargetSelectorState({
			boundTargetId: undefined,
			nowMs: NOW_MS,
			pluginEnabled: true,
			pluginsLoading: false,
			rpcError: false,
			selectedValue: null,
			sessionActive: false,
			snapshot: snapshotWith([]),
			snapshotLoading: false,
		});
		expect(empty.kind).toBe("empty_targets");
		expect(empty.hasUnsupportedOnlineTargets).toBe(false);
		expect(empty.canStart).toBe(true);

		const unsupportedOnly = deriveRealtimeTargetSelectorState({
			boundTargetId: undefined,
			nowMs: NOW_MS,
			pluginEnabled: true,
			pluginsLoading: false,
			rpcError: false,
			selectedValue: null,
			sessionActive: false,
			snapshot: snapshotWith([UNSUPPORTED_NODE]),
			snapshotLoading: false,
		});
		expect(unsupportedOnly.kind).toBe("empty_targets");
		expect(unsupportedOnly.hasUnsupportedOnlineTargets).toBe(true);
		expect(unsupportedOnly.canStart).toBe(true);
	});

	test("covers single-target auto-select, multi-target ready_unselected, ready_selected, idle_target_offline, locked_active, and active_target_disconnected", () => {
		const single = deriveRealtimeTargetSelectorState({
			boundTargetId: undefined,
			nowMs: NOW_MS,
			pluginEnabled: true,
			pluginsLoading: false,
			rpcError: false,
			selectedValue: null,
			sessionActive: false,
			snapshot: snapshotWith([SINGLE_NODE]),
			snapshotLoading: false,
		});
		expect(single.kind).toBe("ready_selected");
		expect(single.effectiveTargetId).toBe(TARGET_LINUX);
		expect(single.activeBadge).toBe("takeover");
		expect(single.canStart).toBe(true);

		const multiUnselected = deriveRealtimeTargetSelectorState({
			boundTargetId: undefined,
			nowMs: NOW_MS,
			pluginEnabled: true,
			pluginsLoading: false,
			rpcError: false,
			selectedValue: null,
			sessionActive: false,
			snapshot: snapshotWith([SINGLE_NODE, SECOND_NODE]),
			snapshotLoading: false,
		});
		expect(multiUnselected.kind).toBe("ready_unselected");
		expect(multiUnselected.canStart).toBe(false);
		expect(multiUnselected.selectValue).toBe("");

		const multiSelected = deriveRealtimeTargetSelectorState({
			boundTargetId: undefined,
			nowMs: NOW_MS,
			pluginEnabled: true,
			pluginsLoading: false,
			rpcError: false,
			selectedValue: TARGET_ANDROID,
			sessionActive: false,
			snapshot: snapshotWith([SINGLE_NODE, SECOND_NODE]),
			snapshotLoading: false,
		});
		expect(multiSelected.kind).toBe("ready_selected");
		expect(multiSelected.effectiveTargetId).toBe(TARGET_ANDROID);
		expect(multiSelected.activeBadge).toBe("busy");
		expect(multiSelected.canStart).toBe(true);

		const idleOffline = deriveRealtimeTargetSelectorState({
			boundTargetId: undefined,
			nowMs: NOW_MS,
			pluginEnabled: true,
			pluginsLoading: false,
			rpcError: false,
			selectedValue: TARGET_ANDROID,
			sessionActive: false,
			snapshot: snapshotWith([SINGLE_NODE]),
			snapshotLoading: false,
		});
		expect(idleOffline.kind).toBe("idle_target_offline");
		expect(idleOffline.effectiveTargetId).toBe(TARGET_LINUX);

		const locked = deriveRealtimeTargetSelectorState({
			boundTargetId: TARGET_LINUX,
			nowMs: NOW_MS,
			pluginEnabled: true,
			pluginsLoading: false,
			rpcError: false,
			selectedValue: TARGET_LINUX,
			sessionActive: true,
			snapshot: snapshotWith([SINGLE_NODE]),
			snapshotLoading: false,
		});
		expect(locked.kind).toBe("locked_active");
		expect(locked.selectDisabled).toBe(true);

		const disconnectedLive = deriveRealtimeTargetSelectorState({
			boundTargetId: TARGET_LINUX,
			nowMs: NOW_MS,
			pluginEnabled: true,
			pluginsLoading: false,
			rpcError: false,
			selectedValue: TARGET_LINUX,
			sessionActive: true,
			snapshot: snapshotWith([]),
			snapshotLoading: false,
		});
		expect(disconnectedLive.kind).toBe("active_target_disconnected");
		expect(disconnectedLive.selectDisabled).toBe(true);
	});
});

describe("RealtimeTargetSelector and controlled RealtimeCopilotPanel rendering", () => {
	test("renders badges, disabled unsupported options, and live disconnect alert banner", () => {
		const multiState = deriveRealtimeTargetSelectorState({
			boundTargetId: undefined,
			nowMs: NOW_MS,
			pluginEnabled: true,
			pluginsLoading: false,
			rpcError: false,
			selectedValue: null,
			sessionActive: false,
			snapshot: snapshotWith([SINGLE_NODE, SECOND_NODE, UNSUPPORTED_NODE]),
			snapshotLoading: false,
		});
		expect(multiState.options.find((opt) => opt.targetId === TARGET_LINUX)?.badge).toBe("takeover");
		expect(multiState.options.find((opt) => opt.targetId === TARGET_ANDROID)?.badge).toBe("busy");
		expect(multiState.options.find((opt) => opt.targetId === TARGET_UNSUPPORTED)?.badge).toBe(
			"unsupported",
		);
		expect(multiState.options.find((opt) => opt.targetId === TARGET_UNSUPPORTED)?.eligible).toBe(
			false,
		);

		const multiHtml = renderToStaticMarkup(
			<RealtimeTargetSelector state={multiState} onSelect={() => {}} onRefresh={() => {}} />,
		);
		expect(multiHtml).toContain('role="combobox"');
		expect(multiHtml).toContain("Select a device target…");
		expect(multiHtml).toContain("Choose a target device or select voice-only mode before starting.");

		const alertHtml = renderToStaticMarkup(
			<RealtimeTargetSelector
				state={deriveRealtimeTargetSelectorState({
					boundTargetId: TARGET_LINUX,
					nowMs: NOW_MS,
					pluginEnabled: true,
					pluginsLoading: false,
					rpcError: false,
					selectedValue: TARGET_LINUX,
					sessionActive: true,
					snapshot: snapshotWith([]),
					snapshotLoading: false,
				})}
				onSelect={() => {}}
				onRefresh={() => {}}
			/>,
		);
		expect(alertHtml).toContain('role="alert"');
		expect(alertHtml).toContain("Target device disconnected.");
	});

	test("renders controlled RealtimeCopilotPanel with explicit targetId without QueryClientProvider", () => {
		const html = renderToStaticMarkup(
			<RealtimeCopilotPanel conversationId="conv-synthetic" targetId={TARGET_LINUX} />,
		);
		expect(html).toContain("Realtime Co-Pilot");
		expect(html).toContain("Start co-pilot");
		expect(html).not.toContain("realtime-copilot-target-select");
	});
});

describe("hardware block vs privacy badge & graceful stop lifecycle", () => {
	test("distinguishes hardware disconnect reasons from genuine privacy redaction and maps 400 errors to target", () => {
		expect(isRealtimeHardwareUnavailableReason("TARGET_UNAVAILABLE")).toBe(true);
		expect(isRealtimeHardwareUnavailableReason("FRAME_UNAVAILABLE")).toBe(true);
		expect(isRealtimeHardwareUnavailableReason("SENSITIVE_APP")).toBe(false);
		expect(isRealtimeHardwareUnavailableReason(undefined)).toBe(false);

		expect(classifyRealtimeCreateError({ code: "BAD_REQUEST", status: 400 })).toBe("target");
		expect(
			classifyRealtimeCreateError(new Error("The selected device target is unavailable.")),
		).toBe("target");
		expect(classifyRealtimeCreateError(new Error("Upstream 503"))).toBe("session");
	});

	test("stopLiveSessionGracefully sets live.stopping, preserves teardownToken while awaiting stopRpc, and falls back to sendBeacon on timeout", async () => {
		let resolveStop!: () => void;
		const first = makeFakeLive();
		const stoppingPromise = stopLiveSessionGracefully(first.live, {
			stopRpc: async () => {
				await new Promise<void>((res) => {
					resolveStop = res;
				});
			},
		});
		expect(first.live.stopping).toBe(true);
		expect(first.live.closed).toBe(false);
		expect(first.live.teardownToken).toBe("b2".repeat(32));
		expect(first.wsCloses).toEqual([]);

		resolveStop();
		await stoppingPromise;
		expect(first.live.closed).toBe(true);
		expect(first.live.teardownToken).toBeNull();
		expect(first.wsCloses).toEqual([1000]);

		const beacons: string[] = [];
		const originalNavigator = globalThis.navigator;
		Object.defineProperty(globalThis, "navigator", {
			configurable: true,
			value: {
				...originalNavigator,
				sendBeacon: (url: string) => {
					beacons.push(url);
					return true;
				},
			},
		});
		try {
			let timeoutCallback: (() => void) | undefined;
			const second = makeFakeLive();
			const hungPromise = stopLiveSessionGracefully(second.live, {
				clearTimeoutFn: () => {},
				setTimeoutFn: (handler) => {
					timeoutCallback = handler;
					return 1;
				},
				stopRpc: async () => await new Promise<void>(() => {}),
				timeoutMs: 3_500,
			});
			expect(second.live.stopping).toBe(true);
			timeoutCallback?.();
			await hungPromise;
			expect(second.live.closed).toBe(true);
			expect(beacons).toEqual(["/api/realtime/beacon-stop"]);
		} finally {
			Object.defineProperty(globalThis, "navigator", {
				configurable: true,
				value: originalNavigator,
			});
		}
	});
});
