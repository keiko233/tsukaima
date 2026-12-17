import { z } from "zod";

const HOSTNAME_PATTERN =
	/^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?))*$/u;
const IPV4_PATTERN =
	/^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/u;
const BRACKETED_IPV6_PATTERN = /^\[[0-9a-fA-F:]+(?:%[a-zA-Z0-9_.-]+)?\]$/u;

export const DEFAULT_SSH_PORT = 22;

export function parseSshEndpointParts(raw: string): {
	readonly bareHost: string;
	readonly host: string;
	readonly normalized: string;
	readonly port: number;
} | null {
	const trimmed = raw.trim();
	if (trimmed.length === 0 || trimmed.length > 253 || trimmed.startsWith("-")) {
		return null;
	}
	if (/[\s\0;&|`$<>\\'"#*?~()@]/u.test(trimmed)) {
		return null;
	}

	let hostPart: string;
	let bareHost: string;
	let port = DEFAULT_SSH_PORT;

	if (trimmed.startsWith("[")) {
		const closeBracket = trimmed.indexOf("]");
		if (closeBracket === -1) return null;
		hostPart = trimmed.slice(0, closeBracket + 1);
		if (!BRACKETED_IPV6_PATTERN.test(hostPart)) return null;
		bareHost = hostPart.slice(1, -1);
		const remainder = trimmed.slice(closeBracket + 1);
		if (remainder.length > 0) {
			if (!remainder.startsWith(":")) return null;
			const portStr = remainder.slice(1);
			if (!/^\d{1,5}$/u.test(portStr)) return null;
			port = Number(portStr);
		}
	} else {
		const colonIdx = trimmed.indexOf(":");
		if (colonIdx === -1) {
			hostPart = trimmed;
		} else {
			if (colonIdx === 0 || trimmed.indexOf(":", colonIdx + 1) !== -1) return null;
			hostPart = trimmed.slice(0, colonIdx);
			const portStr = trimmed.slice(colonIdx + 1);
			if (!/^\d{1,5}$/u.test(portStr)) return null;
			port = Number(portStr);
		}
		if (!IPV4_PATTERN.test(hostPart) && !HOSTNAME_PATTERN.test(hostPart)) {
			return null;
		}
		bareHost = hostPart;
	}

	if (!Number.isInteger(port) || port < 1 || port > 65_535) return null;

	return {
		bareHost,
		host: hostPart,
		normalized: `${hostPart}:${port}`,
		port,
	};
}

export const sshEndpointSchema = z
	.string()
	.trim()
	.min(1)
	.max(253)
	.refine((val) => parseSshEndpointParts(val) !== null, {
		message:
			"Expected valid SSH host or host:port (e.g. 192.0.2.20, 192.0.2.20:2222, or [fe80::1%eth0]:22)",
	})
	.transform((val) => parseSshEndpointParts(val)!.normalized);

export const sshUsernameSchema = z
	.string()
	.trim()
	.min(1)
	.max(32)
	.regex(
		/^[a-zA-Z_][a-zA-Z0-9_.-]{0,30}[a-zA-Z0-9_.$-]?$/u,
		"Expected valid POSIX SSH username without whitespace or shell metacharacters",
	);

export const sshHostIdSchema = z
	.string()
	.trim()
	.min(1)
	.max(63)
	.regex(
		/^[a-z0-9][a-z0-9._-]{0,62}$/iu,
		"Host ID must contain only alphanumeric characters, dots, underscores, or hyphens",
	)
	.transform((val) => val.toLowerCase());

export function deriveSshHostId(endpoint: string, username?: string): string {
	const parsed = parseSshEndpointParts(endpoint);
	const rawHost = parsed === null ? endpoint : parsed.bareHost;
	const portSuffix = parsed !== null && parsed.port !== DEFAULT_SSH_PORT ? `-${parsed.port}` : "";
	const userPrefix =
		username !== undefined && username.trim().length > 0 ? `${username.trim()}-` : "";
	const slug = `${userPrefix}${rawHost}${portSuffix}`
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 63);
	return slug.length > 0 && /^[a-z0-9]/u.test(slug) ? slug : `host-${slug || "linux"}`.slice(0, 63);
}

export const sshHostKeyPolicySchema = z.enum(["accept-new", "strict"]);
export type SshHostKeyPolicy = z.infer<typeof sshHostKeyPolicySchema>;

export const sshConnectionStateSchema = z.enum([
	"connected",
	"connecting",
	"auth-failed",
	"unreachable",
	"disconnected",
]);
export type SshConnectionState = z.infer<typeof sshConnectionStateSchema>;

export const waydroidSessionStateSchema = z.enum(["running", "stopped", "frozen", "absent"]);
export type WaydroidSessionState = z.infer<typeof waydroidSessionStateSchema>;

export const waydroidContainerStatusSchema = z.object({
	adbConnected: z.boolean().optional(),
	adbSerial: z.string().min(1).max(128).optional(),
	available: z.boolean(),
	containerIp: z.string().min(1).max(64).optional(),
	detail: z.string().max(320).optional(),
	sessionState: waydroidSessionStateSchema,
});
export type WaydroidContainerStatus = z.infer<typeof waydroidContainerStatusSchema>;

export const sshSavedHostSchema = z.object({
	addedAtMs: z.number().int().nonnegative(),
	discoverWaydroid: z.boolean().default(true),
	endpoint: sshEndpointSchema,
	hostId: sshHostIdSchema,
	hostKeyPolicy: sshHostKeyPolicySchema.default("accept-new"),
	label: z.string().trim().min(1).max(80).optional(),
	lastConnectedAtMs: z.number().int().nonnegative().optional(),
	lastError: z.string().max(400).optional(),
	username: sshUsernameSchema,
});
export type SshSavedHost = z.infer<typeof sshSavedHostSchema>;

export const sshTrackedHostEntrySchema = sshSavedHostSchema.extend({
	androidTargets: z.array(z.string().min(1).max(128)),
	connected: z.boolean(),
	desktopDisplay: z.string().min(1).max(64).optional(),
	desktopSession: z.enum(["wayland", "x11", "headless"]).optional(),
	linuxTargetId: z.string().min(1).max(128).optional(),
	remoteHostname: z.string().min(1).max(256).optional(),
	saved: z.boolean(),
	state: sshConnectionStateSchema,
	waydroid: waydroidContainerStatusSchema.optional(),
});
export type SshTrackedHostEntry = z.infer<typeof sshTrackedHostEntrySchema>;

export const sshHostStatusSchema = z.object({
	allowRemoteShell: z.boolean(),
	available: z.boolean(),
	enabled: z.boolean(),
	error: z.string().max(400).optional(),
	hosts: z.array(sshTrackedHostEntrySchema),
	keyDir: z.string().min(1),
	keyPersisted: z.boolean(),
	knownHostsPath: z.string().min(1),
	lastReconcileAtMs: z.number().int().nonnegative().optional(),
	publicKey: z.string().min(1).max(2_048).optional(),
	sshVersion: z.string().min(1).max(256).optional(),
});
export type SshHostStatus = z.infer<typeof sshHostStatusSchema>;

export const sshConnectInputSchema = z.object({
	discoverWaydroid: z.boolean().default(true),
	endpoint: sshEndpointSchema,
	hostId: sshHostIdSchema.optional(),
	hostKeyPolicy: sshHostKeyPolicySchema.default("accept-new"),
	label: z.string().trim().min(1).max(80).optional(),
	remember: z.boolean().default(true),
	username: sshUsernameSchema,
});
export type SshConnectInput = z.infer<typeof sshConnectInputSchema>;

export const sshConnectResultSchema = z.object({
	connected: z.boolean(),
	endpoint: sshEndpointSchema,
	hostId: sshHostIdSchema,
	message: z.string(),
	status: sshHostStatusSchema,
	username: sshUsernameSchema,
});
export type SshConnectResult = z.infer<typeof sshConnectResultSchema>;

export const sshDisconnectInputSchema = z.object({
	forget: z.boolean().default(false),
	hostId: sshHostIdSchema,
});
export type SshDisconnectInput = z.infer<typeof sshDisconnectInputSchema>;

export const sshDisconnectResultSchema = z.object({
	disconnected: z.boolean(),
	hostId: sshHostIdSchema,
	message: z.string(),
	status: sshHostStatusSchema,
});
export type SshDisconnectResult = z.infer<typeof sshDisconnectResultSchema>;

export const sshWaydroidActionSchema = z.enum([
	"status",
	"start_headless",
	"show_full_ui",
	"stop_session",
]);
export type SshWaydroidAction = z.infer<typeof sshWaydroidActionSchema>;

export const sshWaydroidActionInputSchema = z.object({
	action: sshWaydroidActionSchema,
	hostId: sshHostIdSchema,
});
export type SshWaydroidActionInput = z.infer<typeof sshWaydroidActionInputSchema>;

export const sshWaydroidActionResultSchema = z.object({
	action: sshWaydroidActionSchema,
	hostId: sshHostIdSchema,
	message: z.string(),
	ok: z.boolean(),
	status: sshHostStatusSchema,
	waydroid: waydroidContainerStatusSchema,
});
export type SshWaydroidActionResult = z.infer<typeof sshWaydroidActionResultSchema>;

export const deviceSshAgentActionSchema = z.enum(["status", "install", "upgrade", "uninstall"]);
export type DeviceSshAgentAction = z.infer<typeof deviceSshAgentActionSchema>;

export const deviceSshAgentManageRequestSchema = z.object({
	action: deviceSshAgentActionSchema,
	allowShellExec: z.boolean().default(true),
	downloadBaseUrl: z.string().url().optional(),
	gatewayUrl: z.string().url().optional(),
	nodeId: z
		.string()
		.regex(/^[A-Za-z0-9._:-]{1,96}$/u, "Expected valid nodeId identifier (1-96 safe chars)")
		.optional(),
	releaseVersion: z
		.string()
		.regex(/^(latest|v?\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?)$/u, "Expected 'latest' or semver tag")
		.optional(),
	targetId: z.string().min(1),
});
export type DeviceSshAgentManageRequest = z.infer<typeof deviceSshAgentManageRequestSchema>;

export const deviceSshAgentManageResultSchema = z.object({
	action: deviceSshAgentActionSchema,
	arch: z.string().min(1).optional(),
	binaryPath: z.string().min(1).optional(),
	connectedNodeOnline: z.boolean(),
	detail: z.string().optional(),
	doctorOutput: z.string().optional(),
	gatewayUrl: z.string().min(1).optional(),
	installed: z.boolean(),
	nodeId: z.string().min(1).optional(),
	ok: z.boolean(),
	serviceActive: z.boolean(),
	serviceEnabled: z.boolean(),
	targetId: z.string().min(1),
	version: z.string().min(1).optional(),
});
export type DeviceSshAgentManageResult = z.infer<typeof deviceSshAgentManageResultSchema>;

export const deviceSshAgentInstallCommandInputSchema = z.object({
	allowShellExec: z.boolean().optional(),
	downloadBaseUrl: z.string().url().optional(),
	/** Skip TLS certificate verification (self-signed gateways) for the install fetch and agent. */
	insecureTls: z.boolean().optional(),
	nodeId: z
		.string()
		.regex(/^[A-Za-z0-9._:-]{1,96}$/u, "Expected valid nodeId identifier (1-96 safe chars)")
		.optional(),
	nodeName: z.string().trim().min(1).max(80).optional(),
	releaseVersion: z
		.string()
		.regex(/^(latest|v?\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?)$/u, "Expected 'latest' or semver tag")
		.optional(),
	targetId: z
		.string()
		.regex(/^[A-Za-z0-9._:@-]{1,128}$/u, "Expected valid targetId identifier (1-128 safe chars)")
		.optional(),
	ttlSeconds: z.number().int().min(1).max(900).optional(),
});
export type DeviceSshAgentInstallCommandInput = z.infer<
	typeof deviceSshAgentInstallCommandInputSchema
>;

export const deviceSshAgentInstallCommandSchema = z.object({
	command: z.string().min(1),
	curlCommand: z.string().min(1),
	expiresAtMs: z.number().int().positive(),
	nodeId: z.string().min(1),
	targetId: z.string().min(1),
	url: z.string().url(),
	wgetCommand: z.string().min(1),
});
export type DeviceSshAgentInstallCommand = z.infer<typeof deviceSshAgentInstallCommandSchema>;
