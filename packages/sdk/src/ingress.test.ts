import { describe, expect, test } from "bun:test";
import { createPluginContext } from "./bridges.ts";
import {
	LocalIngressBridge,
	normalizeIngressSubpath,
	pluginIngressHttpPath,
	pluginIngressWsPath,
} from "./ingress.ts";

describe("PluginIngressRegistry & LocalIngressBridge", () => {
	test("normalizes subpaths and derives canonical HTTP/WS URLs", () => {
		expect(normalizeIngressSubpath(undefined)).toBe("/");
		expect(normalizeIngressSubpath("")).toBe("/");
		expect(normalizeIngressSubpath("node/v1/")).toBe("/node/v1");
		expect(() => normalizeIngressSubpath("/../secret")).toThrow();
		expect(() => normalizeIngressSubpath("/node?token=1")).toThrow();
		expect(() => normalizeIngressSubpath("/node//double")).toThrow();

		expect(pluginIngressHttpPath("device-control", "/health")).toBe(
			"/api/plugins/device-control/health",
		);
		expect(pluginIngressWsPath("device-control", "/node")).toBe("/ws/plugins/device-control/node");

		const bridge = new LocalIngressBridge({
			baseUrl: "https://bot.example.com/",
			grantedPermissions: ["ingress.*"],
			pluginId: "device-control",
		});
		expect(bridge.httpUrl("/health")).toBe(
			"https://bot.example.com/api/plugins/device-control/health",
		);
		expect(bridge.wsUrl("/node")).toBe("wss://bot.example.com/ws/plugins/device-control/node");
	});

	test("enforces ingress.http, ingress.ws, ingress.public, and scope isolation", () => {
		const wsOnly = new LocalIngressBridge({
			grantedPermissions: ["ingress.ws"],
			pluginId: "device-control",
		});
		expect(() =>
			wsOnly.registerHttp("/health", {
				auth: { mode: "admin" },
				handler: () => new Response("ok"),
			}),
		).toThrow(/ingress\.http/u);

		expect(() =>
			wsOnly.registerWebSocket("/public-feed", {
				auth: { mode: "public" },
				message: () => {},
			}),
		).toThrow(/ingress\.public/u);

		expect(() =>
			wsOnly.registerWebSocket("/spoof", {
				auth: { mode: "scoped", scope: "ingress:mcp" },
				message: () => {},
			}),
		).toThrow(/foreign ingress scope/u);

		const dispose = wsOnly.registerWebSocket("/node", {
			auth: { mode: "scoped" },
			message: () => {},
		});
		expect(wsOnly.matchWebSocket("/node")?.resolvedScope).toBe("ingress:device-control");
		expect(() =>
			wsOnly.registerWebSocket("/node", {
				auth: { mode: "scoped" },
				message: () => {},
			}),
		).toThrow(/already registered/u);
		dispose();
		expect(wsOnly.matchWebSocket("/node")).toBeUndefined();
	});

	test("wires context.ingress when ingress permissions are granted and issues plugin-scoped tokens", async () => {
		const withoutPerm = createPluginContext({
			grantedPermissions: ["storage.read"],
			pluginId: "plain",
		});
		expect(withoutPerm.ingress).toBeUndefined();

		const withPerm = createPluginContext({
			grantedPermissions: ["ingress.ws", "ingress.tokens"],
			pluginId: "device-control",
		});
		expect(withPerm.ingress).toBeDefined();
		const created = await withPerm.ingress!.issueToken({
			expiresInDays: 30,
			name: "Gaming PC",
		});
		expect(created.secret.startsWith("tsk_m_")).toBe(true);
		expect(created.token.scopes).toEqual(["ingress:device-control"]);

		const listed = await withPerm.ingress!.listTokens();
		expect(listed).toHaveLength(1);
		expect(await withPerm.ingress!.revokeToken(created.token.id)).toBe(true);
		expect(await withPerm.ingress!.listTokens()).toHaveLength(0);
	});
});
