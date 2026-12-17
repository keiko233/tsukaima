import {
	deviceSshAgentManageRequestSchema,
	deviceSshAgentManageResultSchema,
	type DeviceSshAgentManageResult,
} from "@tsukaima/contracts";
import type { SshCommandRunner } from "@tsukaima/device-node";
import type { PluginContext } from "@tsukaima/sdk";
import { DEVICE_NODE_INGRESS_SUBPATH } from "./manifest.ts";
import type { DeviceGatewayService } from "./ws-gateway.ts";

const DEFAULT_RELEASE_BASE = "https://github.com/keiko233/tsukaima/releases";
const AGENT_BINARY_NAME = "tsukaima-device-agent";
const AGENT_PROCESS_NAME = "tsukaima-device";
const SERVICE_UNIT_NAME = "tsukaima-device-agent.service";
const SAFE_POSIX_TOKEN = /^[A-Za-z0-9_./:@%+=,-]+$/u;
const SAFE_RELEASE_TAG = /^v\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?$/u;
export const NATIVE_AGENT_TARGET_PREFIX = "linux:agent:";

export function nativeAgentTargetId(hostId: string): string {
	return `${NATIVE_AGENT_TARGET_PREFIX}${hostId}`;
}

export function posixQuote(value: string): string {
	if (value.length === 0) return "''";
	if (SAFE_POSIX_TOKEN.test(value)) return value;
	return `'${value.replaceAll("'", "'\\''")}'`;
}

export function resolveSshAgentHostId(rawInput: unknown): string {
	if (typeof rawInput !== "object" || rawInput === null) return "";
	const raw = (rawInput as { targetId?: unknown }).targetId;
	if (typeof raw !== "string") return "";
	const trimmed = raw.trim();
	if (trimmed.startsWith(NATIVE_AGENT_TARGET_PREFIX)) {
		return trimmed.slice(NATIVE_AGENT_TARGET_PREFIX.length);
	}
	return trimmed.startsWith("linux:") ? trimmed.slice("linux:".length) : trimmed;
}

export interface SshAgentInstallScriptParams {
	readonly allowShellExec?: boolean;
	readonly authToken?: string;
	readonly downloadBaseUrl?: string;
	readonly gatewayUrl?: string;
	/** Adds `--insecure-skip-tls-verify` to the agent so wss:// works with self-signed gateways. */
	readonly insecureTls?: boolean;
	readonly mode: "install" | "upgrade";
	readonly nodeId?: string;
	readonly nodeName?: string;
	readonly readAuthTokenFromStdin?: boolean;
	readonly releaseVersion?: string;
	readonly targetId?: string;
}

export interface SshAgentProbeResult {
	readonly arch?: string;
	readonly binaryPath?: string;
	readonly detail?: string;
	readonly doctorOutput?: string;
	readonly gatewayUrl?: string;
	readonly installed: boolean;
	readonly nodeId?: string;
	readonly serviceActive: boolean;
	readonly serviceEnabled: boolean;
	readonly version?: string;
}

function resolveReleaseTag(releaseVersion?: string): string | undefined {
	const ver = releaseVersion?.trim();
	if (ver === undefined || ver.length === 0 || ver === "latest") return undefined;
	const tag = ver.startsWith("v") ? ver : `v${ver}`;
	if (!SAFE_RELEASE_TAG.test(tag)) {
		throw new Error(`Invalid device agent releaseVersion: ${releaseVersion ?? ""}`);
	}
	return tag;
}

function buildProbeSnippet(): string {
	return [
		`BIN_PATH="$HOME/.local/bin/${AGENT_BINARY_NAME}"`,
		`UNIT_PATH="$HOME/.config/systemd/user/${SERVICE_UNIT_NAME}"`,
		'printf "TSK_ARCH=%s\\n" "$(uname -m 2>/dev/null || true)"',
		'printf "TSK_BINARY_PATH=%s\\n" "$BIN_PATH"',
		'if [ -x "$BIN_PATH" ]; then',
		'  printf "TSK_INSTALLED=1\\n"',
		'  printf "TSK_VERSION=%s\\n" "$("$BIN_PATH" --version 2>/dev/null | head -n 1 || true)"',
		'else printf "TSK_INSTALLED=0\\nTSK_VERSION=\\n"; fi',
		`if command -v systemctl >/dev/null 2>&1; then`,
		`  systemctl --user is-active --quiet ${SERVICE_UNIT_NAME} 2>/dev/null && printf "TSK_SERVICE_ACTIVE=1\\n" || printf "TSK_SERVICE_ACTIVE=0\\n"`,
		`  systemctl --user is-enabled --quiet ${SERVICE_UNIT_NAME} 2>/dev/null && printf "TSK_SERVICE_ENABLED=1\\n" || printf "TSK_SERVICE_ENABLED=0\\n"`,
		'else printf "TSK_SERVICE_ACTIVE=0\\nTSK_SERVICE_ENABLED=0\\n"; fi',
		'if [ -f "$UNIT_PATH" ]; then',
		'  printf "TSK_NODE_ID=%s\\n" "$(sed -n \'s/.*--node-id[[:space:]]\\{1,\\}\\([^[:space:]\\\\]\\{1,\\}\\).*/\\1/p\' "$UNIT_PATH" | head -n 1 || true)"',
		'  printf "TSK_GATEWAY_URL=%s\\n" "$(sed -n \'s/.*--gateway-url[[:space:]]\\{1,\\}\\([^[:space:]\\\\]\\{1,\\}\\).*/\\1/p\' "$UNIT_PATH" | head -n 1 || true)"',
		"fi",
		'if [ -x "$BIN_PATH" ]; then printf "TSK_DOCTOR_START\\n"; "$BIN_PATH" doctor 2>&1 || true; printf "\\nTSK_DOCTOR_END\\n"; fi',
	].join("\n");
}

export function buildSshAgentStatusScript(): string {
	return `set -u\n${buildProbeSnippet()}`;
}

function buildAgentCliFlags(params: {
	readonly allowShellExec?: boolean;
	readonly gatewayUrl: string;
	readonly insecureTls?: boolean;
	readonly nodeId: string;
	readonly nodeName?: string;
	readonly targetId: string;
}): string {
	const parts = [
		`--gateway-url ${posixQuote(params.gatewayUrl)}`,
		`--node-id ${posixQuote(params.nodeId)}`,
		`--target-id ${posixQuote(params.targetId)}`,
	];
	if (params.nodeName !== undefined && params.nodeName.trim().length > 0) {
		parts.push(`--node-name ${posixQuote(params.nodeName.trim())}`);
	}
	if (params.allowShellExec !== false) parts.push("--allow-shell-exec");
	if (params.insecureTls === true) parts.push("--insecure-skip-tls-verify");
	return parts.join(" ");
}

function emitServiceStartOrRestartBlock(options: {
	readonly detailNohup: string;
	readonly detailSystemd: string;
	readonly enableLinger: boolean;
	readonly flags: string;
	readonly indent: string;
	readonly sourceAgentEnvBeforeNohup: boolean;
}): string[] {
	const { detailNohup, detailSystemd, enableLinger, flags, indent, sourceAgentEnvBeforeNohup } =
		options;
	const nohupLines = [
		'mkdir -p "$HOME/.local/state"',
		`pkill -x ${AGENT_PROCESS_NAME} >/dev/null 2>&1 || true`,
		...(sourceAgentEnvBeforeNohup
			? ["set -a", '[ -f "$AGENT_ENV" ] && . "$AGENT_ENV"', "set +a"]
			: []),
		`nohup "$BIN_PATH" ${flags} >"$HOME/.local/state/${AGENT_BINARY_NAME}.log" 2>&1 </dev/null &`,
		`TSK_DETAIL="${detailNohup}"`,
	];
	return [
		// Restart rather than `enable --now` so re-running install replaces an already-running agent/token.
		`${indent}if command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload >/dev/null 2>&1 && systemctl --user enable ${SERVICE_UNIT_NAME} >/dev/null 2>&1; then`,
		`${indent}  systemctl --user stop ${SERVICE_UNIT_NAME} >/dev/null 2>&1 || true`,
		`${indent}  pkill -x ${AGENT_PROCESS_NAME} >/dev/null 2>&1 || true`,
		`${indent}  if systemctl --user restart ${SERVICE_UNIT_NAME} >/dev/null 2>&1; then`,
		...(enableLinger
			? [
					`${indent}    command -v loginctl >/dev/null 2>&1 && loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true`,
				]
			: []),
		`${indent}    TSK_DETAIL="${detailSystemd}"`,
		`${indent}  else`,
		...nohupLines.map((line) => `${indent}    ${line}`),
		`${indent}  fi`,
		`${indent}else`,
		...nohupLines.map((line) => `${indent}  ${line}`),
		`${indent}fi`,
	];
}

export function buildSshAgentInstallScript(params: SshAgentInstallScriptParams): string {
	const releaseTag = resolveReleaseTag(params.releaseVersion);
	const customBaseUrl =
		params.downloadBaseUrl !== undefined && params.downloadBaseUrl.trim().length > 0
			? params.downloadBaseUrl.trim().replace(/\/+$/u, "")
			: undefined;
	const useVersionedArchive = !(customBaseUrl !== undefined && releaseTag === undefined);
	const hasToken =
		params.readAuthTokenFromStdin === true ||
		(params.authToken !== undefined && params.authToken.length > 0);
	const hasInstallConfig =
		params.gatewayUrl !== undefined && params.gatewayUrl.length > 0 && hasToken;
	const hasServiceRewriteConfig = params.gatewayUrl !== undefined && params.gatewayUrl.length > 0;
	const nodeId = params.nodeId ?? "linux-desktop";
	const targetId = params.targetId ?? "linux:display:0";

	const lines: string[] = [
		"set -eu",
		"umask 077",
		'RAW_ARCH="$(uname -m)"',
		'case "$RAW_ARCH" in',
		'  x86_64|amd64) ARCH="x86_64" ;;',
		'  aarch64|arm64) ARCH="aarch64" ;;',
		'  *) printf "TSK_DETAIL=unsupported_arch:%s\\n" "$RAW_ARCH"; exit 1 ;;',
		"esac",
		'TMP_DIR="$(mktemp -d)"',
		'cleanup() { rm -rf "$TMP_DIR"; }',
		"trap cleanup EXIT",
		`RELEASES_BASE=${posixQuote(DEFAULT_RELEASE_BASE)}`,
	];

	if (customBaseUrl !== undefined) {
		lines.push(`BASE_URL=${posixQuote(customBaseUrl)}`);
		if (releaseTag !== undefined) lines.push(`TAG=${posixQuote(releaseTag)}`);
	} else if (releaseTag !== undefined) {
		lines.push(`TAG=${posixQuote(releaseTag)}`, 'BASE_URL="$RELEASES_BASE/download/$TAG"');
	} else {
		lines.push(
			'LATEST_URL="$(curl -fsSLI -o /dev/null -w \'%{url_effective}\' "$RELEASES_BASE/latest" 2>/dev/null || true)"',
			'TAG="${LATEST_URL##*/}"',
			'case "$TAG" in v[0-9]*.[0-9]*.[0-9]*) ;; *) printf "TSK_DETAIL=latest_release_tag_unavailable\\n"; exit 1 ;; esac',
			'BASE_URL="$RELEASES_BASE/download/$TAG"',
		);
	}

	lines.push(
		useVersionedArchive
			? `ARCHIVE="${AGENT_BINARY_NAME}-\${TAG}-linux-\${ARCH}.tar.gz"`
			: `ARCHIVE="${AGENT_BINARY_NAME}-linux-\${ARCH}.tar.gz"`,
		'CHECKSUM="${ARCHIVE}.sha256"',
		'curl -fsSL -o "$TMP_DIR/$ARCHIVE" "$BASE_URL/$ARCHIVE" || { printf "TSK_DETAIL=download_failed:%s\\n" "$BASE_URL/$ARCHIVE"; exit 1; }',
		'curl -fsSL -o "$TMP_DIR/$CHECKSUM" "$BASE_URL/$CHECKSUM" || { printf "TSK_DETAIL=download_failed:%s\\n" "$BASE_URL/$CHECKSUM"; exit 1; }',
		'(cd "$TMP_DIR" && sha256sum -c "$CHECKSUM" >/dev/null)',
		`tar -C "$TMP_DIR" -xzf "$TMP_DIR/$ARCHIVE" ${AGENT_BINARY_NAME}`,
		'mkdir -p "$HOME/.local/bin"',
		`BIN_PATH="$HOME/.local/bin/${AGENT_BINARY_NAME}"`,
		'STAGE_BIN="${BIN_PATH}.tmp.$$"',
		`cp "$TMP_DIR/${AGENT_BINARY_NAME}" "$STAGE_BIN" && chmod 0755 "$STAGE_BIN" && mv -f "$STAGE_BIN" "$BIN_PATH"`,
		`UNIT_PATH="$HOME/.config/systemd/user/${SERVICE_UNIT_NAME}"`,
		'LEGACY_ENV="$HOME/.config/systemd/user/tsukaima-device-agent.env"',
		'AGENT_ENV="$HOME/.config/tsukaima-agent/env"',
		'TSK_DETAIL=""',
	);

	const emitInstallBlock = (indent: string): string[] => {
		if (!hasInstallConfig || params.gatewayUrl === undefined) {
			return [`${indent}TSK_DETAIL="binary_installed_without_service_config"`];
		}
		const flags = buildAgentCliFlags({
			...(params.allowShellExec === undefined ? {} : { allowShellExec: params.allowShellExec }),
			gatewayUrl: params.gatewayUrl,
			...(params.insecureTls === undefined ? {} : { insecureTls: params.insecureTls }),
			nodeId,
			...(params.nodeName === undefined ? {} : { nodeName: params.nodeName }),
			targetId,
		});
		const tokenWrite =
			params.readAuthTokenFromStdin === true
				? [
						`${indent}IFS= read -r TSK_STDIN_TOKEN || true`,
						`${indent}printf 'TSUKAIMA_AUTH_TOKEN=%s\\n' "$TSK_STDIN_TOKEN" > "$TMP_ENV"`,
					]
				: [
						`${indent}printf 'TSUKAIMA_AUTH_TOKEN=%s\\n' ${posixQuote(params.authToken ?? "")} > "$TMP_ENV"`,
					];
		return [
			`${indent}TMP_ENV="$TMP_DIR/agent.env"`,
			...tokenWrite,
			`${indent}chmod 0600 "$TMP_ENV"`,
			`${indent}set -a; . "$TMP_ENV"; set +a`,
			`${indent}"$BIN_PATH" install-service ${flags} --binary-path "$BIN_PATH" >/dev/null`,
			`${indent}chmod 0600 "$AGENT_ENV" 2>/dev/null || true`,
			...emitServiceStartOrRestartBlock({
				detailNohup: "installed_nohup_fallback",
				detailSystemd: "installed_systemd",
				enableLinger: true,
				flags,
				indent,
				sourceAgentEnvBeforeNohup: false,
			}),
		];
	};

	if (params.mode === "upgrade") {
		const upgradeBlock = [
			'if [ -f "$UNIT_PATH" ]; then',
			"  # Preserve existing ~/.config/systemd/user/tsukaima-device-agent.env and ~/.config/tsukaima-agent/env",
			'  [ -f "$LEGACY_ENV" ] && chmod 0600 "$LEGACY_ENV" 2>/dev/null || true',
			'  [ -f "$AGENT_ENV" ] && chmod 0600 "$AGENT_ENV" 2>/dev/null || true',
		];
		if (hasServiceRewriteConfig && params.gatewayUrl !== undefined) {
			const flags = buildAgentCliFlags({
				...(params.allowShellExec === undefined ? {} : { allowShellExec: params.allowShellExec }),
				gatewayUrl: params.gatewayUrl,
				...(params.insecureTls === undefined ? {} : { insecureTls: params.insecureTls }),
				nodeId,
				...(params.nodeName === undefined ? {} : { nodeName: params.nodeName }),
				targetId,
			});
			upgradeBlock.push(
				`  "$BIN_PATH" install-service ${flags} --binary-path "$BIN_PATH" >/dev/null`,
				'  chmod 0600 "$AGENT_ENV" 2>/dev/null || true',
				...emitServiceStartOrRestartBlock({
					detailNohup: "upgraded_nohup_fallback",
					detailSystemd: "upgraded_systemd",
					enableLinger: false,
					flags,
					indent: "  ",
					sourceAgentEnvBeforeNohup: true,
				}),
			);
		} else {
			upgradeBlock.push(
				`  if command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload >/dev/null 2>&1 && systemctl --user restart ${SERVICE_UNIT_NAME} >/dev/null 2>&1; then`,
				'    TSK_DETAIL="upgraded_systemd"',
				'  else TSK_DETAIL="upgraded_binary_systemd_unavailable"; fi',
			);
		}
		lines.push(...upgradeBlock, "else", ...emitInstallBlock("  "), "fi");
	} else {
		lines.push(...emitInstallBlock(""));
	}

	lines.push('printf "TSK_DETAIL=%s\\n" "$TSK_DETAIL"', buildProbeSnippet());
	return lines.join("\n");
}

export function buildSshAgentUninstallScript(): string {
	return [
		"set -u",
		`BIN_PATH="$HOME/.local/bin/${AGENT_BINARY_NAME}"`,
		`UNIT_PATH="$HOME/.config/systemd/user/${SERVICE_UNIT_NAME}"`,
		`command -v systemctl >/dev/null 2>&1 && systemctl --user disable --now ${SERVICE_UNIT_NAME} >/dev/null 2>&1 || true`,
		'[ -x "$BIN_PATH" ] && "$BIN_PATH" uninstall-service >/dev/null 2>&1 || true',
		'rm -f "$UNIT_PATH"',
		"command -v systemctl >/dev/null 2>&1 && systemctl --user daemon-reload >/dev/null 2>&1 || true",
		`pkill -x ${AGENT_PROCESS_NAME} >/dev/null 2>&1 || true`,
		'rm -f "$BIN_PATH"',
		'printf "TSK_DETAIL=uninstalled\\n"',
		buildProbeSnippet(),
	].join("\n");
}

function normalizeVersionLine(raw: string): string | undefined {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return undefined;
	const match = /v?(\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?)/u.exec(trimmed);
	return match?.[1] ?? trimmed.slice(0, 64);
}

export function parseSshAgentProbeOutput(stdout: string): SshAgentProbeResult {
	let arch: string | undefined;
	let binaryPath: string | undefined;
	let detail: string | undefined;
	let gatewayUrl: string | undefined;
	let installed = false;
	let nodeId: string | undefined;
	let serviceActive = false;
	let serviceEnabled = false;
	let version: string | undefined;
	let inDoctor = false;
	const doctorLines: string[] = [];

	for (const rawLine of stdout.split(/\r?\n/u)) {
		const line = rawLine.trimEnd();
		if (line === "TSK_DOCTOR_START") {
			inDoctor = true;
			continue;
		}
		if (line === "TSK_DOCTOR_END") {
			inDoctor = false;
			continue;
		}
		if (inDoctor) {
			doctorLines.push(line);
			continue;
		}
		const eq = line.indexOf("=");
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim();
		const value = line.slice(eq + 1).trim();
		if (key === "TSK_ARCH" && value.length > 0) arch = value;
		else if (key === "TSK_BINARY_PATH" && value.length > 0) binaryPath = value;
		else if (key === "TSK_INSTALLED") installed = value === "1" || value.toLowerCase() === "true";
		else if (key === "TSK_VERSION") version = normalizeVersionLine(value);
		else if (key === "TSK_SERVICE_ACTIVE")
			serviceActive = value === "1" || value.toLowerCase() === "true";
		else if (key === "TSK_SERVICE_ENABLED")
			serviceEnabled = value === "1" || value.toLowerCase() === "true";
		else if (key === "TSK_NODE_ID" && value.length > 0) nodeId = value;
		else if (key === "TSK_GATEWAY_URL" && value.length > 0) gatewayUrl = value;
		else if (key === "TSK_DETAIL" && value.length > 0) detail = value;
	}

	const doctorOutput = doctorLines.join("\n").trim();
	return {
		...(arch === undefined ? {} : { arch }),
		...(binaryPath === undefined ? {} : { binaryPath }),
		...(detail === undefined ? {} : { detail }),
		...(doctorOutput.length === 0 ? {} : { doctorOutput: doctorOutput.slice(0, 4_000) }),
		...(gatewayUrl === undefined ? {} : { gatewayUrl }),
		installed,
		...(nodeId === undefined ? {} : { nodeId }),
		serviceActive,
		serviceEnabled,
		...(version === undefined ? {} : { version }),
	};
}

function sanitizeNodeId(raw: string): string {
	const cleaned = raw.replace(/[^A-Za-z0-9._:-]+/gu, "-").slice(0, 96);
	return cleaned.length > 0 ? cleaned : "linux-agent";
}

function resolveDefaultGatewayUrl(
	context: Pick<PluginContext, "ingress">,
	gateway: Pick<DeviceGatewayService, "snapshot">,
): string | undefined {
	const ingress = context.ingress as
		| (NonNullable<PluginContext["ingress"]> & {
				readonly getPluginWebSocketUrl?: (subpath?: string) => string;
		  })
		| undefined;
	if (typeof ingress?.getPluginWebSocketUrl === "function") {
		return ingress.getPluginWebSocketUrl(DEVICE_NODE_INGRESS_SUBPATH);
	}
	if (typeof ingress?.wsUrl === "function") {
		return ingress.wsUrl(DEVICE_NODE_INGRESS_SUBPATH);
	}
	return gateway.snapshot().listenEndpoint ?? undefined;
}

export interface ExecuteSshAgentManageOptions {
	readonly context: Pick<PluginContext, "ingress">;
	readonly gateway: Pick<DeviceGatewayService, "snapshot">;
	readonly hostId: string;
	readonly hostLabel?: string | undefined;
	readonly rawInput: unknown;
	readonly sshRunner: Pick<SshCommandRunner, "bareHost" | "endpoint" | "execShell">;
}

export async function executeSshAgentManage(
	options: ExecuteSshAgentManageOptions,
): Promise<DeviceSshAgentManageResult> {
	const input = deviceSshAgentManageRequestSchema.parse(options.rawInput);
	const defaultNodeId = sanitizeNodeId(input.nodeId ?? `linux-agent:${options.hostId}`);
	const resolvedGatewayUrl =
		input.gatewayUrl ?? resolveDefaultGatewayUrl(options.context, options.gateway);
	const agentTargetId = nativeAgentTargetId(options.hostId);

	let script: string;
	let stdinPayload: string | undefined;
	let timeoutMs = 30_000;

	if (input.action === "status") {
		script = buildSshAgentStatusScript();
		timeoutMs = 25_000;
	} else if (input.action === "uninstall") {
		script = buildSshAgentUninstallScript();
	} else if (input.action === "install") {
		if (resolvedGatewayUrl === undefined) {
			throw new Error("gatewayUrl is required when host WebSocket ingress is unavailable");
		}
		if (options.context.ingress === undefined) {
			throw new Error("Host ingress token registry is unavailable");
		}
		const minted = await options.context.ingress.issueToken({
			name: `linux-agent:${options.hostId}`,
		});
		stdinPayload = `${minted.secret}\n`;
		script = buildSshAgentInstallScript({
			allowShellExec: input.allowShellExec,
			...(input.downloadBaseUrl === undefined ? {} : { downloadBaseUrl: input.downloadBaseUrl }),
			gatewayUrl: resolvedGatewayUrl,
			mode: "install",
			nodeId: defaultNodeId,
			...(options.hostLabel === undefined ? {} : { nodeName: options.hostLabel }),
			readAuthTokenFromStdin: true,
			...(input.releaseVersion === undefined ? {} : { releaseVersion: input.releaseVersion }),
			targetId: agentTargetId,
		});
		timeoutMs = 120_000;
	} else {
		script = buildSshAgentInstallScript({
			allowShellExec: input.allowShellExec,
			...(input.downloadBaseUrl === undefined ? {} : { downloadBaseUrl: input.downloadBaseUrl }),
			...(resolvedGatewayUrl === undefined ? {} : { gatewayUrl: resolvedGatewayUrl }),
			mode: "upgrade",
			nodeId: defaultNodeId,
			...(options.hostLabel === undefined ? {} : { nodeName: options.hostLabel }),
			...(input.releaseVersion === undefined ? {} : { releaseVersion: input.releaseVersion }),
			targetId: agentTargetId,
		});
		timeoutMs = 120_000;
	}

	const execRes = await options.sshRunner.execShell({
		command: script,
		...(stdinPayload === undefined ? {} : { stdin: stdinPayload }),
		targetId: input.targetId,
		timeoutMs,
	});
	const probe = parseSshAgentProbeOutput(execRes.stdout);
	const effectiveNodeId =
		probe.nodeId ?? (input.action === "uninstall" ? undefined : defaultNodeId);
	const effectiveGatewayUrl =
		probe.gatewayUrl ?? (input.action === "uninstall" ? undefined : resolvedGatewayUrl);
	const connectedNodeOnline = options.gateway
		.snapshot()
		.nodes.some(
			(node) =>
				node.builtin !== true &&
				((effectiveNodeId !== undefined && node.nodeId === effectiveNodeId) ||
					node.targets.some((t) => t.targetId === agentTargetId)),
		);
	const errorDetail =
		!execRes.ok && execRes.stderr.trim().length > 0
			? execRes.stderr.trim().slice(0, 400)
			: undefined;
	const detail = probe.detail ?? errorDetail;

	return deviceSshAgentManageResultSchema.parse({
		action: input.action,
		...(probe.arch === undefined ? {} : { arch: probe.arch }),
		...(probe.binaryPath === undefined ? {} : { binaryPath: probe.binaryPath }),
		connectedNodeOnline,
		...(detail === undefined ? {} : { detail }),
		...(probe.doctorOutput === undefined ? {} : { doctorOutput: probe.doctorOutput }),
		...(effectiveGatewayUrl === undefined ? {} : { gatewayUrl: effectiveGatewayUrl }),
		installed: probe.installed,
		...(effectiveNodeId === undefined ? {} : { nodeId: effectiveNodeId }),
		ok: execRes.ok,
		serviceActive: probe.serviceActive,
		serviceEnabled: probe.serviceEnabled,
		targetId: agentTargetId,
		...(probe.version === undefined ? {} : { version: probe.version }),
	});
}
