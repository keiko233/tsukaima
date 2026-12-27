export {
	DEVICE_DISPATCH_ACTION_CHUNK_RPC,
	DEVICE_EMERGENCY_STOP_RPC,
	DEVICE_FAST_PATH_OBSERVE_RPC,
	DEVICE_FENCE_STATE_RPC,
	DEVICE_GOAL_OBSERVE_RPC,
	DEVICE_SEND_FAST_INPUT_RPC,
	DEVICE_SNAPSHOT_RPC,
	DEVICE_STOP_ACTION_POLICY_RPC,
} from "@tsukaima/contracts";
import { pluginManifestSchema, type PluginManifest } from "@tsukaima/sdk/manifest";

export const DEVICE_CONTROL_PLUGIN_ID = "device-control";
export const DEVICE_CONTROL_RPC_PREFIX = `${DEVICE_CONTROL_PLUGIN_ID}.`;
export const DEVICE_CONTROL_INGRESS_SCOPE = `ingress:${DEVICE_CONTROL_PLUGIN_ID}`;
export const DEVICE_CONTROL_PATHS_BINDING = `${DEVICE_CONTROL_PLUGIN_ID}.paths`;
export const HOST_ADB_NODE_ID = "host-adb";
export const HOST_SSH_NODE_PREFIX = "host-ssh:";

export const DEVICE_NODE_INGRESS_SUBPATH = "/node";
export const DEVICE_HEALTH_INGRESS_SUBPATH = "/health";
export const DEVICE_FRAME_INGRESS_SUBPATH = "/frame";
export const DEVICE_CONSOLE_WS_INGRESS_SUBPATH = "/console";
export const DEVICE_AGENT_SCRIPT_INGRESS_SUBPATH = "/device-agent.sh";

export const DEVICE_LIST_TOOL = `${DEVICE_CONTROL_PLUGIN_ID}.list`;
export const DEVICE_OBSERVE_TOOL = `${DEVICE_CONTROL_PLUGIN_ID}.observe`;
export const DEVICE_A11Y_TOOL = `${DEVICE_CONTROL_PLUGIN_ID}.a11y`;
export const DEVICE_ACT_TOOL = `${DEVICE_CONTROL_PLUGIN_ID}.act`;
export const DEVICE_EXEC_TOOL = `${DEVICE_CONTROL_PLUGIN_ID}.exec`;
export const DEVICE_WATCH_TOOL = `${DEVICE_CONTROL_PLUGIN_ID}.watch`;
export const DEVICE_POLICY_TOOL = `${DEVICE_CONTROL_PLUGIN_ID}.policy`;
export const DEVICE_AUTOPILOT_TOOL = `${DEVICE_CONTROL_PLUGIN_ID}.autopilot`;
export const DEVICE_GROUND_AND_ACT_TOOL = `${DEVICE_CONTROL_PLUGIN_ID}.ground_and_act`;
export const DEVICE_SERVO_DRAG_TOOL = `${DEVICE_CONTROL_PLUGIN_ID}.servo_drag`;

export const DEVICE_LIST_MODEL_NAME = "device_list";
export const DEVICE_OBSERVE_MODEL_NAME = "device_observe";
export const DEVICE_A11Y_MODEL_NAME = "device_a11y";
export const DEVICE_ACT_MODEL_NAME = "device_act";
export const DEVICE_EXEC_MODEL_NAME = "device_exec";
export const DEVICE_WATCH_MODEL_NAME = "device_watch";
export const DEVICE_POLICY_MODEL_NAME = "device_policy";
export const DEVICE_AUTOPILOT_MODEL_NAME = "device_autopilot";
export const DEVICE_GROUND_AND_ACT_MODEL_NAME = "device_ground_and_act";
export const DEVICE_SERVO_DRAG_MODEL_NAME = "device_servo_drag";

export const DEVICE_TURN_CONTEXT_RPC = `${DEVICE_CONTROL_RPC_PREFIX}turnContext`;
export const DEVICE_DISCONNECT_NODE_RPC = `${DEVICE_CONTROL_RPC_PREFIX}disconnectNode`;
export const DEVICE_LIST_TOKENS_RPC = `${DEVICE_CONTROL_RPC_PREFIX}tokens.list`;
export const DEVICE_ISSUE_TOKEN_RPC = `${DEVICE_CONTROL_RPC_PREFIX}tokens.issue`;
export const DEVICE_REVOKE_TOKEN_RPC = `${DEVICE_CONTROL_RPC_PREFIX}tokens.revoke`;

export const DEVICE_ADB_STATUS_RPC = `${DEVICE_CONTROL_RPC_PREFIX}adb.status`;
export const DEVICE_ADB_PAIR_RPC = `${DEVICE_CONTROL_RPC_PREFIX}adb.pair`;
export const DEVICE_ADB_CONNECT_RPC = `${DEVICE_CONTROL_RPC_PREFIX}adb.connect`;
export const DEVICE_ADB_DISCONNECT_RPC = `${DEVICE_CONTROL_RPC_PREFIX}adb.disconnect`;

export const DEVICE_SSH_STATUS_RPC = `${DEVICE_CONTROL_RPC_PREFIX}ssh.status`;
export const DEVICE_SSH_CONNECT_RPC = `${DEVICE_CONTROL_RPC_PREFIX}ssh.connect`;
export const DEVICE_SSH_DISCONNECT_RPC = `${DEVICE_CONTROL_RPC_PREFIX}ssh.disconnect`;
export const DEVICE_SSH_WAYDROID_RPC = `${DEVICE_CONTROL_RPC_PREFIX}ssh.waydroid`;
export const DEVICE_SSH_AGENT_RPC = `${DEVICE_CONTROL_RPC_PREFIX}ssh.agent`;
export const DEVICE_SSH_AGENT_INSTALL_COMMAND_RPC = `${DEVICE_CONTROL_RPC_PREFIX}ssh.agentInstallCommand`;

export const DEVICE_PREVIEW_FRAME_RPC = `${DEVICE_CONTROL_RPC_PREFIX}preview.frame`;
export const DEVICE_PREVIEW_ACT_RPC = `${DEVICE_CONTROL_RPC_PREFIX}preview.act`;
export const DEVICE_PREVIEW_TAKEOVER_RPC = `${DEVICE_CONTROL_RPC_PREFIX}preview.takeover`;

export const DEFAULT_BLOCKED_APP_PATTERNS =
	"1password,bitwarden,keepass,polkit,gksudo,pkexec,alipay,wechatpay";

export const deviceControlManifest: PluginManifest = pluginManifestSchema.parse({
	apiVersion: "1",
	configEnv: {},
	configSchema: {
		properties: {
			adminOnlyAct: {
				default: true,
				descriptionKey: "config_admin_only_act_hint",
				titleKey: "config_admin_only_act",
				type: "boolean",
			},
			allowRemoteShell: {
				default: true,
				descriptionKey: "config_allow_remote_shell_hint",
				titleKey: "config_allow_remote_shell",
				type: "boolean",
			},
			blockedAppPatterns: {
				default: DEFAULT_BLOCKED_APP_PATTERNS,
				descriptionKey: "config_blocked_apps_hint",
				titleKey: "config_blocked_apps",
				type: "string",
			},
			commandTimeoutMs: {
				default: 15_000,
				descriptionKey: "config_command_timeout_hint",
				maximum: 120_000,
				minimum: 500,
				titleKey: "config_command_timeout",
				type: "integer",
			},
			defaultAllowedApps: {
				default: "",
				descriptionKey: "config_allowed_apps_hint",
				titleKey: "config_allowed_apps",
				type: "string",
			},
			enabled: {
				default: true,
				descriptionKey: "config_enabled_hint",
				titleKey: "config_enabled",
				type: "boolean",
			},
			hostAdbEnabled: {
				default: true,
				descriptionKey: "config_host_adb_enabled_hint",
				titleKey: "config_host_adb_enabled",
				type: "boolean",
			},
			hostAdbPollIntervalMs: {
				default: 10_000,
				descriptionKey: "config_host_adb_poll_interval_hint",
				maximum: 120_000,
				minimum: 2_000,
				titleKey: "config_host_adb_poll_interval",
				type: "integer",
			},
			hostSshEnabled: {
				default: true,
				descriptionKey: "config_host_ssh_enabled_hint",
				titleKey: "config_host_ssh_enabled",
				type: "boolean",
			},
			hostSshPollIntervalMs: {
				default: 15_000,
				descriptionKey: "config_host_ssh_poll_interval_hint",
				maximum: 120_000,
				minimum: 2_000,
				titleKey: "config_host_ssh_poll_interval",
				type: "integer",
			},
			yieldCooldownMs: {
				default: 3_000,
				descriptionKey: "config_yield_cooldown_hint",
				maximum: 60_000,
				minimum: 0,
				titleKey: "config_yield_cooldown",
				type: "integer",
			},
		},
		type: "object",
	},
	hooks: [],
	kind: "builtin",
	name: DEVICE_CONTROL_PLUGIN_ID,
	permissions: [
		"ui.panel",
		"tools",
		"media.read",
		"media.write",
		"conversation.read",
		"storage.global",
		"audit.write",
		"model.call",
		"ingress.http",
		"ingress.ws",
		"ingress.public",
		"ingress.tokens",
	],
	secretKeys: [],
	tools: [],
	ui: [],
	version: "0.1.0",
});
