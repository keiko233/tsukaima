import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
	assertPermission,
	type PluginMediaApi,
	type PluginMediaKind,
	type PluginMediaRecord,
	type PluginMediaStageOptions,
	type PluginMediaStoreInput,
	type PluginStagedMediaFile,
} from "@tsukaima/sdk";
import {
	sniffImageMime,
	sniffMimeForKind,
	type MediaKind,
	type MediaService,
	type StoredMedia,
} from "./media-service.ts";

const MEDIA_KINDS: readonly MediaKind[] = ["image", "sticker", "audio", "video", "file"];
const DEFAULT_STAGE_TTL_MS = 5 * 60_000;
const MIN_STAGE_TTL_MS = 1_000;
const MAX_STAGE_TTL_MS = 60 * 60_000;
const DEFAULT_MAX_LOCAL_FILE_BYTES = 25 * 1024 * 1024;

const MIME_TO_EXTENSION: Readonly<Record<string, string>> = {
	"application/json": ".json",
	"application/pdf": ".pdf",
	"audio/aac": ".aac",
	"audio/flac": ".flac",
	"audio/mp4": ".m4a",
	"audio/mpeg": ".mp3",
	"audio/ogg": ".ogg",
	"audio/opus": ".opus",
	"audio/wav": ".wav",
	"audio/webm": ".weba",
	"audio/x-m4a": ".m4a",
	"audio/x-wav": ".wav",
	"image/bmp": ".bmp",
	"image/gif": ".gif",
	"image/jpeg": ".jpg",
	"image/png": ".png",
	"image/svg+xml": ".svg",
	"image/webp": ".webp",
	"text/plain": ".txt",
	"video/mp4": ".mp4",
	"video/quicktime": ".mov",
	"video/webm": ".webm",
	"video/x-flv": ".flv",
	"video/x-matroska": ".mkv",
	"video/x-msvideo": ".avi",
};

const EXTENSION_TO_MIME: Readonly<
	Record<string, { readonly kind: PluginMediaKind; readonly mimeType: string }>
> = {
	".aac": { kind: "audio", mimeType: "audio/aac" },
	".avi": { kind: "video", mimeType: "video/x-msvideo" },
	".bmp": { kind: "image", mimeType: "image/bmp" },
	".flac": { kind: "audio", mimeType: "audio/flac" },
	".gif": { kind: "image", mimeType: "image/gif" },
	".jpeg": { kind: "image", mimeType: "image/jpeg" },
	".jpg": { kind: "image", mimeType: "image/jpeg" },
	".json": { kind: "file", mimeType: "application/json" },
	".m4a": { kind: "audio", mimeType: "audio/mp4" },
	".mkv": { kind: "video", mimeType: "video/x-matroska" },
	".mov": { kind: "video", mimeType: "video/quicktime" },
	".mp3": { kind: "audio", mimeType: "audio/mpeg" },
	".mp4": { kind: "video", mimeType: "video/mp4" },
	".oga": { kind: "audio", mimeType: "audio/ogg" },
	".ogg": { kind: "audio", mimeType: "audio/ogg" },
	".opus": { kind: "audio", mimeType: "audio/opus" },
	".pdf": { kind: "file", mimeType: "application/pdf" },
	".png": { kind: "image", mimeType: "image/png" },
	".svg": { kind: "image", mimeType: "image/svg+xml" },
	".txt": { kind: "file", mimeType: "text/plain" },
	".wav": { kind: "audio", mimeType: "audio/wav" },
	".webm": { kind: "video", mimeType: "video/webm" },
	".webp": { kind: "image", mimeType: "image/webp" },
};

export interface PluginMediaBridgeOptions {
	/** Default TTL in ms for `stageToTempFile`. Defaults to 5 minutes. */
	readonly defaultStageTtlMs?: number | undefined;
	/** Allowed directory roots for `storeFromLocalFile`. Defaults to `[<blobsDir>/../mcp, tmpdir()]`. */
	readonly localFileAllowedRoots?: readonly string[] | undefined;
	/** Maximum byte length accepted by `storeFromLocalFile`. Defaults to 25 MiB. */
	readonly maxLocalFileBytes?: number | undefined;
	/** Host-managed temp directory for `stageToTempFile`. Defaults to `<blobsDir>/../tmp/mcp-media`. */
	readonly stagingDir?: string | undefined;
}

function mediaKind(value: PluginMediaStoreInput["kind"]): MediaKind {
	return MEDIA_KINDS.includes(value) ? value : "file";
}

function extensionForMime(mimeType: string): string {
	const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
	return MIME_TO_EXTENSION[normalized] ?? ".bin";
}

function sanitizeStem(hint: string | undefined): string {
	if (hint === undefined) return "media";
	const cleaned = hint
		.trim()
		.replace(/[^a-zA-Z0-9_-]+/gu, "-")
		.replace(/^-+|-+$/gu, "")
		.slice(0, 32);
	return cleaned.length > 0 ? cleaned : "media";
}

/** MIME type of an image, audio, video, or PDF file from its leading bytes. */
export function sniffMagicMime(bytes: Uint8Array, ext: string): string | undefined {
	const imageMime = sniffImageMime(bytes);
	if (imageMime !== undefined) return imageMime;
	if (
		bytes.byteLength >= 4 &&
		bytes[0] === 0x4f &&
		bytes[1] === 0x67 &&
		bytes[2] === 0x67 &&
		bytes[3] === 0x53
	) {
		return "audio/ogg";
	}
	if (
		bytes.byteLength >= 4 &&
		bytes[0] === 0x66 &&
		bytes[1] === 0x4c &&
		bytes[2] === 0x61 &&
		bytes[3] === 0x43
	) {
		return "audio/flac";
	}
	if (
		bytes.byteLength >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x41 &&
		bytes[10] === 0x56 &&
		bytes[11] === 0x45
	) {
		return "audio/wav";
	}
	if (
		(bytes.byteLength >= 3 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) ||
		(bytes.byteLength >= 2 &&
			bytes[0] === 0xff &&
			(bytes[1] === 0xfb || bytes[1] === 0xf3 || bytes[1] === 0xf2))
	) {
		return "audio/mpeg";
	}
	if (
		bytes.byteLength >= 8 &&
		bytes[4] === 0x66 &&
		bytes[5] === 0x74 &&
		bytes[6] === 0x79 &&
		bytes[7] === 0x70
	) {
		return ext === ".m4a" ? "audio/mp4" : "video/mp4";
	}
	if (
		bytes.byteLength >= 4 &&
		bytes[0] === 0x1a &&
		bytes[1] === 0x45 &&
		bytes[2] === 0xdf &&
		bytes[3] === 0xa3
	) {
		return ext === ".mkv" ? "video/x-matroska" : "video/webm";
	}
	if (
		bytes.byteLength >= 5 &&
		bytes[0] === 0x25 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x44 &&
		bytes[3] === 0x46 &&
		bytes[4] === 0x2d
	) {
		return "application/pdf";
	}
	return undefined;
}

function isStrictlyInsideRoot(realRoot: string, realTarget: string): boolean {
	const rel = relative(realRoot, realTarget);
	return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

async function assertNoSymlinksInsideRoot(root: string, candidatePath: string): Promise<void> {
	const resolvedRoot = resolve(root);
	const resolvedTarget = resolve(candidatePath);
	let current = resolvedTarget;
	while (true) {
		const stats = await lstat(current);
		if (stats.isSymbolicLink()) {
			throw new Error("Symlinks are not permitted in local media paths");
		}
		if (current === resolvedRoot) break;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
}

async function validateLocalFilePath(
	filePath: string,
	allowedRoots: readonly string[],
): Promise<string> {
	if (filePath.length === 0 || filePath.includes("\0")) {
		throw new Error("Invalid local media file path");
	}
	if (!isAbsolute(filePath)) {
		throw new Error("Local media file path must be absolute");
	}
	if (allowedRoots.length === 0) {
		throw new Error("No allowed local file roots configured");
	}

	const resolvedRoots: Array<{ readonly raw: string; readonly real: string }> = [];
	for (const root of allowedRoots) {
		try {
			resolvedRoots.push({ raw: resolve(root), real: await realpath(root) });
		} catch {
			// Skip roots that do not exist on disk yet.
		}
	}
	if (resolvedRoots.length === 0) {
		throw new Error("Local media file is outside allowed roots");
	}

	const realTarget = await realpath(filePath);
	const matchedRoot = resolvedRoots.find((root) => isStrictlyInsideRoot(root.real, realTarget));
	if (matchedRoot === undefined) {
		throw new Error("Local media file is outside allowed roots");
	}

	// Reject symlinks anywhere inside the allowed root along the original candidate path.
	const normalizedCandidate = resolve(filePath);
	if (isStrictlyInsideRoot(matchedRoot.raw, normalizedCandidate)) {
		await assertNoSymlinksInsideRoot(matchedRoot.raw, normalizedCandidate);
	} else if (isStrictlyInsideRoot(matchedRoot.real, normalizedCandidate)) {
		await assertNoSymlinksInsideRoot(matchedRoot.real, normalizedCandidate);
	} else {
		// Candidate pointed into a symlinked parent or root that resolved inside `realTarget` only after symlink traversal.
		const candidateStats = await lstat(normalizedCandidate).catch(() => undefined);
		if (candidateStats?.isSymbolicLink()) {
			throw new Error("Symlinks are not permitted in local media paths");
		}
		throw new Error("Local media file is outside allowed roots");
	}

	return realTarget;
}

/**
 * Secret-free projection of a canonical media row. `sourceUrl` and any blob path are omitted
 * so plugin code only receives stable identifiers and content metadata.
 */
function parseStoredMetadata(raw: string | null): unknown {
	if (raw === null || raw.trim().length === 0) return undefined;
	try {
		return JSON.parse(raw) as unknown;
	} catch {
		return undefined;
	}
}

function toRecord(media: StoredMedia): PluginMediaRecord {
	const metadata = parseStoredMetadata(media.metadataJson);
	return {
		createdAt: media.createdAt,
		durationMs: media.durationMs,
		expiresAt: media.expiresAt,
		height: media.height,
		id: media.id,
		kind: media.kind,
		...(metadata === undefined ? {} : { metadata }),
		mimeType: media.mimeType,
		sha256: media.sha256,
		sizeBytes: media.sizeBytes,
		source: media.source,
		width: media.width,
	};
}

/**
 * Permission-checked facade over the host `MediaService`. The plugin never sees filesystem
 * paths, remote URLs, or raw credentials; every call is checked against its manifest grants.
 */
export function createPluginMediaBridge(
	media: MediaService,
	pluginId: string,
	grantedPermissions: readonly string[],
	options: PluginMediaBridgeOptions = {},
): PluginMediaApi {
	const requireRead = () => assertPermission(grantedPermissions, "media.read", pluginId);
	const requireWrite = () => assertPermission(grantedPermissions, "media.write", pluginId);
	const stagingDir = options.stagingDir ?? resolve(media.blobsDir, "..", "tmp", "mcp-media");
	const defaultStageTtlMs = Math.max(
		MIN_STAGE_TTL_MS,
		Math.min(options.defaultStageTtlMs ?? DEFAULT_STAGE_TTL_MS, MAX_STAGE_TTL_MS),
	);
	const allowedRoots = options.localFileAllowedRoots ?? [
		resolve(media.blobsDir, "..", "mcp"),
		tmpdir(),
	];
	const maxLocalFileBytes = options.maxLocalFileBytes ?? DEFAULT_MAX_LOCAL_FILE_BYTES;
	const activeStaged = new Map<
		string,
		{
			readonly expiresAtMs: number;
			readonly filePath: string;
			readonly timer: ReturnType<typeof setTimeout>;
		}
	>();

	const removeStaged = async (filePath: string): Promise<void> => {
		const entry = activeStaged.get(filePath);
		if (entry !== undefined) {
			clearTimeout(entry.timer);
			activeStaged.delete(filePath);
		}
		try {
			await unlink(filePath);
		} catch {
			// Cleanup is idempotent; ignore already-removed files.
		}
	};

	const sweepExpiredStaged = async (nowMs: number): Promise<void> => {
		const expired: string[] = [];
		for (const [filePath, entry] of activeStaged) {
			if (entry.expiresAtMs <= nowMs) expired.push(filePath);
		}
		await Promise.all(expired.map((filePath) => removeStaged(filePath)));
	};

	return {
		async store(input) {
			requireWrite();
			const stored = await media.store({
				bytes: input.bytes,
				...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
				...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
				...(input.height === undefined ? {} : { height: input.height }),
				kind: mediaKind(input.kind),
				...(input.metadata === undefined ? {} : { metadata: input.metadata }),
				...(input.mimeType === undefined ? {} : { mimeType: input.mimeType }),
				...(input.origin === undefined ? {} : { origin: input.origin }),
				source: input.source ?? "webui",
				...(input.width === undefined ? {} : { width: input.width }),
			});
			return toRecord(stored);
		},
		async storeFromUrl(url, input) {
			requireWrite();
			const stored = await media.storeFromUrl(url, {
				...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
				...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
				...(input.height === undefined ? {} : { height: input.height }),
				kind: mediaKind(input.kind),
				...(input.metadata === undefined ? {} : { metadata: input.metadata }),
				...(input.mimeType === undefined ? {} : { mimeType: input.mimeType }),
				...(input.origin === undefined ? {} : { origin: input.origin }),
				source: input.source ?? "generated",
				...(input.width === undefined ? {} : { width: input.width }),
			});
			return toRecord(stored);
		},
		async storeFromLocalFile(filePath, input) {
			requireWrite();
			const validatedPath = await validateLocalFilePath(filePath, allowedRoots);
			const fileInfo = await stat(validatedPath);
			if (!fileInfo.isFile()) {
				throw new Error("Local media path is not a regular file");
			}
			if (fileInfo.size <= 0) {
				throw new Error("Local media file is empty");
			}
			if (fileInfo.size > maxLocalFileBytes) {
				throw new Error(`Local media file exceeds ${maxLocalFileBytes} byte limit`);
			}
			const bytes = await readFile(validatedPath);
			if (bytes.byteLength > maxLocalFileBytes) {
				throw new Error(`Local media file exceeds ${maxLocalFileBytes} byte limit`);
			}
			const ext = extname(validatedPath).toLowerCase();
			const sniffed = sniffMagicMime(bytes, ext);
			const byExt = EXTENSION_TO_MIME[ext];
			const resolvedKind: MediaKind =
				input.kind !== "file" ? mediaKind(input.kind) : (byExt?.kind ?? "file");
			const resolvedMimeType = sniffed ?? input.mimeType ?? byExt?.mimeType;

			const stored = await media.store({
				bytes,
				...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
				...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
				...(input.height === undefined ? {} : { height: input.height }),
				kind: resolvedKind,
				...(input.metadata === undefined ? {} : { metadata: input.metadata }),
				...(resolvedMimeType === undefined ? {} : { mimeType: resolvedMimeType }),
				...(input.origin === undefined ? {} : { origin: input.origin }),
				source: input.source ?? "generated",
				...(input.width === undefined ? {} : { width: input.width }),
			});
			return toRecord(stored);
		},
		async stageToTempFile(
			mediaId,
			stageOptions?: PluginMediaStageOptions,
		): Promise<PluginStagedMediaFile> {
			requireRead();
			const stored = await media.findById(mediaId);
			if (stored === undefined) throw new Error("Media not found");
			const bytes = await media.readBytes(stored.sha256);

			const nowMs = Date.now();
			await sweepExpiredStaged(nowMs);
			await mkdir(stagingDir, { mode: 0o700, recursive: true });

			const ttlMs = Math.max(
				MIN_STAGE_TTL_MS,
				Math.min(stageOptions?.ttlMs ?? defaultStageTtlMs, MAX_STAGE_TTL_MS),
			);
			const expiresAtMs = nowMs + ttlMs;
			const stem = sanitizeStem(stageOptions?.filenameHint);
			const effectiveMimeType =
				stored.mimeType === "application/octet-stream"
					? (sniffMimeForKind(stored.kind, bytes) ?? stored.mimeType)
					: stored.mimeType;
			const ext = extensionForMime(effectiveMimeType);
			const fileName = `${stem}-${randomBytes(16).toString("hex")}${ext}`;
			const filePath = join(stagingDir, fileName);

			await writeFile(filePath, bytes, { mode: 0o600 });

			let cleaned = false;
			const cleanup = async (): Promise<void> => {
				if (cleaned) return;
				cleaned = true;
				await removeStaged(filePath);
			};

			const timer = setTimeout(() => {
				void cleanup();
			}, ttlMs);
			timer.unref?.();
			activeStaged.set(filePath, { expiresAtMs, filePath, timer });

			return {
				cleanup,
				expiresAtMs,
				filePath,
				mediaId: stored.id,
				mimeType: effectiveMimeType,
				sizeBytes: bytes.byteLength,
			};
		},
		async findById(mediaId) {
			requireRead();
			const stored = await media.findById(mediaId);
			return stored === undefined ? undefined : toRecord(stored);
		},
		async findBySha(sha256) {
			requireRead();
			const stored = await media.findBySha(sha256);
			return stored === undefined ? undefined : toRecord(stored);
		},
		async readBytes(mediaId) {
			requireRead();
			const stored = await media.findById(mediaId);
			if (stored === undefined) throw new Error("Media not found");
			return await media.readBytes(stored.sha256);
		},
	};
}
