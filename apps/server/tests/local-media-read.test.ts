import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { MessageEnvelope } from "@tsukaima/contracts";
import {
	createAdapterBackedModelPort,
	createOpenAICompatibleAdapter,
	ToolPolicyGate,
	type DurableToolRegistration,
} from "@tsukaima/core";
import {
	chatObjects,
	conversations,
	media as mediaTable,
	migrateDomainDatabase,
	openDomainDatabase,
} from "@tsukaima/db";
import {
	isMediaScopedToConversation,
	MODEL_CAPABILITIES,
	type AuditEntry,
	type PluginModelProvider,
} from "@tsukaima/sdk";
import { createApp } from "../src/app.ts";
import type { TsukaimaLifecycle } from "../src/lifecycle.ts";
import { createLogger } from "../src/logging.ts";
import { createAdminHostToolRegistration } from "../src/services/admin-host-tool.ts";
import {
	buildRootAuthChainFromCaller,
	createServerAuditSink,
} from "../src/services/auth-chain-factory.ts";
import {
	LOCAL_IMAGE_INLINE_MAX_BYTES,
	LOCAL_MEDIA_MAX_BYTES,
	readLocalMediaFile,
} from "../src/services/local-media-file.ts";
import { MediaService } from "../src/services/media-service.ts";

const PNG = Buffer.from(
	"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000148afa6490000000049454e44ae426082",
	"hex",
);
const PNG_BASE64 = PNG.toString("base64");
const CONVERSATION = "durable-local-media";

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function temporaryDirectory(): Promise<string> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-local-media-"));
	cleanups.push(() => fs.rm(directory, { force: true, recursive: true }));
	return directory;
}

async function createFixture() {
	const directory = await temporaryDirectory();
	const root = join(directory, "root");
	await fs.mkdir(root);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	const media = new MediaService({
		blobsDir: join(directory, "blobs"),
		database: () => database,
	});
	const read = async (name: string, content: Uint8Array) => {
		const path = join(root, name);
		await fs.writeFile(path, content);
		const handle = await fs.open(path, "r");
		try {
			return await readLocalMediaFile({
				conversationId: CONVERSATION,
				handle,
				media,
				path,
				sizeBytes: content.byteLength,
			});
		} finally {
			await handle.close();
		}
	};
	return { database, directory, media, read, root };
}

const execute = async (tool: DurableToolRegistration, args: Record<string, unknown>) =>
	await tool.execute(
		args,
		{ conversationId: CONVERSATION } as unknown as Parameters<typeof tool.execute>[1],
		undefined,
	);

const summaryOf = (result: {
	readonly output: readonly { readonly text?: string | undefined }[];
}) => JSON.parse(result.output[0]?.text ?? "{}") as Record<string, unknown>;

/** Two 64x64 HEVC tiles, red then blue, in a grid rotated by 90 degrees like a phone photo. */
const TILED_HEIC = Buffer.from(
	"AAAAGGZ0eXBoZWljAAAAAG1pZjFoZWljAAABym1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAADnBpdG0AAAAAAAEAAABAaWxvYwEAAABEAAADAAEAAQAAAAEAAAAAAAAACAACAAAAAAABAAAB6gAAABgAAwAAAAAAAQAAAgIAAAAYAAAATWlpbmYAAAAAAAMAAAAVaW5mZQIAAAAAAQAAZ3JpZAAAAAAVaW5mZQIAAAEAAgAAaHZjMQAAAAAVaW5mZQIAAAEAAwAAaHZjMQAAAAAcaXJlZgAAAAAAAAAQZGltZwABAAIAAgADAAAA1mlwcnAAAACvaXBjbwAAAHZodmNDAQQIAAAAn6gAAAAAHvAA/P34+AAADwOgAAEAF0ABDAH//wQIAAADAJ+oAAADAAAeugJAoQABACpCAQEECAAAAwCfqAAAAwAAHqAggQWW6kkyvAW4CGgwIAAAAwAgAAADACGiAAEAB0QBwXKwIkAAAAAUaXNwZQAAAAAAAABAAAAAQAAAABRpc3BlAAAAAAAAAIAAAABAAAAACWlyb3QBAAAAH2lwbWEAAAAAAAAAAwABAgOEAAICgQIAAwKBAgAAABBpZGF0AAAAAQCAAEAAAAA4bWRhdAAAABQoAa946wIB/+3R//aT6XthrUVHnAAAABQoAa946wIB//YBGg9Jlj96zUVHnA==",
	"base64",
);
/** 64x32, plain green. */
const AVIF = Buffer.from(
	"AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAAcAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAABAAAAAIAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EADAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAAkbWRhdAoGGBU/+2AQMhIYAAAAUAAAAAs8/LtEASm+YRw=",
	"base64",
);

// An image conversion starts several processes, which is slow on a busy machine.
setDefaultTimeout(30_000);

/** Decodes a JPEG and returns its size with one pixel from its top and bottom half. */
async function inspectJpeg(bytes: Uint8Array) {
	const input = join(await temporaryDirectory(), "in.jpg");
	await fs.writeFile(input, bytes);
	const child = Bun.spawn(
		["ffmpeg", "-v", "error", "-i", input, "-c:v", "ppm", "-f", "image2pipe", "-"],
		{ stdout: "pipe" },
	);
	const ppm = Buffer.from(await new Response(child.stdout).arrayBuffer());
	const header = /^P6\s(\d+)\s(\d+)\s255\s/u.exec(ppm.subarray(0, 32).toString("latin1"));
	if (header === null) throw new Error("not a decodable JPEG");
	const [width, height] = [Number(header[1]), Number(header[2])];
	const pixel = (y: number) => {
		const offset = header[0].length + (y * width + Math.floor(width / 2)) * 3;
		return [...ppm.subarray(offset, offset + 3)] as [number, number, number];
	};
	return {
		bottom: pixel(Math.floor(height * 0.75)),
		height,
		top: pixel(Math.floor(height * 0.25)),
		width,
	};
}

describe("readLocalMediaFile", () => {
	test("attaches an image and stores it for the reading conversation only", async () => {
		const { media, read } = await createFixture();
		// The extension is deliberately wrong: content decides.
		const opened = await read("screenshot.dat", PNG);
		expect(opened?.image).toEqual({ data: PNG_BASE64, mimeType: "image/png" });
		expect(opened?.summary).toMatchObject({ bytes: PNG.byteLength, kind: "image" });
		const stored = await media.findById(opened?.summary.mediaId ?? "");
		const record = {
			metadata: JSON.parse(stored?.metadataJson ?? "{}") as unknown,
			source: stored!.source,
		};
		expect(isMediaScopedToConversation(record, CONVERSATION)).toBe(true);
		expect(isMediaScopedToConversation(record, "durable-other")).toBe(false);
		expect(stored?.metadataJson).not.toContain(tmpdir());
		// The file stays on disk, so its stored copy is temporary.
		expect(Date.parse(stored?.expiresAt ?? "")).toBeGreaterThan(Date.now());
	});

	test("still attaches an image without a media store", async () => {
		const { directory, root } = await createFixture();
		const path = join(root, "pixel.png");
		await fs.writeFile(path, PNG);
		const handle = await fs.open(path, "r");
		try {
			const opened = await readLocalMediaFile({
				conversationId: CONVERSATION,
				handle,
				media: undefined,
				path,
				sizeBytes: PNG.byteLength,
			});
			expect(opened?.image?.data).toBe(PNG_BASE64);
			expect(opened?.summary.mediaId).toBeUndefined();
		} finally {
			await handle.close();
		}
		expect(await fs.readdir(directory)).not.toContain("blobs");
	});

	test("leaves text to the caller even when it opens like a media file", async () => {
		const { database, read } = await createFixture();
		for (const [name, content] of [
			["notes.txt", "ID3 is a decision tree algorithm"],
			["formats.md", "GIF89a is the animated GIF signature"],
			["empty.txt", ""],
			// A three-byte character straddles the inspected head.
			["long.txt", `${"a".repeat(8_191)}例え`],
		] as const) {
			expect(await read(name, Buffer.from(content))).toBeUndefined();
		}
		expect(await read("legacy.txt", Buffer.from([0xc4, 0xe3, 0xba, 0xc3]))).toBeUndefined();
		expect(await database.select().from(mediaTable)).toEqual([]);
	});

	test("returns a mediaId without inline bytes for audio, video, PDF, and oversized images", async () => {
		const { read } = await createFixture();
		const wav = Buffer.concat([
			Buffer.from("RIFF\u0010\u0000\u0000\u0000WAVEfmt "),
			Buffer.alloc(8),
		]);
		const mp4 = Buffer.concat([
			Buffer.from([0, 0, 0, 24]),
			Buffer.from("ftypisom"),
			Buffer.alloc(12),
		]);
		const large = Buffer.concat([PNG, Buffer.alloc(LOCAL_IMAGE_INLINE_MAX_BYTES)]);
		for (const [name, bytes, kind] of [
			["voice.wav", wav, "audio"],
			["clip.mp4", mp4, "video"],
			["paper.pdf", Buffer.from("%PDF-1.7\n"), "file"],
			["large.png", large, "image"],
		] as const) {
			const opened = await read(name, bytes);
			expect(opened?.image).toBeUndefined();
			expect(opened?.summary.kind).toBe(kind);
			expect(typeof opened?.summary.mediaId).toBe("string");
		}
	});

	test("converts a HEIC image to JPEG with every tile and the right orientation", async () => {
		const { media, read } = await createFixture();
		const photo = await read("photo.heic", TILED_HEIC);
		expect(photo?.summary).toMatchObject({
			bytes: TILED_HEIC.byteLength,
			convertedFrom: "image/heic",
			kind: "image",
			mimeType: "image/jpeg",
		});
		const photoBytes = Buffer.from(photo?.image?.data ?? "", "base64");
		const pixels = await inspectJpeg(photoBytes);
		expect(pixels).toMatchObject({ height: 128, width: 64 });
		expect(pixels.top[2]).toBeGreaterThan(200);
		expect(pixels.top[0]).toBeLessThan(60);
		expect(pixels.bottom[0]).toBeGreaterThan(200);
		expect(pixels.bottom[2]).toBeLessThan(60);
		// Other media tools get the converted image too.
		const stored = await media.findById(photo?.summary.mediaId ?? "");
		expect(stored?.mimeType).toBe("image/jpeg");
		expect(Buffer.from(await media.readBytes(stored!.sha256))).toEqual(photoBytes);
	});

	test("converts an AVIF image to JPEG", async () => {
		const { read } = await createFixture();
		const avif = await read("picture.avif", AVIF);
		expect(avif?.summary).toMatchObject({ convertedFrom: "image/avif", mimeType: "image/jpeg" });
		expect(await inspectJpeg(Buffer.from(avif?.image?.data ?? "", "base64"))).toMatchObject({
			height: 32,
			width: 64,
		});
	});

	test("describes a damaged HEIC file without storing it", async () => {
		const { database, read } = await createFixture();
		const damaged = await read("broken.heic", TILED_HEIC.subarray(0, 300));
		expect(damaged?.image).toBeUndefined();
		expect(damaged?.summary).toMatchObject({ kind: "binary", mimeType: "image/heic" });
		expect(damaged?.summary.note).toContain("Convert it to PNG or JPEG");
		expect(await database.select().from(mediaTable)).toEqual([]);
	});

	test("describes unsupported binaries without storing them and rejects oversized media", async () => {
		const { database, read } = await createFixture();
		const unknown = await read("state.bin", Buffer.from([1, 0, 2, 0]));
		expect(unknown?.summary).toMatchObject({ kind: "binary" });
		await expect(
			read("huge.png", Buffer.concat([PNG, Buffer.alloc(LOCAL_MEDIA_MAX_BYTES)])),
		).rejects.toThrow("byte limit");
		expect(await database.select().from(mediaTable)).toEqual([]);
	});
});

describe("admin_host on media files", () => {
	test("read attaches the image, audits only identifiers, and keeps the root confinement", async () => {
		const { database, directory, media, root } = await createFixture();
		await fs.writeFile(join(root, "shot.png"), PNG);
		await fs.writeFile(join(directory, "outside.png"), PNG);
		await fs.symlink(join(directory, "outside.png"), join(root, "link.png"));
		const audits: AuditEntry[] = [];
		let isAdmin = false;
		const tool = createAdminHostToolRegistration({
			allowedRoots: [root],
			gate: new ToolPolicyGate({
				audit: createServerAuditSink((entry) => {
					audits.push(entry);
				}),
			}),
			logger: createLogger({ level: "error", sink: () => {} }),
			// Larger than the text limit, so media must not be subject to it.
			maxFileBytes: 16,
			media,
			resolveAuthChain: async () =>
				buildRootAuthChainFromCaller({
					caller: { chatKind: "webui", isAdmin },
					rootConversationId: CONVERSATION,
					surface: "chat",
				}),
		});
		const denied = await execute(tool, { action: "read", path: "shot.png" });
		expect(denied.isError).toBe(true);
		expect(denied.output).toHaveLength(1);
		expect(await database.select().from(mediaTable)).toEqual([]);

		isAdmin = true;
		const opened = await execute(tool, { action: "read", path: "shot.png" });
		expect(opened.output[1]).toEqual({ data: PNG_BASE64, mimeType: "image/png", type: "image" });
		expect(summaryOf(opened)).toMatchObject({ kind: "image", ok: true });
		expect(audits.at(-1)).toMatchObject({
			payload: { outcome: { mediaId: summaryOf(opened).mediaId } },
			result: "ok",
		});
		expect(JSON.stringify([audits, opened.output[0]])).not.toContain(PNG_BASE64);

		const escaped = await execute(tool, { action: "read", path: "link.png" });
		expect(escaped.output).toHaveLength(1);
		expect(summaryOf(escaped)).toMatchObject({ ok: false });
	});
});

type CapturedRequest = { readonly messages?: readonly Record<string, unknown>[] };

async function createChat(lifecycle: TsukaimaLifecycle, title: string) {
	const host = lifecycle.conversationHost;
	const database = lifecycle.domainDatabase;
	if (host === undefined || database === undefined) throw new Error("lifecycle not ready");
	const durableConversationId = await host.createConversation();
	const chatId = randomUUID();
	const sessionId = randomUUID();
	const now = new Date().toISOString();
	const shared = { createdAt: now, kind: "webui" as const, title, updatedAt: now };
	await database.insert(chatObjects).values({ ...shared, id: chatId });
	await database
		.insert(conversations)
		.values({ ...shared, chatObjectId: chatId, durableConversationId, id: sessionId });
	return { durableConversationId, sessionId };
}

const envelope = (text: string): MessageEnvelope => ({
	channelId: "webui",
	channelKind: "webui",
	conversationKey: { kind: "webui", peerId: "synthetic-admin" },
	id: randomUUID(),
	mentions: [],
	parts: [{ text, type: "text" }],
	sender: { displayName: "Synthetic admin", id: "synthetic-admin", platformId: "synthetic-admin" },
	source: { messageId: randomUUID(), receivedAtMs: Date.now(), timestampMs: Date.now() },
});

describe("local image reads end to end", () => {
	test("the model sees a local image and media tools accept its mediaId without any chat message", async () => {
		const directory = await temporaryDirectory();
		const captured: CapturedRequest[] = [];
		const calls = [
			{ arguments: { names: ["admin_host"] }, name: "tool_search" },
			{ arguments: { action: "read", path: "../files/shot.png" }, name: "admin_host" },
			{ arguments: { action: "read", path: "../private.png" }, name: "admin_host" },
		];
		const model = createAdapterBackedModelPort({
			adapterPort: {
				resolveAdapter: async (input) => ({
					adapter: createOpenAICompatibleAdapter(input.modelId, {
						apiKey: "test-key",
						baseURL: "http://capture.invalid/v1",
						fetch: (async (_input, init) => {
							const call = calls[captured.length];
							captured.push(JSON.parse(String(init?.body ?? "{}")) as CapturedRequest);
							const message =
								call === undefined
									? { content: "done" }
									: {
											content: null,
											tool_calls: [
												{
													function: {
														arguments: JSON.stringify(call.arguments),
														name: call.name,
													},
													id: `call_${captured.length}`,
													type: "function",
												},
											],
										};
							return Response.json({
								choices: [{ finish_reason: call === undefined ? "stop" : "tool_calls", message }],
								id: `resp-${captured.length}`,
								model: "capture-vision-model",
								usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
							});
						}) as typeof fetch,
					}),
					modelId: input.modelId,
					providerId: input.providerId,
					supportsReasoning: false,
				}),
			},
			api: "openai-compatible",
			baseUrl: "http://capture.invalid/v1",
			models: [
				{
					capabilities: ["basic-chat", "tool-use", MODEL_CAPABILITIES.imageInput],
					id: "capture-vision-model",
					input: ["text", "image"],
				},
			],
			providerId: "openai-compatible",
		});
		const { lifecycle } = createApp(
			{
				TSUKAIMA_DATA_DIR: directory,
				TSUKAIMA_PORT: "7420",
				TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
			},
			{ model },
		);
		await lifecycle.start();
		cleanups.push(() => lifecycle.stop());
		// Startup creates `files/`, so an administrator can drop a picture in right away.
		await fs.writeFile(join(directory, "files", "shot.png"), PNG);
		await fs.writeFile(join(directory, "private.png"), PNG);
		const chat = await createChat(lifecycle, "Synthetic local image chat");

		await lifecycle.conversationHost!.append({
			conversationId: chat.durableConversationId,
			envelope: envelope("What does shot.png show?"),
			forceSubmit: true,
			submittedAtMs: Date.now(),
		});
		const deadline = Date.now() + 10_000;
		while (captured.length < 4 && Date.now() < deadline) await Bun.sleep(20);
		expect(JSON.stringify(captured[2]?.messages)).toContain(`data:image/png;base64,${PNG_BASE64}`);

		// The data directory itself stays closed.
		expect(JSON.stringify(captured[3]?.messages)).toContain("outside allowed roots");

		const [stored] = await lifecycle
			.domainDatabase!.select()
			.from(mediaTable)
			.where(eq(mediaTable.kind, "image"));
		if (stored === undefined) throw new Error("local image was not stored");
		lifecycle.pluginHost.registerModelProvider("synthetic-vision", {
			complete: async () => ({
				modelId: "vision",
				providerId: "synthetic-vision",
				text: "A single pixel.",
			}),
			createPort: () => {
				throw new Error("chat port unused");
			},
			id: "synthetic-vision",
			isConfigured: () => true,
			listModels: () => [
				{ capabilities: [MODEL_CAPABILITIES.imageInput], id: "vision", input: ["text", "image"] },
			],
		} as PluginModelProvider);
		const inspect = async (conversationId: string) => {
			const outcome = await lifecycle.pluginHost.invokeTool(
				"media-understanding.inspect",
				{ mediaId: stored.id },
				{ conversationId },
			);
			return outcome.ok ? (outcome.result.content[0]?.text ?? "") : outcome.reason;
		};
		expect(await inspect(chat.durableConversationId)).toContain("A single pixel.");
		const other = await createChat(lifecycle, "Synthetic unrelated chat");
		expect(await inspect(other.durableConversationId)).toContain("media_not_in_conversation");

		// The conversation history still names the copy, which must not keep it forever.
		await lifecycle
			.domainDatabase!.update(mediaTable)
			.set({ expiresAt: "2020-01-01T00:00:00.000Z" })
			.where(eq(mediaTable.id, stored.id));
		expect(await lifecycle.mediaRetention.runNow()).toMatchObject({ deleted: 1, kept: 0 });
		expect(await inspect(chat.durableConversationId)).toContain("media_not_found");
	});
});
