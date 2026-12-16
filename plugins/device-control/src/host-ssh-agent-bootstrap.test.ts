import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceExecResult } from "@tsukaima/contracts";
import type { DeviceControlSnapshot } from "./config.ts";
import {
	buildSshAgentInstallScript,
	buildSshAgentStatusScript,
	buildSshAgentUninstallScript,
	executeSshAgentManage,
	parseSshAgentProbeOutput,
	posixQuote,
	resolveSshAgentHostId,
} from "./host-ssh-agent-bootstrap.ts";

function makeExecResult(stdout: string, overrides?: Partial<DeviceExecResult>): DeviceExecResult {
	return {
		durationMs: 12,
		exitCode: 0,
		ok: true,
		stderr: "",
		stdout,
		targetId: "linux:lab-01",
		...overrides,
	};
}

function makeSnapshot(nodes: DeviceControlSnapshot["nodes"] = []): DeviceControlSnapshot {
	return {
		activeAutopilots: 0,
		allowRemoteShell: true,
		enabled: true,
		events: [],
		hostAdbEnabled: false,
		hostSshEnabled: true,
		httpHealthEndpoint: "https://bot.example.com/api/plugins/device-control/health",
		ingressScope: "ingress:device-control",
		listenEndpoint: "wss://bot.example.com/ws/plugins/device-control/node",
		listening: true,
		nodes,
		watchers: [],
	};
}

describe("host-ssh-agent-bootstrap", () => {
	test("posixQuote safely quotes special shell characters and leaves clean tokens intact", () => {
		expect(posixQuote("plain-token_1.0")).toBe("plain-token_1.0");
		expect(posixQuote("")).toBe("''");
		expect(posixQuote("My Linux's PC; rm -rf /")).toBe("'My Linux'\\''s PC; rm -rf /'");
	});

	test("buildSshAgentStatusScript probes arch, version, systemd user service, and doctor", () => {
		const script = buildSshAgentStatusScript();
		expect(script).toContain("uname -m");
		expect(script).toContain("$HOME/.local/bin/tsukaima-device-agent");
		expect(script).toContain("--version");
		expect(script).toContain("systemctl --user is-active --quiet tsukaima-device-agent.service");
		expect(script).toContain("systemctl --user is-enabled --quiet tsukaima-device-agent.service");
		expect(script).toContain('"$BIN_PATH" doctor');
		expect(script).toContain("TSK_DOCTOR_START");
		expect(script).toContain("TSK_DOCTOR_END");
	});

	test("buildSshAgentInstallScript supports install with SHA256 check, 0600 env file, no CLI token leak, and nohup fallback", () => {
		const script = buildSshAgentInstallScript({
			allowShellExec: true,
			authToken: "tsk_m_supersecret'token",
			gatewayUrl: "wss://gw.example.com/ws/plugins/device-control/node",
			mode: "install",
			nodeId: "linux-agent:box1",
			nodeName: "Keiko's Linux Box",
			releaseVersion: "0.56.0",
			targetId: "linux:box1",
		});

		expect(script).toContain("RELEASES_BASE=https://github.com/keiko233/tsukaima/releases");
		expect(script).toContain("TAG=v0.56.0");
		expect(script).toContain('BASE_URL="$RELEASES_BASE/download/$TAG"');
		expect(script).toContain('ARCHIVE="tsukaima-device-agent-${TAG}-linux-${ARCH}.tar.gz"');
		expect(script).toContain('sha256sum -c "$CHECKSUM"');
		expect(script).toContain('chmod 0755 "$STAGE_BIN" && mv -f "$STAGE_BIN" "$BIN_PATH"');
		expect(script).toContain("umask 077");
		expect(script).toContain('chmod 0600 "$TMP_ENV"');
		expect(script).toContain("'Keiko'\\''s Linux Box'");
		expect(script).toContain("--allow-shell-exec");
		expect(script).not.toContain("--auth-token");
		expect(script).toContain("systemctl --user enable tsukaima-device-agent.service");
		expect(script).toContain("systemctl --user stop tsukaima-device-agent.service");
		expect(script).toContain("systemctl --user restart tsukaima-device-agent.service");
		expect(script).not.toContain("systemctl --user enable --now tsukaima-device-agent.service");
		expect(script).toContain("loginctl enable-linger");
		expect(script).toContain('nohup "$BIN_PATH"');
		expect(script).toContain("pkill -x tsukaima-device");
		expect(script).toContain('TSK_DETAIL="installed_nohup_fallback"');
	});

	test("buildSshAgentInstallScript supports custom downloadBaseUrl and stdin token reading", () => {
		const script = buildSshAgentInstallScript({
			downloadBaseUrl: "https://mirror.example.com/releases/",
			gatewayUrl: "wss://gw.example.com/ws/plugins/device-control/node",
			mode: "install",
			readAuthTokenFromStdin: true,
		});
		expect(script).toContain("BASE_URL=https://mirror.example.com/releases");
		expect(script).toContain('ARCHIVE="tsukaima-device-agent-linux-${ARCH}.tar.gz"');
		expect(script).toContain("IFS= read -r TSK_STDIN_TOKEN");
	});

	test("buildSshAgentInstallScript rejects unsafe releaseVersion values", () => {
		expect(() =>
			buildSshAgentInstallScript({
				mode: "install",
				releaseVersion: "v1.0.0;rm -rf /",
			}),
		).toThrow("Invalid device agent releaseVersion");
	});

	test("buildSshAgentInstallScript upgrade mode preserves existing env and restarts systemd service", () => {
		const script = buildSshAgentInstallScript({
			allowShellExec: true,
			gatewayUrl: "wss://gw.example.com/ws/plugins/device-control/node",
			mode: "upgrade",
			nodeId: "linux-agent:lab-01",
			releaseVersion: "latest",
			targetId: "linux:agent:lab-01",
		});
		expect(script).toContain("RELEASES_BASE=https://github.com/keiko233/tsukaima/releases");
		expect(script).toContain('"$RELEASES_BASE/latest"');
		expect(script).toContain('TAG="${LATEST_URL##*/}"');
		expect(script).toContain('BASE_URL="$RELEASES_BASE/download/$TAG"');
		expect(script).toContain('ARCHIVE="tsukaima-device-agent-${TAG}-linux-${ARCH}.tar.gz"');
		expect(script).toContain('if [ -f "$UNIT_PATH" ]; then');
		expect(script).toContain("tsukaima-device-agent.env");
		expect(script).toContain('"$BIN_PATH" install-service');
		expect(script).toContain("--target-id linux:agent:lab-01");
		expect(script).toContain('[ -f "$AGENT_ENV" ] && . "$AGENT_ENV"');
		expect(script).toContain("pkill -x tsukaima-device");
		expect(script).toContain("systemctl --user restart tsukaima-device-agent.service");
		expect(script).toContain('TSK_DETAIL="upgraded_systemd"');
	});

	test("resolveSshAgentHostId accepts both built-in SSH and native agent target IDs", () => {
		expect(resolveSshAgentHostId({ targetId: "linux:lab-01" })).toBe("lab-01");
		expect(resolveSshAgentHostId({ targetId: "linux:agent:lab-01" })).toBe("lab-01");
		expect(resolveSshAgentHostId({ targetId: "" })).toBe("");
	});

	test("buildSshAgentUninstallScript disables service, runs uninstall-service, and removes binary", () => {
		const script = buildSshAgentUninstallScript();
		expect(script).toContain("systemctl --user disable --now tsukaima-device-agent.service");
		expect(script).toContain('"$BIN_PATH" uninstall-service');
		expect(script).toContain('rm -f "$BIN_PATH"');
		expect(script).toContain("pkill -x tsukaima-device");
		expect(script).toContain("TSK_DETAIL=uninstalled");
	});

	test("parseSshAgentProbeOutput parses KEY=VALUE lines and multiline doctor output", () => {
		const probe = parseSshAgentProbeOutput(
			[
				"TSK_DETAIL=installed_systemd",
				"TSK_ARCH=aarch64",
				"TSK_BINARY_PATH=/home/spark/.local/bin/tsukaima-device-agent",
				"TSK_INSTALLED=1",
				"TSK_VERSION=tsukaima-device-agent 0.56.2",
				"TSK_SERVICE_ACTIVE=1",
				"TSK_SERVICE_ENABLED=1",
				"TSK_NODE_ID=linux-agent:lab-01",
				"TSK_GATEWAY_URL=wss://bot.example.com/ws/plugins/device-control/node",
				"TSK_DOCTOR_START",
				"backend: wayland",
				"portal: ok",
				"TSK_DOCTOR_END",
			].join("\n"),
		);

		expect(probe).toEqual({
			arch: "aarch64",
			binaryPath: "/home/spark/.local/bin/tsukaima-device-agent",
			detail: "installed_systemd",
			doctorOutput: "backend: wayland\nportal: ok",
			gatewayUrl: "wss://bot.example.com/ws/plugins/device-control/node",
			installed: true,
			nodeId: "linux-agent:lab-01",
			serviceActive: true,
			serviceEnabled: true,
			version: "0.56.2",
		});

		const empty = parseSshAgentProbeOutput("TSK_ARCH=x86_64\nTSK_INSTALLED=0\nTSK_VERSION=\n");
		expect(empty.installed).toBe(false);
		expect(empty.serviceActive).toBe(false);
		expect(empty.version).toBeUndefined();
	});

	test("executeSshAgentManage mints scoped token on install, passes via stdin, and detects online native node", async () => {
		const issuedCalls: { name: string }[] = [];
		const execCalls: { command: string; stdin?: string }[] = [];

		const result = await executeSshAgentManage({
			context: {
				ingress: {
					defaultScope: "ingress:device-control",
					httpPath: () => "/api/plugins/device-control",
					httpUrl: () => "https://bot.example.com/api/plugins/device-control",
					issueToken: async (input) => {
						issuedCalls.push({ name: input.name });
						return {
							secret: "tsk_m_minted_secret_value",
							token: {
								createdAtMs: Date.now(),
								createdByPluginId: "device-control",
								expiresAtMs: null,
								id: "mtok_1",
								lastUsedAtMs: null,
								lastUsedIp: null,
								name: input.name,
								revokedAtMs: null,
								scopes: ["ingress:device-control"],
								tokenPrefix: "tsk_m_minted_",
								userId: "admin",
							},
						};
					},
					listTokens: async () => [],
					pluginId: "device-control",
					registerHttp: () => () => undefined,
					registerWebSocket: () => () => undefined,
					revokeToken: async () => true,
					wsPath: () => "/ws/plugins/device-control/node",
					wsUrl: (subpath) => `wss://bot.example.com/ws/plugins/device-control${subpath ?? ""}`,
				},
			},
			gateway: {
				snapshot: () =>
					makeSnapshot([
						{
							builtin: true,
							connectedAtMs: 1,
							lastHeartbeatMs: 2,
							nodeId: "host-ssh:lab-01",
							nodeName: "Built-in Linux SSH (lab-01)",
							targets: [],
							version: "0.56.0",
						},
						{
							builtin: false,
							connectedAtMs: 3,
							lastHeartbeatMs: 4,
							nodeId: "linux-agent:lab-01",
							nodeName: "Lab 01",
							targets: [],
							version: "0.56.0",
						},
					]),
			},
			hostId: "lab-01",
			hostLabel: "Lab 01",
			rawInput: {
				action: "install",
				targetId: "linux:lab-01",
			},
			sshRunner: {
				bareHost: "192.0.2.40",
				endpoint: "192.0.2.40:22",
				execShell: async (req) => {
					execCalls.push({
						command: req.command,
						...(req.stdin === undefined ? {} : { stdin: req.stdin }),
					});
					return makeExecResult(
						[
							"TSK_DETAIL=installed_systemd",
							"TSK_ARCH=x86_64",
							"TSK_BINARY_PATH=/home/spark/.local/bin/tsukaima-device-agent",
							"TSK_INSTALLED=1",
							"TSK_VERSION=tsukaima-device-agent 0.56.0",
							"TSK_SERVICE_ACTIVE=1",
							"TSK_SERVICE_ENABLED=1",
							"TSK_NODE_ID=linux-agent:lab-01",
							"TSK_GATEWAY_URL=wss://bot.example.com/ws/plugins/device-control/node",
							"TSK_DOCTOR_START",
							"ok",
							"TSK_DOCTOR_END",
						].join("\n"),
					);
				},
			},
		});

		expect(issuedCalls).toEqual([{ name: "linux-agent:lab-01" }]);
		expect(execCalls).toHaveLength(1);
		expect(execCalls[0]?.stdin).toBe("tsk_m_minted_secret_value\n");
		expect(execCalls[0]?.command).not.toContain("tsk_m_minted_secret_value");
		expect(execCalls[0]?.command).toContain("--target-id linux:agent:lab-01");
		expect(result.ok).toBe(true);
		expect(result.installed).toBe(true);
		expect(result.serviceActive).toBe(true);
		expect(result.serviceEnabled).toBe(true);
		expect(result.connectedNodeOnline).toBe(true);
		expect(result.version).toBe("0.56.0");
		expect(result.gatewayUrl).toBe("wss://bot.example.com/ws/plugins/device-control/node");
	});

	test("executeSshAgentManage upgrade & uninstall do not mint tokens and report accurate node status", async () => {
		let issueCount = 0;
		const upgradeCommands: string[] = [];
		const ingress = {
			defaultScope: "ingress:device-control",
			httpPath: () => "/api/plugins/device-control",
			httpUrl: () => "https://bot.example.com/api/plugins/device-control",
			issueToken: async () => {
				issueCount += 1;
				throw new Error("should not mint token");
			},
			listTokens: async () => [],
			pluginId: "device-control",
			registerHttp: () => () => undefined,
			registerWebSocket: () => () => undefined,
			revokeToken: async () => true,
			wsPath: () => "/ws/plugins/device-control/node",
			wsUrl: () => "wss://bot.example.com/ws/plugins/device-control/node",
		};

		const upgradeRes = await executeSshAgentManage({
			context: { ingress },
			gateway: { snapshot: () => makeSnapshot() },
			hostId: "lab-01",
			rawInput: { action: "upgrade", targetId: "linux:lab-01" },
			sshRunner: {
				bareHost: "192.0.2.40",
				endpoint: "192.0.2.40:22",
				execShell: async (request) => {
					upgradeCommands.push(request.command);
					return makeExecResult(
						[
							"TSK_DETAIL=upgraded_systemd",
							"TSK_ARCH=x86_64",
							"TSK_INSTALLED=1",
							"TSK_VERSION=0.57.0",
							"TSK_SERVICE_ACTIVE=1",
							"TSK_SERVICE_ENABLED=1",
						].join("\n"),
					);
				},
			},
		});
		expect(issueCount).toBe(0);
		expect(upgradeCommands[0]).toContain("--target-id linux:agent:lab-01");
		expect(upgradeCommands[0]).toContain('"$BIN_PATH" install-service');
		expect(upgradeRes.ok).toBe(true);
		expect(upgradeRes.version).toBe("0.57.0");
		expect(upgradeRes.connectedNodeOnline).toBe(false);

		const uninstallRes = await executeSshAgentManage({
			context: { ingress },
			gateway: { snapshot: () => makeSnapshot() },
			hostId: "lab-01",
			rawInput: { action: "uninstall", targetId: "linux:lab-01" },
			sshRunner: {
				bareHost: "192.0.2.40",
				endpoint: "192.0.2.40:22",
				execShell: async () =>
					makeExecResult(
						[
							"TSK_DETAIL=uninstalled",
							"TSK_ARCH=x86_64",
							"TSK_INSTALLED=0",
							"TSK_SERVICE_ACTIVE=0",
							"TSK_SERVICE_ENABLED=0",
						].join("\n"),
					),
			},
		});
		expect(uninstallRes.ok).toBe(true);
		expect(uninstallRes.installed).toBe(false);
		expect(uninstallRes.serviceActive).toBe(false);
		expect(uninstallRes.detail).toBe("uninstalled");
	});

	test("re-running install script restarts an already-running systemd agent with the new token", () => {
		const root = fs.mkdtempSync(join(tmpdir(), "tsk-agent-reinstall-"));
		const home = join(root, "home");
		const mockBin = join(root, "bin");
		const systemctlLog = join(root, "systemctl.log");
		const agentStateFile = join(root, "running.env");
		fs.mkdirSync(home, { recursive: true });
		fs.mkdirSync(mockBin, { recursive: true });
		fs.writeFileSync(agentStateFile, "OLD_TOKEN\n", "utf8");

		const writeStub = (name: string, body: string) => {
			const file = join(mockBin, name);
			fs.writeFileSync(file, `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
		};

		writeStub(
			"curl",
			`out=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi
  shift
done
: > "$out"`,
		);
		writeStub("sha256sum", "exit 0");
		writeStub(
			"tar",
			`dir=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-C" ]; then dir="$2"; shift 2; continue; fi
  shift
done
cat > "$dir/tsukaima-device-agent" <<'AGENT_EOF'
#!/bin/sh
case "\${1:-}" in
  --version) echo "tsukaima-device-agent 0.59.0" ;;
  doctor) echo "ok" ;;
  install-service)
    mkdir -p "$HOME/.config/systemd/user" "$HOME/.config/tsukaima-agent"
    printf 'TSUKAIMA_AUTH_TOKEN=%s\\n' "\${TSUKAIMA_AUTH_TOKEN:-}" > "$HOME/.config/tsukaima-agent/env"
    printf '[Service]\\nExecStart=%s\\n' "$HOME/.local/bin/tsukaima-device-agent" > "$HOME/.config/systemd/user/tsukaima-device-agent.service"
    ;;
esac
AGENT_EOF
chmod 0755 "$dir/tsukaima-device-agent"`,
		);
		writeStub("pkill", "exit 0");
		writeStub("loginctl", "exit 0");
		writeStub(
			"systemctl",
			`printf '%s\\n' "$*" >> ${JSON.stringify(systemctlLog)}
case "\${2:-}" in
  is-active|is-enabled) exit 0 ;;
  enable)
    for arg in "$@"; do
      if [ "$arg" = "--now" ]; then exit 99; fi
    done
    exit 0
    ;;
  restart)
    cat "$HOME/.config/tsukaima-agent/env" > ${JSON.stringify(agentStateFile)}
    exit 0
    ;;
esac
exit 0`,
		);

		try {
			const script = buildSshAgentInstallScript({
				authToken: "tsk_m_reissued_new_token",
				downloadBaseUrl: "https://mirror.example.com/releases",
				gatewayUrl: "wss://gw.example.com/ws/plugins/device-control/node",
				mode: "install",
				nodeId: "linux-agent:reinstall-test",
				targetId: "linux:agent:reinstall-test",
			});
			const run = spawnSync("sh", ["-s"], {
				encoding: "utf8",
				env: {
					HOME: home,
					PATH: `${mockBin}:/usr/bin:/bin`,
				},
				input: script,
			});
			expect(run.status).toBe(0);
			const probe = parseSshAgentProbeOutput(run.stdout);
			expect(probe.detail).toBe("installed_systemd");
			expect(probe.installed).toBe(true);
			expect(probe.version).toBe("0.59.0");
			expect(fs.readFileSync(agentStateFile, "utf8")).toContain(
				"TSUKAIMA_AUTH_TOKEN=tsk_m_reissued_new_token",
			);
			const calls = fs.readFileSync(systemctlLog, "utf8");
			expect(calls).toContain("--user enable tsukaima-device-agent.service");
			expect(calls).toContain("--user stop tsukaima-device-agent.service");
			expect(calls).toContain("--user restart tsukaima-device-agent.service");
			expect(calls).not.toContain("--now");
		} finally {
			fs.rmSync(root, { force: true, recursive: true });
		}
	});
});
