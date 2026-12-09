import { createHash } from "node:crypto";
import { Elysia } from "elysia";
import { RPCHandler } from "@orpc/server/fetch";
import { ResponseHeadersPlugin } from "@orpc/server/plugins";
import type { AnyHarness, HarnessHost } from "@tanstack/ai-harness";
import { createHarnessHandler } from "@tanstack/ai-harness/server";
import { media } from "@tsukaima/db";
import { MCP_OAUTH_CALLBACK_PATH, type McpOAuthCallbackOutcome } from "@tsukaima-plugin/mcp";
import type { TsukaimaPlugin } from "@tsukaima/sdk";
import { eq } from "drizzle-orm";
import { appRouter } from "./rpc/index.ts";
import type { TsukaimaApiContext } from "./rpc/base.ts";
import { loadConfig, type TsukaimaConfig } from "./config.ts";
import { TsukaimaLifecycle, type LifecycleOptions } from "./lifecycle.ts";
import { AuthService } from "./services/auth.ts";
import type { ReplyAsQuoteMode } from "./services/reply-dispatcher.ts";
import { StaticWebServer } from "./static-web.ts";
import {
	createLiveEventStream,
	createLogEventStream,
	eventAuthResponse,
} from "./services/event-stream.ts";

/**
 * Media rows are written from channel uploads, so the served type must be inert. Only image and
 * media types are passed through; anything else (HTML, SVG, scripts) is served as an opaque
 * download so the admin origin can never execute it.
 */
const SAFE_MEDIA_MIME =
	/^(?:image\/(?:avif|gif|jpeg|png|webp)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)$/u;

function safeMediaMime(mimeType: string): string {
	const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
	return SAFE_MEDIA_MIME.test(base) ? base : "application/octet-stream";
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/gu, "&amp;")
		.replace(/</gu, "&lt;")
		.replace(/>/gu, "&gt;")
		.replace(/"/gu, "&quot;")
		.replace(/'/gu, "&#39;");
}

function escapeInlineJson(value: unknown): string {
	return JSON.stringify(value)
		.replace(/</gu, "\\u003c")
		.replace(/>/gu, "\\u003e")
		.replace(/&/gu, "\\u0026")
		.replace(/\u2028/gu, "\\u2028")
		.replace(/\u2029/gu, "\\u2029");
}

function mcpOAuthCallbackResponse(outcome: McpOAuthCallbackOutcome): Response {
	const title = outcome.ok ? "MCP Authorization Complete" : "MCP Authorization Failed";
	const detail = outcome.ok
		? "Authorization succeeded. You can close this window and return to Tsukaima."
		: (outcome.error ?? "Authorization could not be completed.");
	const payload = {
		...(outcome.error === undefined ? {} : { error: outcome.error }),
		ok: outcome.ok,
		...(outcome.serverId === undefined ? {} : { serverId: outcome.serverId }),
		type: "tsukaima:mcp-oauth-callback",
	};
	const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;margin:0;padding:2rem;background:#0f1115;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center}
main{max-width:28rem;padding:1.5rem;border:1px solid #272b36;border-radius:0.75rem;background:#161922}
h1{font-size:1.05rem;margin:0 0 0.5rem}
p{font-size:0.875rem;line-height:1.5;color:#9ca3af;margin:0}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(detail)}</p>
</main>
<script>
try {
  if (window.opener && !window.opener.closed) {
    window.opener.postMessage(${escapeInlineJson(payload)}, window.location.origin);
    window.close();
  }
} catch {}
</script>
</body>
</html>`;
	return new Response(html, {
		headers: {
			"cache-control": "no-store",
			"content-security-policy":
				"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
			"content-type": "text/html; charset=utf-8",
			"x-content-type-options": "nosniff",
		},
		status: outcome.ok ? 200 : 400,
	});
}

/**
 * Bind exclusively so a duplicate or hung process holding the port fails fast
 * with `EADDRINUSE` instead of sharing `SO_REUSEPORT` traffic on Linux.
 */
export function listenOptions(config: Pick<TsukaimaConfig, "host" | "port">) {
	return {
		hostname: config.host,
		port: config.port,
		reusePort: false,
	} as const;
}

export interface CreateAppOptions {
	/** Optional scheduled backup/restore drill; disabled unless an interval is configured. */
	readonly backupDrill?: LifecycleOptions["backupDrill"] | undefined;
	/** Test seam; production should keep SSE authenticated. */
	readonly eventHeartbeatMs?: number;
	/** Optional pre-model conversation gate override (tests or custom classifier endpoints). */
	readonly conversationGate?: LifecycleOptions["conversationGate"] | undefined;
	/** Test or embedding override for the model catalog and provider. */
	readonly model?: LifecycleOptions["model"] | undefined;
	/** Opaque host bindings consumed by built-in plugins in tests or embedders. */
	readonly pluginBindings?: ReadonlyMap<string, unknown>;
	/** Overrides the built-in plugin set (tests and future plugin sources). */
	readonly plugins?: readonly TsukaimaPlugin[];
	/** Reply chunking, quote behavior, and pending-delivery reconciliation timing. */
	readonly reply?: {
		readonly pendingGraceMs?: number;
		readonly reconcileIntervalMs?: number;
		readonly reconcileLookbackMs?: number;
		readonly replyAsQuote?: ReplyAsQuoteMode | boolean;
		readonly splitMaxChars?: number;
	};
	/** Disable only in isolated tests; production must keep event streams authenticated. */
	readonly requireAuthForEvents?: boolean;
}

/**
 * The oRPC handler shared by the server and tests. `ResponseHeadersPlugin` is what lets the auth
 * procedures attach the session cookie (and the cleared cookie on logout) to their responses.
 */
export function createRpcHandler(): RPCHandler<TsukaimaApiContext> {
	return new RPCHandler(appRouter, { plugins: [new ResponseHeadersPlugin()] });
}

function harnessUnavailableResponse(message: string): Response {
	return new Response(JSON.stringify({ code: "SERVICE_UNAVAILABLE", message }), {
		headers: {
			"cache-control": "no-store",
			"content-type": "application/json; charset=utf-8",
		},
		status: 503,
	});
}

async function resolveRequestThreadId(request: Request): Promise<string | undefined> {
	const queryThreadId = new URL(request.url).searchParams.get("threadId");
	if (queryThreadId !== null && queryThreadId.length > 0) return queryThreadId;
	if (request.method === "POST") {
		const contentType = request.headers.get("content-type") ?? "";
		if (contentType.includes("application/json")) {
			const body = (await request
				.clone()
				.json()
				.catch(() => undefined)) as { readonly threadId?: unknown } | undefined;
			if (typeof body?.threadId === "string" && body.threadId.length > 0) {
				return body.threadId;
			}
		}
	}
	return undefined;
}

export function createApp(
	env: Record<string, string | undefined> = process.env,
	options?: CreateAppOptions,
) {
	const config = loadConfig(env);
	const lifecycle = new TsukaimaLifecycle(config, { ...options, env });
	const httpLog = lifecycle.logger.child("tsukaima::server::http");
	const staticWeb = new StaticWebServer({ distDir: config.webDistDir });
	const auth = new AuthService({
		audit: (entry) => lifecycle.writeAudit(entry),
		baseUrl: config.publicUrl,
		credential: {
			email: config.adminEmail,
			password: config.adminPassword,
			username: config.adminUsername,
		},
		database: () => lifecycle.domainDatabase,
		logger: lifecycle.logger.child("tsukaima::server::auth"),
		secret: config.authSecret,
		secureCookies: config.secureCookies,
		trustedOrigins: config.trustedOrigins,
		trustedProxies: config.trustedProxies,
	});
	auth.start();
	lifecycle.setBeforeReady(() => auth.ensureInitialized());
	lifecycle.onStop(() => auth.stop());
	const handler = createRpcHandler();
	const requireAuthForEvents = options?.requireAuthForEvents ?? true;
	const eventStreamOptions = {
		...(options?.eventHeartbeatMs === undefined ? {} : { heartbeatMs: options.eventHeartbeatMs }),
		logger: lifecycle.logger,
	};
	const harnessMediaSecret = createHash("sha256")
		.update(`tsukaima:harness:media:${config.authSecret}`)
		.digest("hex");
	type HarnessFetchHandler = (request: Request) => Promise<Response>;
	const harnessHandlers = new WeakMap<
		AnyHarness,
		{ readonly handler: HarnessFetchHandler; readonly host: HarnessHost }
	>();
	const resolveHarnessHandler = (target: {
		readonly harness: AnyHarness;
		readonly host: HarnessHost;
	}): HarnessFetchHandler => {
		const cached = harnessHandlers.get(target.harness);
		if (cached !== undefined && cached.host === target.host) {
			return cached.handler;
		}
		const created = createHarnessHandler({
			harness: target.harness,
			host: target.host,
			media: { secret: harnessMediaSecret },
			openAccess: true,
		});
		harnessHandlers.set(target.harness, { handler: created, host: target.host });
		return created;
	};
	const handleChatHarness = async ({ request }: { request: Request }) => {
		if (requireAuthForEvents) {
			const denied = await eventAuthResponse(auth, request);
			if (denied !== undefined) {
				httpLog.debug("chat harness request unauthorized");
				return denied;
			}
		}
		const host = lifecycle.conversationHost;
		if (host === undefined) {
			return harnessUnavailableResponse("Conversation host is starting or unavailable");
		}
		return resolveHarnessHandler({
			harness: host.chatHarness,
			host: host.harnessHost,
		})(request);
	};
	const handleWorkspaceHarness = async ({ request }: { request: Request }) => {
		if (requireAuthForEvents) {
			const denied = await eventAuthResponse(auth, request);
			if (denied !== undefined) {
				httpLog.debug("workspace harness request unauthorized");
				return denied;
			}
		}
		const threadId = await resolveRequestThreadId(request);
		const target = lifecycle.workspaceNative.harnessTarget(threadId);
		if (target === undefined) {
			return harnessUnavailableResponse("Workspace runner is starting or unavailable");
		}
		return resolveHarnessHandler(target)(request);
	};

	const app = new Elysia({ name: "tsukaima" })
		.get("/healthz", ({ status }) => {
			const state = lifecycle.state;
			const statusCode = state.state === "failed" || state.state === "maintenance" ? 503 : 200;
			return status(statusCode, state);
		})
		.get("/readyz", ({ status }) => {
			return status(lifecycle.ready ? 204 : 503, undefined);
		})
		.get("/events/logs", async ({ request }) => {
			if (requireAuthForEvents) {
				const denied = await eventAuthResponse(auth, request);
				if (denied !== undefined) {
					httpLog.debug("log event stream unauthorized");
					return denied;
				}
			}
			httpLog.debug("log event stream opened");
			return createLogEventStream(lifecycle.logs, request, eventStreamOptions);
		})
		.get("/events/stream", async ({ request }) => {
			if (requireAuthForEvents) {
				const denied = await eventAuthResponse(auth, request);
				if (denied !== undefined) {
					httpLog.debug("live event stream unauthorized");
					return denied;
				}
			}
			httpLog.debug("live event stream opened");
			return createLiveEventStream(lifecycle, request, eventStreamOptions);
		})
		.get("/media/:mediaId", async ({ params, request, status }) => {
			if (requireAuthForEvents) {
				const denied = await eventAuthResponse(auth, request);
				if (denied !== undefined) return denied;
			}
			const database = lifecycle.domainDatabase;
			if (database === undefined) return status(503, "Database is not ready");
			const [row] = database
				.select({ mimeType: media.mimeType, sha256: media.sha256 })
				.from(media)
				.where(eq(media.id, params.mediaId))
				.limit(1)
				.all();
			if (row === undefined) {
				httpLog.debug("media metadata not found", { mediaId: params.mediaId });
				return status(404, "Media not found");
			}
			let bytes: Uint8Array;
			try {
				bytes = await lifecycle.media.readBytes(row.sha256);
			} catch {
				// The row survived but its bytes are gone; the transcript falls back to the
				// placeholder instead of showing a broken image.
				httpLog.warn("media blob missing from disk", {
					mediaId: params.mediaId,
					sha256: row.sha256,
				});
				return status(404, "Media bytes not found");
			}
			httpLog.trace("media served", {
				bytes: bytes.byteLength,
				mediaId: params.mediaId,
				mimeType: row.mimeType,
			});
			// `nosniff` stops a crafted upload from being interpreted as HTML/JS in the admin
			// origin, and the sandbox CSP keeps a directly opened blob inert.
			return new Response(bytes, {
				headers: {
					"cache-control": "private, max-age=31536000, immutable",
					"content-security-policy": "default-src 'none'; sandbox",
					"content-length": String(bytes.byteLength),
					"content-type": safeMediaMime(row.mimeType),
					"x-content-type-options": "nosniff",
				},
			});
		})
		.all(
			"/api/auth/*",
			async ({ request, server }: { request: Request; server: unknown }) => {
				const address = (
					server as { requestIP?: (request: Request) => { address: string } | null } | null
				)?.requestIP?.(request);
				return auth.handle(request, address?.address);
			},
			{ parse: "none" },
		)
		// Elysia prefers the method-specific static wildcard below for GET; register GET
		// explicitly so Better Auth's session read is not swallowed by the WebUI fallback.
		.get(
			"/api/auth/*",
			async ({ request, server }: { request: Request; server: unknown }) => {
				const address = (
					server as { requestIP?: (request: Request) => { address: string } | null } | null
				)?.requestIP?.(request);
				return auth.handle(request, address?.address);
			},
			{ parse: "none" },
		)
		.all("/api/harness/chat/*", handleChatHarness, { parse: "none" })
		.get("/api/harness/chat/*", handleChatHarness, { parse: "none" })
		.all("/api/harness/workspace/*", handleWorkspaceHarness, { parse: "none" })
		.get("/api/harness/workspace/*", handleWorkspaceHarness, { parse: "none" })
		.get(MCP_OAUTH_CALLBACK_PATH, async ({ request }) => {
			const params = new URL(request.url).searchParams;
			const code = params.get("code") ?? undefined;
			const error = params.get("error") ?? undefined;
			const errorDescription = params.get("error_description") ?? undefined;
			const state = params.get("state") ?? undefined;
			const outcome = await lifecycle.handleMcpOAuthCallback({
				...(code === undefined ? {} : { code }),
				...(error === undefined ? {} : { error }),
				...(errorDescription === undefined ? {} : { errorDescription }),
				...(state === undefined ? {} : { state }),
			});
			return mcpOAuthCallbackResponse(outcome);
		})
		.all(
			"/rpc/*",
			async ({ request }: { request: Request }) => {
				const startedAt = performance.now();
				const path = new URL(request.url).pathname;
				const requestId = request.headers.get("x-request-id") ?? crypto.randomUUID();
				try {
					const { matched, response } = await handler.handle(request, {
						context: {
							auth,
							headers: request.headers,
							lifecycle,
						},
						prefix: "/rpc",
					});
					const result = matched
						? (response ?? new Response("No RPC response", { status: 500 }))
						: new Response("Not found", { status: 404 });
					const durationMs = Math.round(performance.now() - startedAt);
					const fields = {
						durationMs,
						method: request.method,
						path,
						requestId,
						status: result.status,
					};
					const isPollingPath =
						result.status < 400 &&
						(path.startsWith("/rpc/admin/diagnostics") ||
							path === "/rpc/admin/overview" ||
							path === "/rpc/health" ||
							path === "/rpc/plugins/list");
					if (isPollingPath) {
						httpLog.trace("RPC request completed", fields);
					} else {
						httpLog.debug("RPC request completed", fields);
					}
					return result;
				} catch (error) {
					httpLog.error("RPC request failed", {
						durationMs: Math.round(performance.now() - startedAt),
						error,
						method: request.method,
						path,
						requestId,
					});
					return new Response(JSON.stringify({ message: "Internal server error" }), {
						headers: { "content-type": "application/json" },
						status: 500,
					});
				}
			},
			{ parse: "none" },
		)
		.get("/*", async ({ request, status }) => {
			const pathname = new URL(request.url).pathname;
			const response = await staticWeb.response(pathname);
			if (response === undefined) {
				httpLog.debug("static asset not found", { path: pathname });
				return status(404, "Not found");
			}
			return response;
		});

	return { app, auth, config, lifecycle };
}
