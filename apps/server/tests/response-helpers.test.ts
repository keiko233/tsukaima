import { describe, expect, test } from "bun:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { maybeCompressJsonResponse } from "../src/http/response-helpers.ts";

describe("maybeCompressJsonResponse", () => {
	const largePayload = JSON.stringify({
		items: Array.from({ length: 80 }, (_, index) => ({
			id: `item-${index}`,
			text: "compressible repeated payload content for rpc response",
		})),
	});

	test("compresses large JSON with brotli when accepted", async () => {
		const request = new Request("http://localhost/rpc/admin/sessions/messages", {
			headers: { "accept-encoding": "gzip, deflate, br" },
			method: "POST",
		});
		const response = new Response(largePayload, {
			headers: { "content-type": "application/json; charset=utf-8" },
		});

		const compressed = await maybeCompressJsonResponse(request, response);
		expect(compressed.headers.get("content-encoding")).toBe("br");
		expect(compressed.headers.get("vary")).toContain("Accept-Encoding");
		const buf = Buffer.from(await compressed.arrayBuffer());
		expect(buf.byteLength).toBeLessThan(largePayload.length);
		expect(brotliDecompressSync(buf).toString("utf8")).toBe(largePayload);
	});

	test("falls back to gzip when br is not accepted or rejected with q=0", async () => {
		const request = new Request("http://localhost/rpc/admin/sessions/messages", {
			headers: { "accept-encoding": "br;q=0, gzip;q=0.8" },
			method: "POST",
		});
		const response = new Response(largePayload, {
			headers: { "content-type": "application/json" },
		});

		const compressed = await maybeCompressJsonResponse(request, response);
		expect(compressed.headers.get("content-encoding")).toBe("gzip");
		const buf = Buffer.from(await compressed.arrayBuffer());
		expect(gunzipSync(buf).toString("utf8")).toBe(largePayload);
	});

	test("skips small JSON, SSE, binary responses, and identity-only clients", async () => {
		const reqWithBr = new Request("http://localhost/rpc/test", {
			headers: { "accept-encoding": "br, gzip" },
			method: "POST",
		});

		const small = await maybeCompressJsonResponse(
			reqWithBr,
			new Response('{"ok":true}', { headers: { "content-type": "application/json" } }),
		);
		expect(small.headers.get("content-encoding")).toBeNull();

		const sse = await maybeCompressJsonResponse(
			reqWithBr,
			new Response(`data: ${largePayload}\n\n`, {
				headers: { "content-type": "text/event-stream" },
			}),
		);
		expect(sse.headers.get("content-encoding")).toBeNull();

		const png = await maybeCompressJsonResponse(
			reqWithBr,
			new Response(new Uint8Array(4096), { headers: { "content-type": "image/png" } }),
		);
		expect(png.headers.get("content-encoding")).toBeNull();

		const noEnc = await maybeCompressJsonResponse(
			new Request("http://localhost/rpc/test", { method: "POST" }),
			new Response(largePayload, { headers: { "content-type": "application/json" } }),
		);
		expect(noEnc.headers.get("content-encoding")).toBeNull();
	});
});
