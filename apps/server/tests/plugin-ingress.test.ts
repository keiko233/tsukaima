import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MachineTokenCreated, MachineTokenSummary } from "@tsukaima/contracts";
import { pluginManifestSchema, type TsukaimaPlugin } from "@tsukaima/sdk";
import { createApp } from "../src/app.ts";
import { signIn } from "./test-auth.ts";

const directories: string[] = [];
const TEST_ADMIN = { password: "example-admin-password-1234", username: "admin" };

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

function createIngressTestPlugins(): readonly TsukaimaPlugin[] {
	const alphaPlugin: TsukaimaPlugin = {
		manifest: pluginManifestSchema.parse({
			apiVersion: "1",
			kind: "first-party",
			name: "alpha",
			permissions: ["ingress.http", "ingress.ws", "ingress.public", "ingress.tokens"],
			version: "0.49.0",
		}),
		setup(ctx) {
			const ingress = ctx.ingress;
			if (ingress === undefined) throw new Error("expected context.ingress on alpha");

			ingress.registerHttp("/public-hook", {
				auth: { mode: "public" },
				handler: (_req, info) =>
					Response.json({
						actor: info.principal.actorId,
						kind: info.principal.kind,
						wsUrl: ingress.wsUrl("/stream"),
					}),
				methods: ["GET"],
			});

			ingress.registerHttp("/admin-only", {
				auth: { mode: "admin" },
				handler: (_req, info) =>
					Response.json({
						actor: info.principal.actorId,
						kind: info.principal.kind,
					}),
				methods: ["GET"],
			});

			ingress.registerHttp("/scoped-ping", {
				auth: { mode: "scoped" },
				handler: (_req, info) =>
					Response.json({
						actor: info.principal.actorId,
						kind: info.principal.kind,
						scopes: info.principal.scopes,
					}),
				methods: ["POST"],
			});

			ingress.registerWebSocket<{ count: number }>("/stream", {
				auth: { mode: "scoped" },
				createInitialState: () => ({ count: 0 }),
				message(ws, data) {
					ws.state.count += 1;
					const text = typeof data === "string" ? data : new TextDecoder().decode(data);
					ws.send(
						JSON.stringify({
							actor: ws.principal.actorId,
							count: ws.state.count,
							echo: JSON.parse(text) as unknown,
							kind: ws.principal.kind,
						}),
					);
				},
				open(ws, principal) {
					ws.send(
						JSON.stringify({
							actor: principal.actorId,
							event: "welcome",
							kind: principal.kind,
						}),
					);
				},
			});
		},
	};

	const betaPlugin: TsukaimaPlugin = {
		manifest: pluginManifestSchema.parse({
			apiVersion: "1",
			kind: "first-party",
			name: "beta",
			permissions: ["ingress.http"],
			version: "0.49.0",
		}),
		setup(ctx) {
			ctx.ingress?.registerHttp("/ping", {
				auth: { mode: "scoped" },
				handler: (_req, info) => Response.json({ actor: info.principal.actorId }),
			});
		},
	};

	return [alphaPlugin, betaPlugin];
}

describe("single-port plugin ingress & Better Auth machine tokens", () => {
	test("authenticates Better Auth bearer sessions, enforces scoped machine tokens, and isolates admin RPC", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-ingress-auth-"));
		directories.push(directory);

		const { app, auth, lifecycle } = createApp(
			{
				TSUKAIMA_ADMIN_PASSWORD: TEST_ADMIN.password,
				TSUKAIMA_ADMIN_USERNAME: TEST_ADMIN.username,
				TSUKAIMA_AUTH_SECRET: "example-auth-secret-placeholder-for-unit-tests-01",
				TSUKAIMA_DATA_DIR: directory,
			},
			{ plugins: createIngressTestPlugins() },
		);
		await lifecycle.start();
		await auth.ensureInitialized();

		try {
			// 1. Public route works anonymously; HTTP method restriction returns 405.
			const publicGet = await app.handle(
				new Request("http://127.0.0.1:7420/api/plugins/alpha/public-hook"),
			);
			expect(publicGet.status).toBe(200);
			expect(await publicGet.json()).toEqual({
				actor: "anonymous",
				kind: "anonymous",
				wsUrl: "ws://127.0.0.1:7420/ws/plugins/alpha/stream",
			});

			const publicPost = await app.handle(
				new Request("http://127.0.0.1:7420/api/plugins/alpha/public-hook", { method: "POST" }),
			);
			expect(publicPost.status).toBe(405);

			// 2. Sign in via Better Auth and verify `set-auth-token` works as a Bearer session token!
			const signInRes = await app.handle(
				new Request("http://127.0.0.1:7420/api/auth/sign-in/username", {
					body: JSON.stringify(TEST_ADMIN),
					headers: { "content-type": "application/json" },
					method: "POST",
				}),
			);
			expect(signInRes.status).toBe(200);
			const bearerSessionToken = signInRes.headers.get("set-auth-token");
			expect(bearerSessionToken).toBeTruthy();

			const cookie = await signIn(app, TEST_ADMIN.username, TEST_ADMIN.password);

			// Admin RPC works via Better Auth Bearer session token without cookies.
			const createRpcRes = await app.handle(
				new Request("http://127.0.0.1:7420/rpc/auth/machineTokens/create", {
					body: JSON.stringify({
						json: {
							expiresInDays: 30,
							name: "Alpha Edge Daemon",
							scopes: ["ingress:alpha"],
						},
					}),
					headers: {
						authorization: `Bearer ${bearerSessionToken!}`,
						"content-type": "application/json",
					},
					method: "POST",
				}),
			);
			expect(createRpcRes.status).toBe(200);
			const createdPayload = ((await createRpcRes.json()) as { json: MachineTokenCreated }).json;
			expect(createdPayload.secret.startsWith("tsk_m_")).toBe(true);
			expect(createdPayload.token.scopes).toEqual(["ingress:alpha"]);

			// 3. Least-privilege isolation: scoped machine token CANNOT access admin RPC or admin-only plugin route or foreign plugin scope!
			const machineOnAdminRpc = await app.handle(
				new Request("http://127.0.0.1:7420/rpc/auth/machineTokens/list", {
					body: JSON.stringify({ json: {} }),
					headers: {
						authorization: `Bearer ${createdPayload.secret}`,
						"content-type": "application/json",
					},
					method: "POST",
				}),
			);
			expect(machineOnAdminRpc.status).toBe(401);

			const machineOnAdminRoute = await app.handle(
				new Request("http://127.0.0.1:7420/api/plugins/alpha/admin-only", {
					headers: { authorization: `Bearer ${createdPayload.secret}` },
				}),
			);
			expect(machineOnAdminRoute.status).toBe(403);

			const machineOnForeignPlugin = await app.handle(
				new Request("http://127.0.0.1:7420/api/plugins/beta/ping", {
					headers: { authorization: `Bearer ${createdPayload.secret}` },
				}),
			);
			expect(machineOnForeignPlugin.status).toBe(403);

			// 4. Scoped machine token succeeds on its own plugin's scoped route; admin cookie also succeeds.
			const machineOnAlpha = await app.handle(
				new Request("http://127.0.0.1:7420/api/plugins/alpha/scoped-ping", {
					headers: { authorization: `Bearer ${createdPayload.secret}` },
					method: "POST",
				}),
			);
			expect(machineOnAlpha.status).toBe(200);
			const alphaBody = (await machineOnAlpha.json()) as { kind: string; scopes: string[] };
			expect(alphaBody.kind).toBe("machine-token");
			expect(alphaBody.scopes).toEqual(["ingress:alpha"]);

			const cookieOnAdminOnly = await app.handle(
				new Request("http://127.0.0.1:7420/api/plugins/alpha/admin-only", {
					headers: { cookie },
				}),
			);
			expect(cookieOnAdminOnly.status).toBe(200);

			// 5. List and revoke the machine token via oRPC; revoked token is immediately rejected with 401.
			const listRes = await app.handle(
				new Request("http://127.0.0.1:7420/rpc/auth/machineTokens/list", {
					body: JSON.stringify({ json: { scope: "ingress:alpha" } }),
					headers: { cookie, "content-type": "application/json" },
					method: "POST",
				}),
			);
			const listed = ((await listRes.json()) as { json: MachineTokenSummary[] }).json;
			expect(listed.map((item) => item.id)).toContain(createdPayload.token.id);
			expect(listed[0]?.lastUsedAtMs).not.toBeNull();

			const revokeRes = await app.handle(
				new Request("http://127.0.0.1:7420/rpc/auth/machineTokens/revoke", {
					body: JSON.stringify({ json: { id: createdPayload.token.id } }),
					headers: { cookie, "content-type": "application/json" },
					method: "POST",
				}),
			);
			expect(revokeRes.status).toBe(200);

			const afterRevoke = await app.handle(
				new Request("http://127.0.0.1:7420/api/plugins/alpha/scoped-ping", {
					headers: { authorization: `Bearer ${createdPayload.secret}` },
					method: "POST",
				}),
			);
			expect(afterRevoke.status).toBe(401);
		} finally {
			auth.stop();
			await lifecycle.stop();
		}
	});

	test("multiplexes WebSockets on the main port, guards against CSWSH, and closes sockets on plugin disable", async () => {
		const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-ingress-ws-"));
		directories.push(directory);

		const { app, auth, lifecycle } = createApp(
			{
				TSUKAIMA_ADMIN_PASSWORD: TEST_ADMIN.password,
				TSUKAIMA_ADMIN_USERNAME: TEST_ADMIN.username,
				TSUKAIMA_AUTH_SECRET: "example-auth-secret-placeholder-for-unit-tests-02",
				TSUKAIMA_DATA_DIR: directory,
			},
			{ plugins: createIngressTestPlugins() },
		);
		app.listen({ hostname: "127.0.0.1", port: 0 });
		const port = app.server?.port;
		if (port === undefined) throw new Error("expected Elysia test listener port");
		const baseHttp = `http://127.0.0.1:${port}`;
		const baseWs = `ws://127.0.0.1:${port}`;
		lifecycle.pluginHost.ingress.setPublicBaseUrl(baseHttp);

		await lifecycle.start();
		await auth.ensureInitialized();

		try {
			const cookie = await signIn(app, TEST_ADMIN.username, TEST_ADMIN.password);

			// Issue a plugin-scoped token directly through alpha's context.ingress.issueToken().
			const alphaCtx = lifecycle.pluginHost.context("alpha");
			expect(alphaCtx?.ingress).toBeDefined();
			const issued = await alphaCtx!.ingress!.issueToken({ name: "WS Daemon" });

			// 1. Unauthenticated WS upgrade fails before open.
			const unauthResult = await new Promise<string>((resolve) => {
				const bad = new WebSocket(`${baseWs}/ws/plugins/alpha/stream`);
				bad.addEventListener("open", () => resolve("unexpected_open"));
				bad.addEventListener("error", () => {});
				bad.addEventListener("close", (ev) => resolve(`closed:${ev.code}`));
			});
			expect(unauthResult.startsWith("closed:")).toBe(true);

			// 2. Cookie WS upgrade from an untrusted Origin is blocked (CSWSH defense).
			const cswshResult = await new Promise<string>((resolve) => {
				const forged = new WebSocket(`${baseWs}/ws/plugins/alpha/stream`, {
					headers: {
						Cookie: cookie,
						Origin: "https://evil.attacker.invalid",
					},
				});
				forged.addEventListener("open", () => resolve("unexpected_open"));
				forged.addEventListener("error", () => {});
				forged.addEventListener("close", (ev) => resolve(`closed:${ev.code}`));
			});
			expect(cswshResult.startsWith("closed:")).toBe(true);

			// 3. Scoped machine token connects over Bearer header and exchanges JSON-RPC-like frames.
			const ws = new WebSocket(`${baseWs}/ws/plugins/alpha/stream`, {
				headers: { Authorization: `Bearer ${issued.secret}` },
			});
			const received: Record<string, unknown>[] = [];
			const closedPromise = new Promise<number>((resolve) => {
				ws.addEventListener("close", (ev) => resolve(ev.code));
			});

			await new Promise<void>((resolve, reject) => {
				ws.addEventListener("message", (ev) => {
					const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
					received.push(parsed);
					if (received.length === 1) {
						ws.send(JSON.stringify({ hello: "tsukaima" }));
					} else if (received.length === 2) {
						resolve();
					}
				});
				ws.addEventListener("error", () => reject(new Error("ws failed")));
			});

			expect(received[0]).toMatchObject({
				event: "welcome",
				kind: "machine-token",
			});
			expect(received[1]).toMatchObject({
				count: 1,
				echo: { hello: "tsukaima" },
				kind: "machine-token",
			});

			// 4. Disabling plugin "alpha" immediately terminates active WebSocket and unmounts HTTP routes!
			await lifecycle.setPluginEnabled("alpha", false);
			const closeCode = await closedPromise;
			expect(closeCode).toBeGreaterThanOrEqual(1000);

			const afterDisableHttp = await fetch(`${baseHttp}/api/plugins/alpha/public-hook`);
			expect(afterDisableHttp.status).toBe(404);
		} finally {
			auth.stop();
			await lifecycle.stop();
			await app.stop(true);
		}
	});
});
