import { afterEach, describe, expect, test } from "bun:test";
import type { PluginIngressRegistry } from "@tsukaima/sdk";
import {
	DeviceAgentInstallIngress,
	type AgentInstallSignedPayload,
} from "./agent-install-ingress.ts";
import { DEVICE_AGENT_SCRIPT_INGRESS_SUBPATH } from "./manifest.ts";

interface TestIngress {
	readonly issuedNames: string[];
	readonly registry: PluginIngressRegistry;
	readonly route: () => {
		readonly handler: (request: Request) => Promise<Response>;
	};
}

function makeTestIngress(): TestIngress {
	const issuedNames: string[] = [];
	let route:
		| {
				readonly handler: (request: Request) => Promise<Response>;
		  }
		| undefined;
	const registry: PluginIngressRegistry = {
		defaultScope: "ingress:device-control",
		httpPath: () => `/api/plugins/device-control${DEVICE_AGENT_SCRIPT_INGRESS_SUBPATH}`,
		httpUrl: (subpath) =>
			`https://bot.example.com/api/plugins/device-control${subpath ?? DEVICE_AGENT_SCRIPT_INGRESS_SUBPATH}`,
		issueToken: async (input) => {
			issuedNames.push(input.name);
			return {
				secret: "tsk_m_minted_once_secret",
				token: {
					createdAtMs: 1,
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
		registerHttp: (_subpath, options) => {
			route = {
				handler: async (request) =>
					await options.handler(request, {
						pluginId: "device-control",
						principal: { actorId: "anonymous", kind: "anonymous", scopes: [] },
						subpath: DEVICE_AGENT_SCRIPT_INGRESS_SUBPATH,
					}),
			};
			return () => {
				route = undefined;
			};
		},
		registerWebSocket: () => () => undefined,
		revokeToken: async () => true,
		wsPath: () => "/ws/plugins/device-control/node",
		wsUrl: () => "wss://bot.example.com/ws/plugins/device-control/node",
	};
	return {
		issuedNames,
		registry,
		route: () => {
			if (route === undefined) throw new Error("route is not mounted");
			return route;
		},
	};
}

function makeIngress(options?: { readonly now?: () => number; readonly secret?: Uint8Array }) {
	const testIngress = makeTestIngress();
	const ingress = new DeviceAgentInstallIngress({
		gateway: {
			snapshot: () => ({
				enabled: true,
				listenEndpoint: "wss://bot.example.com/ws/plugins/device-control/node",
			}),
		},
		ingress: testIngress.registry,
		...(options?.now === undefined ? {} : { now: options.now }),
		...(options?.secret === undefined ? {} : { secret: options.secret }),
	});
	ingress.start();
	return { ingress, testIngress };
}

function tokenFromUrl(url: string): string {
	return new URL(url).searchParams.get("token") ?? "";
}

afterEach(() => {
	// Each test creates isolated in-memory state.
});

describe("DeviceAgentInstallIngress", () => {
	test("issues a signed curl command that mints a token only when the script is downloaded", async () => {
		const { ingress, testIngress } = makeIngress();
		try {
			const command = ingress.issue({
				allowShellExec: false,
				nodeId: "linux-agent:gaming-pc",
				nodeName: "Gaming PC",
				releaseVersion: "0.58.3",
				targetId: "linux:agent:gaming-pc",
			});
			expect(command.curlCommand).toStartWith("curl -fsSL ");
			expect(command.curlCommand).toEndWith(" | sh");
			expect(command.wgetCommand).toStartWith("wget -qO- ");
			expect(command.url).not.toContain("tsk_m_");
			expect(command.nodeId).toBe("linux-agent:gaming-pc");
			expect(command.targetId).toBe("linux:agent:gaming-pc");

			const payload = ingress.verifyToken(tokenFromUrl(command.url)) as AgentInstallSignedPayload;
			expect(payload.nodeId).toBe("linux-agent:gaming-pc");
			expect(payload.targetId).toBe("linux:agent:gaming-pc");
			expect(payload.allowShellExec).toBe(false);
			expect(payload.releaseVersion).toBe("v0.58.3");
			expect(testIngress.issuedNames).toHaveLength(0);

			const handler = testIngress.route().handler;
			const head = await handler(new Request(command.url, { method: "HEAD" }));
			expect(head.status).toBe(200);
			expect(head.headers.get("content-type")).toContain("text/x-shellscript");
			expect(testIngress.issuedNames).toHaveLength(0);

			const response = await handler(new Request(command.url));
			expect(response.status).toBe(200);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("x-content-type-options")).toBe("nosniff");
			const script = await response.text();
			expect(script).toContain("tsk_m_minted_once_secret");
			expect(script).toContain("--node-id linux-agent:gaming-pc");
			expect(script).toContain("--target-id linux:agent:gaming-pc");
			expect(script).toContain("--node-name 'Gaming PC'");
			expect(script).not.toContain("--allow-shell-exec");
			expect(script).toContain("TAG=v0.58.3");
			expect(testIngress.issuedNames).toEqual(["linux-agent:gaming-pc"]);

			const replay = await handler(new Request(command.url));
			expect(replay.status).toBe(410);
		} finally {
			ingress.stop();
		}
	});

	test("rejects tampered, expired, and invalid tokens", async () => {
		let nowMs = 1_000_000;
		const { ingress, testIngress } = makeIngress({ now: () => nowMs });
		try {
			const command = ingress.issue({ ttlSeconds: 1 });
			const token = tokenFromUrl(command.url);
			const [payloadPart, sigPart] = token.split(".");
			expect(payloadPart).toBeDefined();
			expect(sigPart).toBeDefined();
			const tampered = `${payloadPart}.${sigPart?.slice(0, -2)}zz`;
			const handler = testIngress.route().handler;

			expect((await handler(new Request(command.url.replace(token, tampered)))).status).toBe(403);
			expect(
				(
					await handler(
						new Request(
							"https://bot.example.com/api/plugins/device-control/device-agent.sh?token=not-a-token",
						),
					)
				).status,
			).toBe(403);

			nowMs += 2_000;
			expect((await handler(new Request(command.url))).status).toBe(403);
			expect(testIngress.issuedNames).toHaveLength(0);
		} finally {
			ingress.stop();
		}
	});

	test("defaults node/target IDs to an isolated native agent target", () => {
		const { ingress } = makeIngress();
		try {
			const command = ingress.issue();
			expect(command.nodeId).toBe("linux-agent:remote");
			expect(command.targetId).toBe("linux:agent:remote");
			const payload = ingress.verifyToken(tokenFromUrl(command.url));
			expect(payload?.gatewayUrl).toBe("wss://bot.example.com/ws/plugins/device-control/node");
		} finally {
			ingress.stop();
		}
	});

	test("insecureTls relaxes curl/wget and starts the agent with --insecure-skip-tls-verify", async () => {
		const { ingress, testIngress } = makeIngress();
		try {
			const strict = ingress.issue();
			expect(strict.curlCommand).toStartWith("curl -fsSL ");
			expect(strict.wgetCommand).not.toContain("--no-check-certificate");
			const strictScript = await (
				await testIngress.route().handler(new Request(strict.url))
			).text();
			expect(strictScript).not.toContain("--insecure-skip-tls-verify");

			const relaxed = ingress.issue({ insecureTls: true });
			expect(relaxed.curlCommand).toStartWith("curl -fsSLk ");
			expect(relaxed.wgetCommand).toStartWith("wget -qO- --no-check-certificate ");
			expect(ingress.verifyToken(tokenFromUrl(relaxed.url))?.insecureTls).toBe(true);
			const script = await (await testIngress.route().handler(new Request(relaxed.url))).text();
			expect(script).toContain("--insecure-skip-tls-verify");
			expect(script).toContain("wss://bot.example.com/ws/plugins/device-control/node");
		} finally {
			ingress.stop();
		}
	});
});
