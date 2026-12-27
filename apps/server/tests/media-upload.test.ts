import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { MediaDetail, MediaUploadOutput } from "@tsukaima/contracts";
import { auditLog } from "@tsukaima/db";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { signIn } from "./test-auth.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
	);
});

const PNG_BYTES = Uint8Array.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

const WAV_BYTES = Uint8Array.from([
	0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20,
]);

const MP4_BYTES = Uint8Array.from([
	0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
]);

async function createFixture(maxBytes?: number) {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-media-upload-"));
	directories.push(directory);
	const { app, auth, lifecycle } = createApp({
		TSUKAIMA_ADMIN_PASSWORD: "synthetic-password",
		TSUKAIMA_ADMIN_USERNAME: "operator",
		TSUKAIMA_DATA_DIR: directory,
		...(maxBytes === undefined ? {} : { TSUKAIMA_MEDIA_UPLOAD_MAX_BYTES: String(maxBytes) }),
		TSUKAIMA_PORT: "7425",
	});
	await lifecycle.start();
	const cookie = await signIn(app, "operator", "synthetic-password");
	return {
		app,
		cookie,
		database: lifecycle.domainDatabase!,
		cleanup: async () => {
			auth.stop();
			await lifecycle.stop();
		},
	};
}

async function rpcJson<T>(
	app: ReturnType<typeof createApp>["app"],
	path: string,
	input: unknown,
	cookie?: string,
): Promise<{ readonly body: T; readonly status: number }> {
	const response = await app.handle(
		new Request(`http://localhost/rpc/${path}`, {
			body: JSON.stringify({ json: input }),
			headers: {
				"content-type": "application/json",
				...(cookie === undefined ? {} : { cookie }),
			},
			method: "POST",
		}),
	);
	const envelope = (await response.json()) as { json?: unknown };
	return { body: (envelope.json ?? envelope) as T, status: response.status };
}

/** Matches `@orpc/client`'s multipart/form-data encoding for `File` inputs. */
async function rpcUpload<T = MediaUploadOutput>(
	app: ReturnType<typeof createApp>["app"],
	input: { readonly conversationId?: string; readonly file: File },
	cookie?: string,
): Promise<{ readonly body: T; readonly status: number }> {
	const formData = new FormData();
	formData.set(
		"data",
		JSON.stringify({
			json: {
				file: {},
				...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
			},
			maps: [["file"]],
		}),
	);
	formData.set("0", input.file);
	const response = await app.handle(
		new Request("http://localhost/rpc/admin/media/upload", {
			body: formData,
			headers: cookie === undefined ? {} : { cookie },
			method: "POST",
		}),
	);
	const envelope = (await response.json()) as { json?: unknown };
	return { body: (envelope.json ?? envelope) as T, status: response.status };
}

describe("admin.media.upload (GAP-09)", () => {
	test("config parses TSUKAIMA_MEDIA_UPLOAD_MAX_BYTES and rejects invalid values", () => {
		expect(loadConfig({}).mediaUploadMaxBytes).toBe(8 * 1024 * 1024);
		expect(loadConfig({ TSUKAIMA_MEDIA_UPLOAD_MAX_BYTES: "4096" }).mediaUploadMaxBytes).toBe(4096);
		expect(() => loadConfig({ TSUKAIMA_MEDIA_UPLOAD_MAX_BYTES: "0" })).toThrow(
			"TSUKAIMA_MEDIA_UPLOAD_MAX_BYTES must be a positive integer",
		);
	});

	test("rejects unauthenticated uploads", async () => {
		const fixture = await createFixture();
		try {
			const res = await rpcUpload(fixture.app, {
				file: new File([PNG_BYTES], "dot.png", { type: "image/png" }),
			});
			expect(res.status).toBe(401);
		} finally {
			await fixture.cleanup();
		}
	});

	test("uploads verified media with origin uploaded, sniffs bytes over declared MIME, dedupes idempotently, and audits", async () => {
		const fixture = await createFixture();
		try {
			// Spoofed declared type text/html should be ignored because bytes are PNG.
			const uploadedRes = await rpcUpload(
				fixture.app,
				{
					conversationId: "conv-1",
					file: new File([PNG_BYTES], "dir/sample.png", { type: "text/html" }),
				},
				fixture.cookie,
			);
			expect(uploadedRes.status).toBe(200);
			const uploaded = uploadedRes.body;
			expect(uploaded).toMatchObject({
				kind: "image",
				mimeType: "image/png",
				sizeBytes: PNG_BYTES.byteLength,
			});

			const detailRes = await rpcJson<MediaDetail | null>(
				fixture.app,
				"admin/media/get",
				{ mediaId: uploaded.mediaId },
				fixture.cookie,
			);
			expect(detailRes.status).toBe(200);
			const detail = detailRes.body;
			expect(detail).not.toBeNull();
			expect(detail?.source).toBe("webui");
			expect(detail?.mimeType).toBe("image/png");
			expect(detail?.origins).toEqual(["uploaded"]);
			expect(detail?.latestOrigin?.conversationId).toBe("conv-1");
			expect(detail?.latestOrigin?.parameters).toEqual({ fileName: "dir_sample.png" });

			// Serving back preserves the safe sniffed MIME.
			const served = await fixture.app.handle(
				new Request(`http://localhost/media/${uploaded.mediaId}`, {
					headers: { cookie: fixture.cookie },
				}),
			);
			expect(served.status).toBe(200);
			expect(served.headers.get("content-type")).toBe("image/png");

			// Re-uploading identical bytes is idempotent (same mediaId).
			const again = await rpcUpload(
				fixture.app,
				{ file: new File([PNG_BYTES], "sample-copy.png", { type: "image/png" }) },
				fixture.cookie,
			);
			expect(again.status).toBe(200);
			expect(again.body.mediaId).toBe(uploaded.mediaId);

			// WAV and MP4 bytes are also accepted with sniffed MIME types.
			const wav = await rpcUpload(
				fixture.app,
				{ file: new File([WAV_BYTES], "clip.bin", { type: "application/octet-stream" }) },
				fixture.cookie,
			);
			expect(wav.status).toBe(200);
			expect(wav.body).toMatchObject({ kind: "audio", mimeType: "audio/wav" });

			const mp4 = await rpcUpload(
				fixture.app,
				{ file: new File([MP4_BYTES], "clip.mp4", { type: "application/octet-stream" }) },
				fixture.cookie,
			);
			expect(mp4.status).toBe(200);
			expect(mp4.body).toMatchObject({ kind: "video", mimeType: "video/mp4" });

			const auditRows = await fixture.database
				.select()
				.from(auditLog)
				.where(eq(auditLog.action, "media.upload"));
			expect(auditRows).toHaveLength(4);
			expect(JSON.parse(auditRows[0]!.payloadJson!)).toMatchObject({
				kind: "image",
				mediaId: uploaded.mediaId,
				mimeType: "image/png",
				sizeBytes: PNG_BYTES.byteLength,
			});
		} finally {
			await fixture.cleanup();
		}
	});

	test("rejects empty, oversized, and unsafe content even when declared MIME looks safe", async () => {
		const fixture = await createFixture(64);
		try {
			const empty = await rpcUpload(
				fixture.app,
				{ file: new File([], "empty.png", { type: "image/png" }) },
				fixture.cookie,
			);
			expect(empty.status).toBe(400);

			const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
			const svgRes = await rpcUpload(
				fixture.app,
				{ file: new File([svg], "evil.png", { type: "image/png" }) },
				fixture.cookie,
			);
			expect(svgRes.status).toBe(415);

			const html = new TextEncoder().encode("<!doctype html><script>alert(1)</script>");
			const htmlRes = await rpcUpload(
				fixture.app,
				{ file: new File([html], "page.png", { type: "image/png" }) },
				fixture.cookie,
			);
			expect(htmlRes.status).toBe(415);

			const pdf = new TextEncoder().encode("%PDF-1.7");
			const pdfRes = await rpcUpload(
				fixture.app,
				{ file: new File([pdf], "doc.pdf", { type: "application/pdf" }) },
				fixture.cookie,
			);
			expect(pdfRes.status).toBe(415);

			const tooBig = new Uint8Array(65);
			tooBig.set(PNG_BYTES, 0);
			const bigRes = await rpcUpload(
				fixture.app,
				{ file: new File([tooBig], "big.png", { type: "image/png" }) },
				fixture.cookie,
			);
			expect(bigRes.status).toBe(413);
		} finally {
			await fixture.cleanup();
		}
	});
});
