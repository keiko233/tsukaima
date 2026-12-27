import { fileURLToPath } from "node:url";
import { isPlainObject } from "es-toolkit";
import type { PluginContext, TsukaimaPlugin } from "@tsukaima/sdk";
import { DeviceAgentInstallIngress } from "./agent-install-ingress.ts";
import { parseDeviceControlConfig } from "./config.ts";
import type { CloudPrecisionGroundingPorts } from "./cloud-precision-grounding.ts";
import { CrossStepTaintFence } from "./cross-step-taint-fence.ts";
import { DeviceFrameHub } from "./frame-hub.ts";
import { HostAdbManager, type HostAdbManagerOptions } from "./host-adb-manager.ts";
import { HostSshManager, type HostSshManagerOptions } from "./host-ssh-manager.ts";
import { LiveConsoleIngressController } from "./live-console-ingress.ts";
import { deviceControlManifest } from "./manifest.ts";
import { registerDeviceControlRpc } from "./rpc.ts";
import type { ExecModeGateRequest } from "./safety/exec-mode-gate.ts";
import { DeviceStreamRelayHub } from "./stream-relay.ts";
import { registerDeviceAccessibilityTool } from "./tools/a11y-tools.ts";
import { registerDeviceActAndAutopilotTools } from "./tools/act-and-autopilot-tools.ts";
import { registerDeviceExecTool } from "./tools/exec-tools.ts";
import { registerDeviceGroundAndActTool } from "./tools/ground-and-act-tools.ts";
import { registerDeviceObserveTools } from "./tools/observe-tools.ts";
import { registerDeviceVisualServoTool } from "./tools/visual-servo-tools.ts";
import { DeviceGatewayService } from "./ws-gateway.ts";

export {
	DEFAULT_BLOCKED_APP_PATTERNS,
	DEVICE_A11Y_MODEL_NAME,
	DEVICE_A11Y_TOOL,
	DEVICE_ACT_MODEL_NAME,
	DEVICE_ACT_TOOL,
	DEVICE_ADB_CONNECT_RPC,
	DEVICE_ADB_DISCONNECT_RPC,
	DEVICE_ADB_PAIR_RPC,
	DEVICE_ADB_STATUS_RPC,
	DEVICE_AGENT_SCRIPT_INGRESS_SUBPATH,
	DEVICE_AUTOPILOT_MODEL_NAME,
	DEVICE_AUTOPILOT_TOOL,
	DEVICE_CONSOLE_WS_INGRESS_SUBPATH,
	DEVICE_CONTROL_INGRESS_SCOPE,
	DEVICE_CONTROL_PATHS_BINDING,
	DEVICE_CONTROL_PLUGIN_ID,
	DEVICE_CONTROL_RPC_PREFIX,
	DEVICE_DISCONNECT_NODE_RPC,
	DEVICE_DISPATCH_ACTION_CHUNK_RPC,
	DEVICE_EMERGENCY_STOP_RPC,
	DEVICE_EXEC_MODEL_NAME,
	DEVICE_EXEC_TOOL,
	DEVICE_FAST_PATH_OBSERVE_RPC,
	DEVICE_FENCE_STATE_RPC,
	DEVICE_FRAME_INGRESS_SUBPATH,
	DEVICE_GOAL_OBSERVE_RPC,
	DEVICE_GROUND_AND_ACT_MODEL_NAME,
	DEVICE_GROUND_AND_ACT_TOOL,
	DEVICE_HEALTH_INGRESS_SUBPATH,
	DEVICE_ISSUE_TOKEN_RPC,
	DEVICE_LIST_MODEL_NAME,
	DEVICE_LIST_TOKENS_RPC,
	DEVICE_LIST_TOOL,
	DEVICE_NODE_INGRESS_SUBPATH,
	DEVICE_OBSERVE_MODEL_NAME,
	DEVICE_OBSERVE_TOOL,
	DEVICE_PREVIEW_ACT_RPC,
	DEVICE_PREVIEW_FRAME_RPC,
	DEVICE_PREVIEW_TAKEOVER_RPC,
	DEVICE_REVOKE_TOKEN_RPC,
	DEVICE_SEND_FAST_INPUT_RPC,
	DEVICE_SERVO_DRAG_MODEL_NAME,
	DEVICE_SERVO_DRAG_TOOL,
	DEVICE_SNAPSHOT_RPC,
	DEVICE_SSH_AGENT_INSTALL_COMMAND_RPC,
	DEVICE_SSH_CONNECT_RPC,
	DEVICE_SSH_DISCONNECT_RPC,
	DEVICE_SSH_STATUS_RPC,
	DEVICE_SSH_WAYDROID_RPC,
	DEVICE_STOP_ACTION_POLICY_RPC,
	DEVICE_TURN_CONTEXT_RPC,
	DEVICE_WATCH_MODEL_NAME,
	DEVICE_WATCH_TOOL,
	HOST_ADB_NODE_ID,
	HOST_SSH_NODE_PREFIX,
	deviceControlManifest,
} from "./manifest.ts";
export {
	parseDeviceControlConfig,
	splitAppPatterns,
	type ConnectedDeviceNodeSummary,
	type DeviceControlConfig,
	type DeviceControlSnapshot,
	type DeviceEventRecord,
} from "./config.ts";
export {
	LOCAL_PROCESS_BOOT_NONCE,
	SendFastInputInputSchema,
	computePatchDhash64,
	inferSuspectRiskTags,
	type DeviceTargetFenceState,
	type FastPathObserveInput,
	type HotspotTemplateCandidate,
	type NodeFenceState,
	type SendFastInputInput,
	type SendFastInputResult,
} from "./fast-path-gateway.ts";
export { registerFastPathRpcHandlers } from "./fast-path-rpc-handlers.ts";
export {
	DeviceFrameHub,
	type AcquirePreviewFrameOptions,
	type HubCapturedFrame,
} from "./frame-hub.ts";
export {
	HostAdbManager,
	resolveHostAdbHomeDir,
	type DeviceControlPathsBinding,
	type HostAdbManagerOptions,
} from "./host-adb-manager.ts";
export {
	HostSshManager,
	resolveHostSshHomeDir,
	type HostSshManagerOptions,
} from "./host-ssh-manager.ts";
export { LiveConsoleIngressController, executeAdminTakeoverAct } from "./live-console-ingress.ts";
export {
	DeviceAgentInstallIngress,
	type AgentInstallCommand,
	type AgentInstallSignedPayload,
	type IssueAgentInstallUrlInput,
} from "./agent-install-ingress.ts";
export {
	evaluateCallerAuthorization,
	evaluateHumanYieldFence,
	evaluateStepIntentFence,
	evaluateTargetAppFence,
	type PolicyFenceDecision,
} from "./policy-fence.ts";
export {
	cropRgbaToNormalizedBounds,
	decodePngToRgba,
	downscaleRgbaSurface,
	drawSomOverlayInPlace,
	encodeRgbaToPng,
	renderSomAndScaleFrame,
	type RenderDeviceFrameInput,
	type RenderedDeviceFrame,
	type RgbaSurface,
	type SomOverlayOptions,
} from "./som-renderer.ts";
export {
	ACTION_TRAIL_TTL_MS,
	ActionTrailStore,
	extractActionTrail,
	type SomActionTrail,
	type SomActionTrailKind,
	type SomActionTrailPoint,
} from "./action-trail.ts";
export { encodeRgbaToJpeg, type RgbaJpegSource } from "./jpeg-encoder.ts";
export {
	DeviceStreamRelayHub,
	selectStreamCodec,
	type FastInputForwardOptions,
	type FastInputForwardResult,
	type PreferStreamOption,
	type StreamRelayMode,
	type StreamSubscribeOptions,
	type StreamSubscriber,
	type StreamSubscriptionInfo,
} from "./stream-relay.ts";
export { DeviceGatewayService } from "./ws-gateway.ts";
export type { BinaryMediaListener, NodeCapabilities } from "./ws-gateway-events.ts";
export {
	formatCompactUiTree,
	ingestObservationResult,
	resolveActionStepsWithSnapshot,
	type IngestObservationOptions,
} from "./media-ingest.ts";
export {
	resolveCloudPrecisionGrounding,
	type CloudPrecisionGroundingPorts,
} from "./cloud-precision-grounding.ts";
export { CrossStepTaintFence } from "./cross-step-taint-fence.ts";
export { evaluateExecModeGate, type ExecModeGateRequest } from "./safety/exec-mode-gate.ts";
export { estimateHomographyRansac } from "./homography-ransac.ts";
export { estimateTiltedTargetCoordinate } from "./visual-servo-homography.ts";
export { registerDeviceControlRpc, renderDeviceTurnContextHint } from "./rpc.ts";

export interface DeviceControlPluginOptions extends HostAdbManagerOptions {
	readonly cloudGroundingPorts?: CloudPrecisionGroundingPorts;
	readonly execModeGateProvider?: (targetId: string) => ExecModeGateRequest | undefined;
	readonly ssh?: HostSshManagerOptions;
	readonly taintFence?: CrossStepTaintFence;
}

interface Runtime {
	readonly agentInstallIngress: DeviceAgentInstallIngress;
	readonly consoleIngress: LiveConsoleIngressController;
	disposeDeviceEvents?: (() => void) | undefined;
	disposeDisconnectEvents?: (() => void) | undefined;
	disposeSettings?: (() => void) | undefined;
	readonly frameHub: DeviceFrameHub;
	readonly gateway: DeviceGatewayService;
	readonly hostAdb: HostAdbManager;
	readonly hostSsh: HostSshManager;
	readonly streamRelay: DeviceStreamRelayHub;
}

const runtimes = new WeakMap<PluginContext, Runtime>();

function recordValue(value: unknown): Record<string, unknown> {
	return isPlainObject(value) ? value : {};
}

function updatePluginStatus(context: PluginContext, gateway: DeviceGatewayService): void {
	const snap = gateway.snapshot();
	const targetCount = snap.nodes.reduce((sum, node) => sum + node.targets.length, 0);
	const code = !snap.enabled
		? "status_disabled"
		: snap.nodes.length > 0
			? "status_connected"
			: snap.listening || snap.hostAdbEnabled || snap.hostSshEnabled
				? "status_listening"
				: "status_gateway_idle";
	const summary = !snap.enabled
		? "Device control is disabled"
		: snap.nodes.length > 0
			? `${snap.nodes.length} node(s), ${targetCount} target(s) online`
			: snap.listening
				? `Mounted on ${snap.listenEndpoint ?? "host ingress"}`
				: snap.hostAdbEnabled || snap.hostSshEnabled
					? "Built-in Host ADB/SSH ready"
					: "Ready (host ingress unavailable)";
	context.ui.setStatus({
		code,
		...(snap.listenEndpoint === null ? {} : { details: { endpoint: snap.listenEndpoint } }),
		level: !snap.enabled ? "warning" : "ok",
		metrics: {
			autopilots: snap.activeAutopilots,
			nodes: snap.nodes.length,
			targets: targetCount,
			watchers: snap.watchers.length,
		},
		summary,
	});
}

export function createDeviceControlPlugin(
	options: DeviceControlPluginOptions = {},
): TsukaimaPlugin {
	return {
		manifest: deviceControlManifest,
		rootDir: fileURLToPath(new URL("../", import.meta.url)),
		async setup(context) {
			const settings = context.settings;
			const raw = settings === undefined ? {} : recordValue(await settings.get());
			const config = parseDeviceControlConfig(raw);
			const gateway = new DeviceGatewayService(context.logger, config, context.ingress, () =>
				updatePluginStatus(context, gateway),
			);
			const disposeDeviceEvents = gateway.onDeviceEvent((_nodeId, payload) => {
				if (payload.event === "watcher.triggered") {
					void context.events.emit("goal.external_event", {
						...(payload.eventSeq === undefined ? {} : { eventSeq: payload.eventSeq }),
						...(payload.goalId === undefined ? {} : { goalId: payload.goalId }),
						kind: "watcher.triggered",
						payload: {
							detail: payload.detail,
							occurredAtMs: payload.occurredAtMs,
							watcherId: payload.watcherId,
						},
						targetId: payload.targetId,
					});
				} else if (payload.event === "human.intervened") {
					void context.events.emit("goal.external_event", {
						kind: "human.intervened",
						payload: { reason: payload.reason },
						reason: payload.reason,
						targetId: payload.targetId,
					});
				} else if (
					payload.event === "action_policy.status" ||
					payload.event === "autopilot.status"
				) {
					const st = payload.event === "action_policy.status" ? payload.policy : payload.autopilot;
					void context.events.emit("goal.external_event", {
						...(st.executionId === undefined ? {} : { executionId: st.executionId }),
						...(st.goalId === undefined ? {} : { goalId: st.goalId }),
						kind: payload.event,
						payload: {
							active: st.active,
							status: st.active ? "running" : (st.statusReason ?? payload.reason ?? "stopped"),
						},
						reason: st.statusReason ?? payload.reason,
						targetId: payload.targetId,
					});
				}
			});
			const disposeDisconnectEvents = gateway.onNodeDisconnected((nodeId, targetIds) => {
				void context.events.emit("goal.external_event", {
					kind: "node.disconnected",
					payload: { nodeId },
					reason: `device_node_disconnected:${nodeId}`,
					targetIds,
				});
			});
			const frameHub = new DeviceFrameHub(gateway);
			const streamRelay = new DeviceStreamRelayHub(gateway);
			const consoleIngress = new LiveConsoleIngressController(
				context,
				gateway,
				frameHub,
				streamRelay,
			);
			const agentInstallIngress = new DeviceAgentInstallIngress({
				gateway,
				...(context.ingress === undefined ? {} : { ingress: context.ingress }),
			});
			const hostAdb = new HostAdbManager(context, gateway, config, options);
			const hostSsh = new HostSshManager(context, gateway, config, options.ssh);
			const taintFence = options.taintFence ?? new CrossStepTaintFence();
			registerDeviceObserveTools(context, gateway, taintFence);
			registerDeviceAccessibilityTool(context, gateway);
			registerDeviceActAndAutopilotTools(context, gateway, taintFence);
			registerDeviceGroundAndActTool(context, gateway, {
				cloudGroundingPorts: options.cloudGroundingPorts,
				taintFence,
			});
			registerDeviceVisualServoTool(context, gateway, taintFence);
			registerDeviceExecTool(context, gateway, {
				execModeGateProvider: options.execModeGateProvider,
				taintFence,
			});
			registerDeviceControlRpc(context, gateway, hostAdb, hostSsh, frameHub, agentInstallIngress);
			await gateway.start();
			consoleIngress.start();
			agentInstallIngress.start();
			await Promise.all([hostAdb.start(), hostSsh.start()]);

			const disposeSettings = settings?.onChange((next) => {
				const updated = parseDeviceControlConfig(recordValue(next));
				void Promise.all([
					gateway.configure(updated),
					hostAdb.configure(updated),
					hostSsh.configure(updated),
				])
					.then(() => {
						if (updated.enabled) {
							consoleIngress.start();
							agentInstallIngress.start();
						} else {
							consoleIngress.stop();
							agentInstallIngress.stop();
						}
					})
					.catch((error: unknown) => {
						context.logger.error("failed to reconfigure device-control plugin", {
							error: error instanceof Error ? error.message : String(error),
						});
					});
			});

			runtimes.set(context, {
				agentInstallIngress,
				consoleIngress,
				disposeDeviceEvents,
				disposeDisconnectEvents,
				...(disposeSettings === undefined ? {} : { disposeSettings }),
				frameHub,
				gateway,
				hostAdb,
				hostSsh,
				streamRelay,
			});
			updatePluginStatus(context, gateway);
		},
		async teardown(context) {
			const runtime = runtimes.get(context);
			if (runtime === undefined) return;
			runtimes.delete(context);
			runtime.disposeDeviceEvents?.();
			runtime.disposeDisconnectEvents?.();
			runtime.disposeSettings?.();
			runtime.agentInstallIngress.stop();
			runtime.consoleIngress.stop();
			runtime.streamRelay.stop();
			runtime.frameHub.stop();
			await Promise.all([runtime.hostAdb.stop(), runtime.hostSsh.stop()]);
			await runtime.gateway.stop();
			context.ui.setStatus(null);
		},
	};
}

export const deviceControlPlugin: TsukaimaPlugin = createDeviceControlPlugin();

export default deviceControlPlugin;
