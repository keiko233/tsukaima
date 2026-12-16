import { describe, expect, test } from "bun:test";
import {
	deriveSshHostId,
	deviceExecRequestSchema,
	deviceExecResultSchema,
	deviceSshAgentManageRequestSchema,
	deviceSshAgentManageResultSchema,
	parseSshEndpointParts,
	sshConnectInputSchema,
	sshEndpointSchema,
	sshHostStatusSchema,
	sshUsernameSchema,
	sshWaydroidActionInputSchema,
} from "./index.ts";

describe("device-control-ssh contracts", () => {
	test("normalizes IPv4, bracketed IPv6, and hostname SSH endpoints with default port 22", () => {
		expect(sshEndpointSchema.parse("192.0.2.40")).toBe("192.0.2.40:22");
		expect(sshEndpointSchema.parse(" 192.0.2.40:2222 ")).toBe("192.0.2.40:2222");
		expect(sshEndpointSchema.parse("example.test")).toBe("example.test:22");
		expect(sshEndpointSchema.parse("[fe80::1%eth0]")).toBe("[fe80::1%eth0]:22");
		expect(sshEndpointSchema.parse("[::1]:2200")).toBe("[::1]:2200");
		expect(parseSshEndpointParts("[::1]:2200")).toEqual({
			bareHost: "::1",
			host: "[::1]",
			normalized: "[::1]:2200",
			port: 2200,
		});
	});

	test("rejects CLI flag injection, user@host ambiguity, shell metacharacters, and invalid usernames", () => {
		for (const badEndpoint of [
			"",
			"-oProxyCommand=id",
			"alice@example.test:22",
			"192.0.2.40:0",
			"192.0.2.40:70000",
			"192.0.2.40;id",
			"host name:22",
			"::1:22",
		]) {
			expect(sshEndpointSchema.safeParse(badEndpoint).success).toBe(false);
		}
		for (const badUser of ["", "-oProxyCommand=sh", "root;id", "user name", "root@host"]) {
			expect(sshUsernameSchema.safeParse(badUser).success).toBe(false);
		}
		expect(sshUsernameSchema.parse("test-user")).toBe("test-user");
		expect(deriveSshHostId("192.0.2.40:2222", "test-user")).toBe("test-user-192.0.2.40-2222");
		expect(deriveSshHostId("[fe80::1%eth0]:22", "spark")).toBe("spark-fe80-1-eth0");
	});

	test("validates SSH connect, Waydroid orchestration, host status, and device_exec payloads", () => {
		const connectInput = sshConnectInputSchema.parse({
			endpoint: "198.51.100.12",
			label: "Example Waydroid Host",
			username: "test-user",
		});
		expect(connectInput.endpoint).toBe("198.51.100.12:22");
		expect(connectInput.discoverWaydroid).toBe(true);
		expect(connectInput.hostKeyPolicy).toBe("accept-new");
		expect(connectInput.remember).toBe(true);

		const waydroidAction = sshWaydroidActionInputSchema.parse({
			action: "start_headless",
			hostId: "Example-Host-01",
		});
		expect(waydroidAction.hostId).toBe("example-host-01");

		const execReq = deviceExecRequestSchema.parse({
			command: "waydroid status",
			env: { WAYLAND_DISPLAY: "wayland-0" },
			targetId: "linux:example-host-01",
		});
		expect(execReq.timeoutMs).toBe(15_000);
		expect(execReq.background).toBe(false);
		expect(
			deviceExecRequestSchema.safeParse({
				command: "id",
				env: { "BAD-KEY": "1" },
				targetId: "linux:example-host-01",
			}).success,
		).toBe(false);

		const execRes = deviceExecResultSchema.parse({
			durationMs: 18,
			exitCode: 0,
			ok: true,
			stderr: "",
			stdout: "Session:\tRUNNING\n",
			targetId: "linux:example-host-01",
		});
		expect(execRes.ok).toBe(true);

		const status = sshHostStatusSchema.parse({
			allowRemoteShell: true,
			available: true,
			enabled: true,
			hosts: [
				{
					addedAtMs: 1_700_000_000_000,
					androidTargets: ["android:example-host-01:192.168.240.112:5555"],
					connected: true,
					desktopDisplay: "wayland-0",
					desktopSession: "wayland",
					discoverWaydroid: true,
					endpoint: "198.51.100.12:22",
					hostId: "example-host-01",
					hostKeyPolicy: "accept-new",
					linuxTargetId: "linux:example-host-01",
					remoteHostname: "example-host",
					saved: true,
					state: "connected",
					username: "test-user",
					waydroid: {
						adbConnected: true,
						adbSerial: "192.168.240.112:5555",
						available: true,
						containerIp: "192.168.240.112",
						sessionState: "running",
					},
				},
			],
			keyDir: "/data/device-control/ssh",
			keyPersisted: true,
			knownHostsPath: "/data/device-control/ssh/known_hosts",
			publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest tsukaima-device-control",
			sshVersion: "OpenSSH_9.2p1",
		});
		expect(status.hosts[0]?.waydroid?.sessionState).toBe("running");
	});

	test("validates SSH native Linux agent manage request and result schemas", () => {
		const req = deviceSshAgentManageRequestSchema.parse({
			action: "install",
			gatewayUrl: "wss://bot.example.com/ws/plugins/device-control/node",
			nodeId: "linux-agent:workstation_1",
			releaseVersion: "v0.56.0-rc.1",
			targetId: "linux:example-host-01",
		});
		expect(req.allowShellExec).toBe(true);
		expect(req.releaseVersion).toBe("v0.56.0-rc.1");

		expect(
			deviceSshAgentManageRequestSchema.safeParse({
				action: "install",
				releaseVersion: "v1.0.0;rm -rf /",
				targetId: "linux:example-host-01",
			}).success,
		).toBe(false);
		expect(
			deviceSshAgentManageRequestSchema.safeParse({
				action: "install",
				nodeId: "bad node id",
				targetId: "linux:example-host-01",
			}).success,
		).toBe(false);

		const res = deviceSshAgentManageResultSchema.parse({
			action: "status",
			arch: "x86_64",
			binaryPath: "/home/spark/.local/bin/tsukaima-device-agent",
			connectedNodeOnline: true,
			doctorOutput: "capture: ok",
			gatewayUrl: "wss://bot.example.com/ws/plugins/device-control/node",
			installed: true,
			nodeId: "linux-agent:example-host-01",
			ok: true,
			serviceActive: true,
			serviceEnabled: true,
			targetId: "linux:example-host-01",
			version: "0.56.0",
		});
		expect(res.connectedNodeOnline).toBe(true);
		expect(res.version).toBe("0.56.0");
	});
});
