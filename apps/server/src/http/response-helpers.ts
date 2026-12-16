import { brotliCompressSync, constants as zlibConstants, gzipSync } from "node:zlib";
import type { McpOAuthCallbackOutcome } from "@tsukaima/contracts";

/**
 * Media rows are written from channel uploads, so the served type must be inert. Only image and
 * media types are passed through; anything else (HTML, SVG, scripts) is served as an opaque
 * download so the admin origin can never execute it.
 */
const SAFE_MEDIA_MIME =
	/^(?:image\/(?:avif|gif|jpeg|png|webp)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+)$/u;

export function safeMediaMime(mimeType: string): string {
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

export function mcpOAuthCallbackResponse(outcome: McpOAuthCallbackOutcome): Response {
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

export function harnessUnavailableResponse(message: string): Response {
	return new Response(JSON.stringify({ code: "SERVICE_UNAVAILABLE", message }), {
		headers: {
			"cache-control": "no-store",
			"content-type": "application/json; charset=utf-8",
		},
		status: 503,
	});
}

export async function resolveRequestThreadId(request: Request): Promise<string | undefined> {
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

const MIN_COMPRESS_BYTES = 1_024;
const JSON_CONTENT_TYPE = /^application\/(?:[a-z0-9.+-]+\+)?json\b/iu;
const STREAMING_CONTENT_TYPE =
	/^(?:text\/event-stream|application\/(?:x-ndjson|jsonl|ndjson|stream\+json|octet-stream)|multipart\/)/iu;
const STREAMING_PATH_PATTERN =
	/(?:^|\/)(?:events\/(?:stream|logs)|stream(?:\/|$)|subscribe(?:\/|$))/iu;

function isStreamingResponse(request: Request, response: Response): boolean {
	const contentType = response.headers.get("content-type") ?? "";
	if (STREAMING_CONTENT_TYPE.test(contentType)) return true;
	const transferEncoding = response.headers.get("transfer-encoding")?.toLowerCase() ?? "";
	if (transferEncoding.includes("chunked")) return true;
	if (response.headers.get("x-accel-buffering")?.toLowerCase() === "no") return true;
	const accept = request.headers.get("accept")?.toLowerCase() ?? "";
	if (accept.includes("text/event-stream")) return true;
	const cacheControl = response.headers.get("cache-control")?.toLowerCase() ?? "";
	if (cacheControl.includes("no-transform")) return true;
	let pathname = "";
	try {
		pathname = new URL(request.url).pathname;
	} catch {
		pathname = request.url;
	}
	return STREAMING_PATH_PATTERN.test(pathname);
}

function passthroughStreamingResponse(response: Response): Response {
	const headers = new Headers(response.headers);
	const existingCache = headers.get("cache-control")?.toLowerCase() ?? "";
	if (!existingCache.includes("no-transform")) {
		headers.set("cache-control", "no-cache, no-transform");
	}
	headers.set("x-accel-buffering", "no");
	return new Response(response.body, {
		headers,
		status: response.status,
		statusText: response.statusText,
	});
}

function negotiateEncoding(acceptEncoding: string | null): "br" | "gzip" | undefined {
	if (acceptEncoding === null || acceptEncoding.trim().length === 0) return undefined;
	let brQ = 0;
	let gzipQ = 0;
	for (const part of acceptEncoding.split(",")) {
		const [rawCoding, ...params] = part.trim().toLowerCase().split(";");
		const coding = rawCoding?.trim();
		if (coding !== "br" && coding !== "gzip") continue;
		let q = 1;
		for (const param of params) {
			const [key, value] = param.trim().split("=");
			if (key === "q" && value !== undefined) {
				const parsed = Number.parseFloat(value);
				if (Number.isFinite(parsed)) q = Math.max(0, Math.min(1, parsed));
			}
		}
		if (coding === "br") brQ = Math.max(brQ, q);
		if (coding === "gzip") gzipQ = Math.max(gzipQ, q);
	}
	if (brQ === 0 && gzipQ === 0) return undefined;
	return brQ >= gzipQ ? "br" : "gzip";
}

/**
 * Negotiated brotli/gzip compression for JSON RPC responses. Leaves SSE, WebSocket, binary media,
 * already-encoded, and tiny payloads untouched.
 */
export async function maybeCompressJsonResponse(
	request: Request,
	response: Response,
): Promise<Response> {
	if (request.method === "HEAD" || response.body === null) return response;
	if (response.status === 204 || response.status === 304) return response;
	if (isStreamingResponse(request, response)) return passthroughStreamingResponse(response);
	if (response.headers.has("content-encoding")) return response;
	const contentType = response.headers.get("content-type") ?? "";
	if (!JSON_CONTENT_TYPE.test(contentType)) return response;
	const encoding = negotiateEncoding(request.headers.get("accept-encoding"));
	if (encoding === undefined) return response;

	const raw = new Uint8Array(await response.arrayBuffer());
	if (raw.byteLength < MIN_COMPRESS_BYTES) {
		return new Response(raw, {
			headers: response.headers,
			status: response.status,
			statusText: response.statusText,
		});
	}

	const compressed =
		encoding === "br"
			? brotliCompressSync(raw, {
					params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 },
				})
			: gzipSync(raw, { level: 6 });

	const headers = new Headers(response.headers);
	const existingVary = headers.get("vary");
	if (existingVary === null) {
		headers.set("vary", "Accept-Encoding");
	} else if (!existingVary.toLowerCase().includes("accept-encoding")) {
		headers.set("vary", `${existingVary}, Accept-Encoding`);
	}

	if (compressed.byteLength >= raw.byteLength) {
		headers.set("content-length", String(raw.byteLength));
		return new Response(raw, {
			headers,
			status: response.status,
			statusText: response.statusText,
		});
	}

	headers.set("content-encoding", encoding);
	headers.set("content-length", String(compressed.byteLength));
	return new Response(compressed, {
		headers,
		status: response.status,
		statusText: response.statusText,
	});
}
