import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { migrateDomainDatabase, openDomainDatabase, type TsukaimaDatabase } from "@tsukaima/db";
import { resolveMediaLocalFileAllowedRoots } from "../src/lifecycle.ts";
import { createLogger } from "../src/logging.ts";
import { MediaService } from "../src/services/media-service.ts";
import { createPluginMediaBridge } from "../src/services/plugin-media.ts";

const directories: string[] = [];
const logger = createLogger({ level: "error", target: "tsukaima::test" });

const SAMPLE_PNG = Uint8Array.from(
	Buffer.from(
		"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fccfc0500f000485018084a98c210000000049454e44ae426082",
		"hex",
	),
);

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function openFixture(): Promise<{
	database: TsukaimaDatabase;
	directory: string;
	service: MediaService;
}> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-plugin-media-"));
	directories.push(directory);
	const database = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(database);
	const service = new MediaService({
		blobsDir: join(directory, "blobs"),
		database: () => database,
		logger,
	});
	return { database, directory, service };
}

describe("createPluginMediaBridge MCP staging and local ingestion", () => {
	test("stageToTempFile enforces media.read, creates temp file outside repo with MIME ext, and cleans up idempotently", async () => {
		const { database, directory, service } = await openFixture();
		try {
			const stored = await service.store({
				bytes: SAMPLE_PNG,
				kind: "image",
				mimeType: "image/png",
				source: "channel",
			});

			const writerOnly = createPluginMediaBridge(service, "mcp", ["media.write"]);
			await expect(writerOnly.stageToTempFile?.(stored.id)).rejects.toThrow("media.read");

			const stagingDir = join(directory, "staging");
			const bridge = createPluginMediaBridge(service, "mcp", ["media.read", "media.write"], {
				stagingDir,
			});
			const staged = await bridge.stageToTempFile!(stored.id, { filenameHint: "Chat Photo!" });

			expect(staged.mediaId).toBe(stored.id);
			expect(staged.mimeType).toBe("image/png");
			expect(staged.sizeBytes).toBe(SAMPLE_PNG.byteLength);
			expect(staged.filePath.startsWith(resolve(stagingDir))).toBe(true);
			expect(staged.filePath.startsWith(resolve(process.cwd()))).toBe(false);
			expect(basename(staged.filePath)).toMatch(/^Chat-Photo-[0-9a-f]{32}\.png$/u);
			expect(new Uint8Array(await fs.readFile(staged.filePath))).toEqual(SAMPLE_PNG);

			await staged.cleanup();
			expect(existsSync(staged.filePath)).toBe(false);
			await expect(staged.cleanup()).resolves.toBeUndefined();
		} finally {
			database.$client.close();
		}
	});

	test("storeFromLocalFile enforces media.write, containment inside allowed roots, symlink escape rejection, and size limits", async () => {
		const { database, directory, service } = await openFixture();
		try {
			const allowedRoot = join(directory, "mcp-output");
			const outsideRoot = await fs.mkdtemp(join(tmpdir(), "tsukaima-outside-"));
			directories.push(outsideRoot);
			await fs.mkdir(allowedRoot, { recursive: true });

			const allowedFile = join(allowedRoot, "render.png");
			await fs.writeFile(allowedFile, SAMPLE_PNG);
			const outsideFile = join(outsideRoot, "secret.png");
			await fs.writeFile(outsideFile, SAMPLE_PNG);
			const symlinkEscape = join(allowedRoot, "escape.png");
			await fs.symlink(outsideFile, symlinkEscape);

			const readerOnly = createPluginMediaBridge(service, "mcp", ["media.read"], {
				localFileAllowedRoots: [allowedRoot],
			});
			await expect(
				readerOnly.storeFromLocalFile?.(allowedFile, { kind: "image", source: "generated" }),
			).rejects.toThrow("media.write");

			const bridge = createPluginMediaBridge(service, "mcp", ["media.read", "media.write"], {
				localFileAllowedRoots: [allowedRoot],
				maxLocalFileBytes: 128,
			});

			const ingested = await bridge.storeFromLocalFile!(allowedFile, {
				kind: "image",
				source: "generated",
			});
			expect(ingested.kind).toBe("image");
			expect(ingested.mimeType).toBe("image/png");
			expect(ingested.source).toBe("generated");
			expect(await bridge.readBytes(ingested.id)).toEqual(SAMPLE_PNG);

			await expect(
				bridge.storeFromLocalFile!(outsideFile, { kind: "image", source: "generated" }),
			).rejects.toThrow("outside allowed roots");

			await expect(
				bridge.storeFromLocalFile!(symlinkEscape, { kind: "image", source: "generated" }),
			).rejects.toThrow();

			const oversizedFile = join(allowedRoot, "too-big.png");
			await fs.writeFile(oversizedFile, new Uint8Array(256).fill(0x41));
			await expect(
				bridge.storeFromLocalFile!(oversizedFile, { kind: "image", source: "generated" }),
			).rejects.toThrow("exceeds 128 byte limit");
		} finally {
			database.$client.close();
		}
	});

	test("resolveMediaLocalFileAllowedRoots permits worktree and sandbox-workspace videos while excluding dataDir root", async () => {
		const { database, directory, service } = await openFixture();
		try {
			const sampleMp4 = Uint8Array.from(
				Buffer.from("000000186674797069736f6d0000020069736f6d69736f32", "hex"),
			);
			const worktreeOut = join(directory, "worktrees", "task-1", "output");
			const sandboxOut = join(directory, "sandbox-workspaces", "session-1", "output");
			const secretsDir = join(directory, "secrets");
			await fs.mkdir(worktreeOut, { recursive: true });
			await fs.mkdir(sandboxOut, { recursive: true });
			await fs.mkdir(secretsDir, { recursive: true });

			const worktreeVideo = join(worktreeOut, "clip.mp4");
			const sandboxVideo = join(sandboxOut, "clip.mp4");
			const disallowedFile = join(secretsDir, "private.mp4");
			const worktreeSymlink = join(worktreeOut, "escape.mp4");
			await fs.writeFile(worktreeVideo, sampleMp4);
			await fs.writeFile(sandboxVideo, sampleMp4);
			await fs.writeFile(disallowedFile, sampleMp4);
			await fs.symlink(disallowedFile, worktreeSymlink);

			const roots = resolveMediaLocalFileAllowedRoots(directory);
			expect(roots).toContain(join(directory, "worktrees"));
			expect(roots).toContain(join(directory, "sandbox-workspaces"));
			expect(roots).not.toContain(directory);

			// Filter out OS tmpdir() because the test fixture directory itself lives under tmpdir().
			const dataDirRoots = roots.filter((root) => root !== tmpdir());
			const bridge = createPluginMediaBridge(
				service,
				"onebot-napcat",
				["media.read", "media.write"],
				{
					localFileAllowedRoots: dataDirRoots,
				},
			);

			const fromWorktree = await bridge.storeFromLocalFile!(worktreeVideo, {
				kind: "video",
				source: "generated",
			});
			expect(fromWorktree.kind).toBe("video");
			expect(fromWorktree.mimeType).toBe("video/mp4");
			expect(await bridge.readBytes(fromWorktree.id)).toEqual(sampleMp4);

			const fromSandbox = await bridge.storeFromLocalFile!(sandboxVideo, {
				kind: "video",
				source: "generated",
			});
			expect(fromSandbox.kind).toBe("video");
			expect(fromSandbox.mimeType).toBe("video/mp4");

			await expect(
				bridge.storeFromLocalFile!(disallowedFile, { kind: "video", source: "generated" }),
			).rejects.toThrow("outside allowed roots");
			await expect(
				bridge.storeFromLocalFile!(worktreeSymlink, { kind: "video", source: "generated" }),
			).rejects.toThrow();
		} finally {
			database.$client.close();
		}
	});

	test("sniffs octet-stream video uploads and stages them with .mp4 extension", async () => {
		const { database, directory, service } = await openFixture();
		try {
			const sampleMp4 = new Uint8Array([
				0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x00, 0x00, 0x00,
				0x00,
			]);
			const stored = await service.storeFetchedBytes(sampleMp4, {
				kind: "video",
				mimeType: "application/octet-stream",
				source: "channel",
			});
			expect(stored.mimeType).toBe("video/mp4");

			const legacyOctet = await service.store({
				bytes: new Uint8Array([
					0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02,
					0x00,
				]),
				kind: "video",
				mimeType: "application/octet-stream",
				source: "channel",
			});
			const bridge = createPluginMediaBridge(service, "mcp", ["media.read"], {
				stagingDir: join(directory, "staging"),
			});
			const staged = await bridge.stageToTempFile!(legacyOctet.id, { filenameHint: "url" });
			try {
				expect(staged.mimeType).toBe("video/mp4");
				expect(basename(staged.filePath)).toMatch(/^url-[0-9a-f]{32}\.mp4$/u);
			} finally {
				await staged.cleanup();
			}
		} finally {
			database.$client.close();
		}
	});
});
