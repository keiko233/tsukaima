import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, relative } from "node:path";
import { mcpMediaBridgeResultSchema, mcpServerSnapshotSchema } from "@tsukaima/contracts";
import {
	createPluginContext,
	LocalStorageBridge,
	type PluginContext,
	type PluginMediaApi,
	type PluginMediaRecord,
} from "@tsukaima/sdk";
import { McpMediaBridge, mcpManifest, mcpPlugin } from "./index.ts";
import { hasMediaInputSchema } from "./media-bridge.ts";

const MEDIA_FIXTURE = new URL("./fixtures/mcp-media-stdio-server.ts", import.meta.url).pathname;

const SAMPLE_PNG_BYTES = Buffer.from(
	[
		"89504e470d0a1a0a0000000d4948445200000001",
		"0000000108060000001f15c4890000000d494441",
		"5478da63fccfc0500f000485018084a98c210000",
		"000049454e44ae426082",
	].join(""),
	"hex",
);

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

class InMemoryMediaApi implements PluginMediaApi {
	readonly #records = new Map<
		string,
		{ readonly bytes: Uint8Array; readonly record: PluginMediaRecord }
	>();
	readonly #stagingDir: string;
	readonly #allowedRoot: string;

	constructor(stagingDir: string, allowedRoot: string) {
		this.#stagingDir = stagingDir;
		this.#allowedRoot = allowedRoot;
	}

	async store(input: Parameters<PluginMediaApi["store"]>[0]): Promise<PluginMediaRecord> {
		const bytes = new Uint8Array(input.bytes);
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const existing = [...this.#records.values()].find((entry) => entry.record.sha256 === sha256);
		if (existing !== undefined) {
			// The host merges conversation metadata onto the row it deduplicates to.
			const record = { ...existing.record, metadata: input.metadata ?? existing.record.metadata };
			this.#records.set(record.id, { ...existing, record });
			return record;
		}
		const id = `media-${randomUUID()}`;
		const record: PluginMediaRecord = {
			createdAt: new Date().toISOString(),
			durationMs: input.durationMs ?? null,
			expiresAt: input.expiresAt ?? null,
			height: input.height ?? null,
			id,
			kind: input.kind,
			...(input.metadata === undefined ? {} : { metadata: input.metadata }),
			mimeType: input.mimeType ?? "image/png",
			sha256,
			sizeBytes: bytes.byteLength,
			source: input.source ?? "generated",
			width: input.width ?? null,
		};
		this.#records.set(id, { bytes, record });
		return record;
	}

	async storeFromLocalFile(
		filePath: string,
		input: Parameters<NonNullable<PluginMediaApi["storeFromLocalFile"]>>[1],
	): Promise<PluginMediaRecord> {
		const realTarget = await realpath(filePath);
		const realRoot = await realpath(this.#allowedRoot);
		const rel = relative(realRoot, realTarget);
		if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
			throw new Error("Local media file is outside allowed roots");
		}
		const bytes = await readFile(realTarget);
		const ext = extname(realTarget).toLowerCase();
		const mimeByExt: Record<string, string> = {
			".mp3": "audio/mpeg",
			".mp4": "video/mp4",
			".png": "image/png",
			".webp": "image/webp",
		};
		return await this.store({
			...input,
			bytes,
			mimeType: input.mimeType ?? mimeByExt[ext] ?? "application/octet-stream",
		});
	}

	async stageToTempFile(mediaId: string) {
		const entry = this.#records.get(mediaId);
		if (entry === undefined) throw new Error(`Media not found: ${mediaId}`);
		await mkdir(this.#stagingDir, { recursive: true });
		const ext = entry.record.mimeType === "image/webp" ? ".webp" : ".png";
		const filePath = join(this.#stagingDir, `staged-${randomUUID()}${ext}`);
		await writeFile(filePath, entry.bytes);
		let cleaned = false;
		return {
			cleanup: async () => {
				if (cleaned) return;
				cleaned = true;
				await rm(filePath, { force: true });
			},
			expiresAtMs: Date.now() + 60_000,
			filePath,
			mediaId: entry.record.id,
			mimeType: entry.record.mimeType,
			sizeBytes: entry.bytes.byteLength,
		};
	}

	async findById(mediaId: string): Promise<PluginMediaRecord | undefined> {
		return this.#records.get(mediaId)?.record;
	}

	async findBySha(sha256: string): Promise<PluginMediaRecord | undefined> {
		return [...this.#records.values()].find((entry) => entry.record.sha256 === sha256)?.record;
	}

	async readBytes(mediaId: string): Promise<Uint8Array> {
		const entry = this.#records.get(mediaId);
		if (entry === undefined) throw new Error(`Media not found: ${mediaId}`);
		return entry.bytes;
	}
}

function makeContext(media: PluginMediaApi): PluginContext {
	return createPluginContext({
		grantedPermissions: mcpManifest.permissions,
		manifest: mcpManifest,
		media,
		pluginId: "mcp",
		storage: new LocalStorageBridge(),
	});
}

function rpc(context: PluginContext, method: string, input?: unknown): Promise<unknown> {
	const shortName = method.startsWith("mcp.") ? method.slice(4) : method;
	return (
		context.rpc as unknown as {
			invoke(method: string, input?: unknown): Promise<unknown>;
		}
	).invoke(shortName, input);
}

describe("MCP <-> MediaStore bridge", () => {
	test("manifest matches tsukaima.plugin.json and grants media.read and media.write", async () => {
		const packaged = JSON.parse(
			await readFile(new URL("../tsukaima.plugin.json", import.meta.url), "utf8"),
		) as unknown;
		expect(mcpManifest).toMatchObject(packaged as Record<string, unknown>);
		expect(mcpManifest.permissions).toContain("media.read");
		expect(mcpManifest.permissions).toContain("media.write");
	});

	test("stages tsukaima://media URIs and canonical mediaId fields without corrupting ordinary strings", async () => {
		const root = await makeTempDir("tsukaima-mcp-bridge-unit-");
		const stagingDir = join(root, "staging");
		const media = new InMemoryMediaApi(stagingDir, root);
		const stored = await media.store({
			bytes: SAMPLE_PNG_BYTES,
			height: 1,
			kind: "image",
			mimeType: "image/png",
			source: "channel",
			width: 1,
		});
		const bridge = new McpMediaBridge(media);

		const staged = await bridge.stageInputArguments({
			imagePath: stored.id,
			images: [`tsukaima://media/${stored.id}`],
			media_id: stored.id,
			nested: {
				prompt: `Analyze tsukaima://media/${stored.id} carefully`,
				reference: "cat.png",
				style: "portrait",
			},
			ordinaryPath: "/tmp/unrelated/image.png",
		});

		try {
			expect(staged.stagedFiles).toHaveLength(1);
			const tempPath = staged.stagedFiles[0]!.filePath;
			expect(existsSync(tempPath)).toBe(true);
			expect(staged.args).toEqual({
				imagePath: tempPath,
				images: [tempPath],
				media_id: tempPath,
				nested: {
					prompt: `Analyze ${tempPath} carefully`,
					reference: "cat.png",
					style: "portrait",
				},
				ordinaryPath: "/tmp/unrelated/image.png",
			});
			expect(await readFile(tempPath)).toEqual(SAMPLE_PNG_BYTES);
		} finally {
			await staged.cleanup();
			await staged.cleanup();
		}

		expect(await readdir(stagingDir)).toEqual([]);
	});

	test("stages mediaIds from array hints, numbered keys, and inline mediaId tags", async () => {
		const root = await makeTempDir("tsukaima-mcp-bridge-hints-");
		const stagingDir = join(root, "staging");
		const media = new InMemoryMediaApi(stagingDir, root);
		const first = await media.store({
			bytes: SAMPLE_PNG_BYTES,
			kind: "image",
			mimeType: "image/png",
			source: "channel",
		});
		const second = await media.store({
			bytes: Buffer.from("second-synthetic-image", "utf8"),
			kind: "image",
			mimeType: "image/png",
			source: "channel",
		});
		const bridge = new McpMediaBridge(media);

		const staged = await bridge.stageInputArguments({
			attachments: [first.id],
			image: `[image mediaId=${second.id}]`,
			image_1: first.id,
			ref_2: second.id,
			reference: `mediaId=${first.id}`,
			reference_images: [first.id, second.id],
		});

		try {
			expect(staged.stagedFiles).toHaveLength(2);
			const firstPath = staged.stagedFiles.find((file) => file.mediaId === first.id)?.filePath;
			const secondPath = staged.stagedFiles.find((file) => file.mediaId === second.id)?.filePath;
			expect(firstPath).toBeDefined();
			expect(secondPath).toBeDefined();
			expect(staged.args).toEqual({
				attachments: [firstPath],
				image: secondPath,
				image_1: firstPath,
				ref_2: secondPath,
				reference: firstPath,
				reference_images: [firstPath, secondPath],
			});
		} finally {
			await staged.cleanup();
		}

		expect(await readdir(stagingDir)).toEqual([]);
	});

	test("detects media input schemas recursively and rejects unrelated properties", () => {
		expect(
			hasMediaInputSchema({
				properties: { prompt: { type: "string" }, reference_images: { type: "array" } },
				type: "object",
			}),
		).toBe(true);
		expect(
			hasMediaInputSchema({
				properties: {
					nested: {
						properties: { image_1: { type: "string" } },
						type: "object",
					},
				},
				type: "object",
			}),
		).toBe(true);
		expect(
			hasMediaInputSchema({
				properties: {
					prompt: { type: "string" },
					senderId: { type: "string" },
					style: { type: "string" },
				},
				type: "object",
			}),
		).toBe(false);
		expect(hasMediaInputSchema(undefined)).toBe(false);
	});

	test("MCP stdio tool reads staged media file and cleans up temp file in finally (including on tool error)", async () => {
		const root = await makeTempDir("tsukaima-mcp-e2e-stage-");
		const stagingDir = join(root, "staging");
		const media = new InMemoryMediaApi(stagingDir, root);
		const inputBytes = Buffer.from("synthetic-image-payload-1234", "utf8");
		const stored = await media.store({
			bytes: inputBytes,
			kind: "image",
			mimeType: "image/png",
			source: "channel",
		});

		const context = makeContext(media);
		await mcpPlugin.setup(context);
		try {
			const snapshot = mcpServerSnapshotSchema.parse(
				await rpc(context, "mcp.create", {
					deferred: true,
					enabled: true,
					id: "media-server",
					name: "Media Fixture MCP",
					surface: "both",
					timeoutMs: 5_000,
					transport: {
						args: [MEDIA_FIXTURE],
						command: process.execPath,
						type: "stdio",
					},
				}),
			);
			expect(snapshot.state).toBe("connected");

			const okResult = await context.tools.invoke(
				"mcp.media-server.inspect_file",
				{
					imagePath: `tsukaima://media/${stored.id}`,
					note: "keep-me",
				},
				{ chatKind: "webui" },
			);
			expect(okResult.ok).toBe(true);
			if (!okResult.ok) throw new Error("expected inspect_file to succeed");
			const parsed = JSON.parse(okResult.result.content[0]?.text ?? "{}") as {
				byteLength: number;
				note: string;
				path: string;
				sha256: string;
			};
			expect(parsed.byteLength).toBe(inputBytes.byteLength);
			expect(parsed.sha256).toBe(stored.sha256);
			expect(parsed.note).toBe("keep-me");
			expect(existsSync(parsed.path)).toBe(false);

			// Error path must still clean up the staged temp file.
			await expect(
				context.tools.invoke(
					"mcp.media-server.fail_with_file",
					{ imagePath: stored.id },
					{ chatKind: "webui" },
				),
			).rejects.toThrow("before failing");
			expect(await readdir(stagingDir)).toEqual([]);
		} finally {
			await mcpPlugin.teardown?.(context);
		}
	});

	test("auto-ingests base64 image blocks and local media file paths into MediaStore and returns canonical mediaIds", async () => {
		const root = await makeTempDir("tsukaima-mcp-e2e-ingest-");
		const stagingDir = join(root, "staging");
		const outputDir = join(root, "outputs");
		const outsideDir = await makeTempDir("tsukaima-mcp-outside-");
		await mkdir(outputDir, { recursive: true });
		const media = new InMemoryMediaApi(stagingDir, root);

		const inputStored = await media.store({
			bytes: Buffer.from([1, 2, 3, 4]),
			kind: "image",
			mimeType: "image/png",
			source: "channel",
		});

		const context = makeContext(media);
		await mcpPlugin.setup(context);
		try {
			await rpc(context, "mcp.create", {
				deferred: true,
				enabled: true,
				id: "media-server",
				name: "Media Fixture MCP",
				surface: "both",
				timeoutMs: 5_000,
				transport: {
					args: [MEDIA_FIXTURE],
					command: process.execPath,
					type: "stdio",
				},
			});

			// 1) Outbound base64 image block
			const inlineResult = await context.tools.invoke(
				"mcp.media-server.render_inline",
				{ inputPath: `tsukaima://media/${inputStored.id}` },
				{ chatKind: "webui" },
			);
			expect(inlineResult.ok).toBe(true);
			if (!inlineResult.ok) throw new Error("expected render_inline to succeed");
			expect(inlineResult.result.images?.[0]?.mimeType).toBe("image/png");
			const summaryText = inlineResult.result.content.at(-1)?.text ?? "";
			expect(summaryText).toContain("MediaStore ingested 1 item(s):");
			const bridgeJson = JSON.parse(summaryText.slice(summaryText.indexOf("{"))) as unknown;
			const parsedBridge = mcpMediaBridgeResultSchema.parse(bridgeJson);
			expect(parsedBridge.stagedInputMediaIds).toEqual([inputStored.id]);
			expect(parsedBridge.ingested).toHaveLength(1);
			const inlineMediaId = parsedBridge.ingested[0]!.mediaId;
			expect(parsedBridge.ingested[0]!.source).toBe("inline-image");
			expect(parsedBridge.ingested[0]!.kind).toBe("image");
			expect(parsedBridge.ingested[0]!.mimeType).toBe("image/png");
			expect(Buffer.from(await media.readBytes(inlineMediaId))).toEqual(SAMPLE_PNG_BYTES);

			// 2) Outbound local media file path in text & JSON
			const fileResult = await context.tools.invoke(
				"mcp.media-server.render_file",
				{ outputDir, responseFormat: "text" },
				{ chatKind: "webui", conversationId: "durable-synthetic" },
			);
			expect(fileResult.ok).toBe(true);
			if (!fileResult.ok) throw new Error("expected render_file to succeed");
			const fileSummary = fileResult.result.content.at(-1)?.text ?? "";
			const fileBridge = mcpMediaBridgeResultSchema.parse(
				JSON.parse(fileSummary.slice(fileSummary.indexOf("{"))),
			);
			expect(fileBridge.ingested).toHaveLength(1);
			expect(fileBridge.ingested[0]!.source).toBe("local-file");
			expect(fileBridge.ingested[0]!.kind).toBe("image");
			expect((await media.findById(fileBridge.ingested[0]!.mediaId))?.metadata).toEqual({
				conversationId: "durable-synthetic",
				conversationIds: ["durable-synthetic"],
			});

			// 3) Disallowed/non-existent paths in text are gracefully ignored without failing
			const outsideImage = join(outsideDir, "blocked.png");
			await writeFile(outsideImage, SAMPLE_PNG_BYTES);
			const bridge = new McpMediaBridge(media);
			const ignored = await bridge.ingestToolOutput({
				content: [
					{
						text: `Missing /tmp/does-not-exist-12345.png and blocked ${outsideImage}`,
						type: "text",
					},
				],
				isError: false,
			});
			expect(ignored.bridge.ingested).toEqual([]);
			expect(ignored.content).toHaveLength(1);

			// 4) Audio/video file paths in JSON are also ingested with matching kind
			const audioPath = join(outputDir, "voice.mp3");
			const videoPath = join(outputDir, "clip.mp4");
			await writeFile(audioPath, Buffer.from("ID3synthetic-mp3"));
			await writeFile(videoPath, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
			const multi = await bridge.ingestToolOutput({
				content: [
					{
						text: JSON.stringify({ audio: `file://${audioPath}`, video: videoPath }),
						type: "text",
					},
				],
				isError: false,
			});
			expect(multi.bridge.ingested.map((item) => item.kind)).toEqual(["audio", "video"]);
		} finally {
			await mcpPlugin.teardown?.(context);
		}
	});
});
