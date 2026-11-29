import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_MAX_BYTES_PER_FILE = 50 * 1024 * 1024;

export type AcpArtifactKind = "audio" | "image" | "video";

export interface AcpArtifactSandboxContext {
	readonly artifactDir: string;
}

export interface AcpImageArtifactUpdate {
	readonly type: "image";
	readonly data: string;
	readonly mimeType: string;
	readonly name?: string;
}

export interface AcpAudioArtifactUpdate {
	readonly type: "audio";
	readonly data: string;
	readonly mimeType: string;
	readonly name?: string;
}

export interface AcpResourceArtifactUpdate {
	readonly type: "resource";
	readonly name?: string;
	readonly resource: {
		readonly blob?: string;
		readonly mimeType?: string;
		readonly text?: string;
		readonly uri?: string;
	};
}

export interface AcpResourceLinkArtifactUpdate {
	readonly type: "resource_link";
	readonly uri: string;
	readonly name?: string;
	readonly mimeType?: string;
}

export interface AcpTextArtifactUpdate {
	readonly type: "text";
	readonly text: string;
}

export interface AcpToolCallArtifactUpdate {
	readonly type: "tool_call" | "tool_call_update";
	readonly content?: readonly AcpArtifactUpdateInput[];
}

export type AcpArtifactUpdateInput =
	| AcpAudioArtifactUpdate
	| AcpImageArtifactUpdate
	| AcpResourceArtifactUpdate
	| AcpResourceLinkArtifactUpdate
	| AcpTextArtifactUpdate
	| AcpToolCallArtifactUpdate;

export interface ExtractedAcpArtifact {
	readonly bytes: Uint8Array;
	readonly mimeType: string;
	readonly sha256: string;
	readonly fileName?: string;
}

export interface ExtractedAcpArtifacts {
	readonly images: readonly ExtractedAcpArtifact[];
	readonly videos: readonly ExtractedAcpArtifact[];
	readonly audios: readonly ExtractedAcpArtifact[];
}

export interface ExtractAcpArtifactsInput {
	readonly allowedExternalDirectories?: readonly string[];
	readonly artifactDir: string;
	readonly updates: readonly AcpArtifactUpdateInput[];
	readonly assistantText?: string;
	readonly excludedDigests?: readonly string[];
	readonly excludedDirectories?: readonly string[];
	readonly maxBytesPerFile?: number;
	readonly scanExternalDirectories?: readonly string[];
	readonly scanMode?: "none" | "recursive" | "workspace-sandbox";
}

export interface DetectedAcpMedia {
	readonly kind: AcpArtifactKind;
	readonly mimeType: string;
	readonly extension: string;
}

interface ArtifactRoot {
	readonly dir: string;
	readonly realPath: string;
}

interface ArtifactScanOptions {
	readonly excludedDirectories: readonly string[];
	readonly scanMode: "none" | "recursive" | "workspace-sandbox";
}

const EXTENSION_MEDIA: Readonly<Record<string, DetectedAcpMedia>> = {
	gif: { extension: "gif", kind: "image", mimeType: "image/gif" },
	jpeg: { extension: "jpeg", kind: "image", mimeType: "image/jpeg" },
	jpg: { extension: "jpg", kind: "image", mimeType: "image/jpeg" },
	m4a: { extension: "m4a", kind: "audio", mimeType: "audio/mp4" },
	mov: { extension: "mov", kind: "video", mimeType: "video/quicktime" },
	mp3: { extension: "mp3", kind: "audio", mimeType: "audio/mpeg" },
	mp4: { extension: "mp4", kind: "video", mimeType: "video/mp4" },
	ogg: { extension: "ogg", kind: "audio", mimeType: "audio/ogg" },
	png: { extension: "png", kind: "image", mimeType: "image/png" },
	wav: { extension: "wav", kind: "audio", mimeType: "audio/wav" },
	webm: { extension: "webm", kind: "video", mimeType: "video/webm" },
	webp: { extension: "webp", kind: "image", mimeType: "image/webp" },
};

const MIME_MEDIA: Readonly<Record<string, DetectedAcpMedia>> = {
	"application/ogg": { extension: "ogg", kind: "audio", mimeType: "audio/ogg" },
	"audio/m4a": { extension: "m4a", kind: "audio", mimeType: "audio/mp4" },
	"audio/mp3": { extension: "mp3", kind: "audio", mimeType: "audio/mpeg" },
	"audio/mp4": { extension: "m4a", kind: "audio", mimeType: "audio/mp4" },
	"audio/mpeg": { extension: "mp3", kind: "audio", mimeType: "audio/mpeg" },
	"audio/ogg": { extension: "ogg", kind: "audio", mimeType: "audio/ogg" },
	"audio/vnd.wave": { extension: "wav", kind: "audio", mimeType: "audio/wav" },
	"audio/wav": { extension: "wav", kind: "audio", mimeType: "audio/wav" },
	"audio/wave": { extension: "wav", kind: "audio", mimeType: "audio/wav" },
	"audio/x-m4a": { extension: "m4a", kind: "audio", mimeType: "audio/mp4" },
	"audio/x-wav": { extension: "wav", kind: "audio", mimeType: "audio/wav" },
	"image/gif": { extension: "gif", kind: "image", mimeType: "image/gif" },
	"image/jpeg": { extension: "jpg", kind: "image", mimeType: "image/jpeg" },
	"image/jpg": { extension: "jpg", kind: "image", mimeType: "image/jpeg" },
	"image/png": { extension: "png", kind: "image", mimeType: "image/png" },
	"image/webp": { extension: "webp", kind: "image", mimeType: "image/webp" },
	"video/mp4": { extension: "mp4", kind: "video", mimeType: "video/mp4" },
	"video/quicktime": { extension: "mov", kind: "video", mimeType: "video/quicktime" },
	"video/webm": { extension: "webm", kind: "video", mimeType: "video/webm" },
};

const MEDIA_PATH_SOURCE =
	"(?:file:\\/\\/[^\\s\"'`<>()[\\]{}]+|[^\\s\"'`<>()[\\]{};,]+)\\.(?:png|jpe?g|webp|gif|mp4|webm|mov|mp3|wav|ogg|m4a)(?![\\w])";

/** Creates a unique run sandbox and always removes it, even when the run throws. */
export async function withArtifactSandbox<T>(
	artifactsRootDir: string,
	runId: string,
	fn: (ctx: AcpArtifactSandboxContext) => Promise<T>,
): Promise<T> {
	await mkdir(artifactsRootDir, { recursive: true });
	const artifactDir = await mkdtemp(join(artifactsRootDir, `${sanitizeAcpRunId(runId)}-`));
	try {
		return await fn({ artifactDir });
	} finally {
		await rm(artifactDir, { force: true, recursive: true });
	}
}

export function sanitizeAcpRunId(runId: string): string {
	const cleaned = runId
		.trim()
		.replace(/[^A-Za-z0-9._-]+/gu, "_")
		.replace(/^[._-]+/u, "")
		.slice(0, 64);
	return cleaned.length === 0 ? "run" : cleaned;
}

export async function extractAcpArtifacts(
	input: ExtractAcpArtifactsInput,
): Promise<ExtractedAcpArtifacts> {
	const maxBytes = input.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE;
	const collector = new ArtifactCollector(maxBytes, input.excludedDigests);
	const root = await resolveArtifactRoot(input.artifactDir);
	const allowedExternalRoots = await resolveExternalRoots(input.allowedExternalDirectories);
	const scanExternalRoots = await resolveExternalRoots(input.scanExternalDirectories);
	const allowedRoots = [
		...(root === undefined ? [] : [root]),
		...allowedExternalRoots,
		...scanExternalRoots,
	];
	const scanOptions: ArtifactScanOptions = {
		excludedDirectories: await resolveExcludedDirectories(
			input.artifactDir,
			input.excludedDirectories,
		),
		scanMode: input.scanMode ?? "recursive",
	};
	if (root !== undefined && scanOptions.scanMode !== "none") {
		await scanArtifactDirectory(
			root.realPath,
			root.realPath,
			collector,
			maxBytes,
			new Set(),
			scanOptions,
			true,
		);
	}
	for (const externalRoot of scanExternalRoots) {
		await scanArtifactDirectory(
			externalRoot.realPath,
			externalRoot.realPath,
			collector,
			maxBytes,
			new Set(),
			{ ...scanOptions, scanMode: "recursive" },
			true,
		);
	}
	await collectArtifactUpdates(input.updates, root, allowedRoots, collector, maxBytes, scanOptions);
	if (input.assistantText !== undefined && allowedRoots.length > 0) {
		await collectAssistantTextPaths(
			input.assistantText,
			root,
			allowedRoots,
			collector,
			maxBytes,
			scanOptions,
		);
	}
	return collector.result();
}

class ArtifactCollector {
	readonly #maxBytes: number;
	readonly #seen = new Set<string>();
	readonly #audios: ExtractedAcpArtifact[] = [];
	readonly #images: ExtractedAcpArtifact[] = [];
	readonly #videos: ExtractedAcpArtifact[] = [];

	constructor(maxBytes: number, excludedDigests?: readonly string[]) {
		this.#maxBytes = maxBytes;
		for (const digest of excludedDigests ?? []) {
			const normalized = digest.trim().toLowerCase();
			if (normalized.length > 0) this.#seen.add(normalized);
		}
	}

	add(kind: AcpArtifactKind, bytes: Uint8Array, mimeType: string, fileName?: string): void {
		if (bytes.byteLength === 0 || bytes.byteLength > this.#maxBytes) return;
		const digest = sha256Hex(bytes);
		if (this.#seen.has(digest)) return;
		this.#seen.add(digest);
		const artifact: ExtractedAcpArtifact = {
			bytes,
			mimeType,
			sha256: digest,
			...(fileName === undefined ? {} : { fileName }),
		};
		if (kind === "image") this.#images.push(artifact);
		else if (kind === "video") this.#videos.push(artifact);
		else this.#audios.push(artifact);
	}

	result(): ExtractedAcpArtifacts {
		return {
			audios: this.#audios,
			images: this.#images,
			videos: this.#videos,
		};
	}
}

async function resolveExternalRoots(
	directories: readonly string[] | undefined,
): Promise<readonly ArtifactRoot[]> {
	const roots: ArtifactRoot[] = [];
	const seen = new Set<string>();
	for (const directory of directories ?? []) {
		const resolved = await resolveArtifactRoot(directory);
		if (resolved === undefined || seen.has(resolved.realPath)) continue;
		seen.add(resolved.realPath);
		roots.push(resolved);
	}
	return roots;
}

async function resolveArtifactRoot(artifactDir: string): Promise<ArtifactRoot | undefined> {
	try {
		const info = await stat(artifactDir);
		if (!info.isDirectory()) return undefined;
		return { dir: artifactDir, realPath: await realpath(artifactDir) };
	} catch {
		return undefined;
	}
}

async function resolveExcludedDirectories(
	artifactDir: string,
	directories: readonly string[] | undefined,
): Promise<readonly string[]> {
	const excluded = new Set<string>();
	for (const directory of directories ?? []) {
		const absolute = resolve(artifactDir, directory);
		excluded.add(absolute);
		try {
			excluded.add(await realpath(absolute));
		} catch {
			// A missing excluded directory cannot contain collected artifacts yet.
		}
	}
	return [...excluded];
}

function isExcludedPath(candidate: string, excluded: readonly string[]): boolean {
	return excluded.some(
		(directory) => candidate === directory || isStrictlyInside(directory, candidate),
	);
}

async function scanArtifactDirectory(
	dir: string,
	rootRealPath: string,
	collector: ArtifactCollector,
	maxBytes: number,
	visited: Set<string>,
	options: ArtifactScanOptions,
	rootScan: boolean,
): Promise<void> {
	let realDir: string;
	try {
		realDir = await realpath(dir);
	} catch {
		return;
	}
	if (realDir !== rootRealPath && !isStrictlyInside(rootRealPath, realDir)) return;
	if (isExcludedPath(realDir, options.excludedDirectories)) return;
	if (visited.has(realDir)) return;
	visited.add(realDir);

	let entries;
	try {
		entries = (await readdir(realDir, { withFileTypes: true })).toSorted((left, right) =>
			left.name.localeCompare(right.name),
		);
	} catch {
		return;
	}

	for (const entry of entries) {
		const fullPath = join(realDir, entry.name);
		if (entry.isSymbolicLink()) {
			let target: string;
			try {
				target = await realpath(fullPath);
			} catch {
				continue;
			}
			if (!isStrictlyInside(rootRealPath, target)) continue;
			if (isExcludedPath(target, options.excludedDirectories)) continue;
			let targetInfo;
			try {
				targetInfo = await stat(target);
			} catch {
				continue;
			}
			if (targetInfo.isDirectory()) {
				if (options.scanMode === "workspace-sandbox" && rootScan && entry.name !== "output") {
					continue;
				}
				await scanArtifactDirectory(
					target,
					rootRealPath,
					collector,
					maxBytes,
					visited,
					options,
					false,
				);
			} else if (targetInfo.isFile()) {
				await collectFile(target, entry.name, collector, maxBytes, rootRealPath, options);
			}
			continue;
		}
		if (entry.isDirectory()) {
			if (options.scanMode === "workspace-sandbox" && rootScan && entry.name !== "output") {
				continue;
			}
			await scanArtifactDirectory(
				fullPath,
				rootRealPath,
				collector,
				maxBytes,
				visited,
				options,
				false,
			);
			continue;
		}
		if (entry.isFile()) {
			await collectFile(fullPath, entry.name, collector, maxBytes, rootRealPath, options);
		}
	}
}

async function collectFile(
	filePath: string,
	fileName: string,
	collector: ArtifactCollector,
	maxBytes: number,
	rootRealPath: string,
	options: ArtifactScanOptions,
): Promise<void> {
	let target: string;
	try {
		target = await realpath(filePath);
	} catch {
		return;
	}
	if (!isStrictlyInside(rootRealPath, target)) return;
	if (isExcludedPath(target, options.excludedDirectories)) return;
	let info;
	try {
		info = await stat(target);
	} catch {
		return;
	}
	if (!info.isFile() || info.size === 0 || info.size > maxBytes) return;
	let bytes: Uint8Array;
	try {
		bytes = new Uint8Array(await readFile(target));
	} catch {
		return;
	}
	const detected = detectAcpMedia(bytes, undefined, fileName);
	if (detected === undefined) return;
	collector.add(detected.kind, bytes, detected.mimeType, safeFileName(fileName));
}

async function collectArtifactUpdates(
	updates: readonly AcpArtifactUpdateInput[],
	root: ArtifactRoot | undefined,
	allowedRoots: readonly ArtifactRoot[],
	collector: ArtifactCollector,
	maxBytes: number,
	options: ArtifactScanOptions,
): Promise<void> {
	for (const update of updates) {
		if (update.type === "image" || update.type === "audio") {
			const bytes = decodeBase64Bytes(update.data);
			if (bytes === undefined) continue;
			const fileName = safeFileName(update.name);
			const detected = detectAcpMedia(bytes, update.mimeType, fileName);
			if (detected === undefined || detected.kind !== update.type) continue;
			collector.add(detected.kind, bytes, detected.mimeType, fileName);
			continue;
		}
		if (update.type === "resource") {
			await collectResourceUpdate(update, root, allowedRoots, collector, maxBytes, options);
			continue;
		}
		if (update.type === "resource_link") {
			if (allowedRoots.length === 0) continue;
			const linkPath = filePathFromUri(update.uri);
			if (linkPath === undefined) continue;
			await collectContainedFile(
				linkPath,
				root,
				allowedRoots,
				update.name === undefined ? undefined : basename(update.name),
				collector,
				maxBytes,
				options,
			);
			continue;
		}
		if (update.type === "tool_call" || update.type === "tool_call_update") {
			if (update.content !== undefined) {
				await collectArtifactUpdates(
					update.content,
					root,
					allowedRoots,
					collector,
					maxBytes,
					options,
				);
			}
		}
	}
}

async function collectResourceUpdate(
	update: AcpResourceArtifactUpdate,
	root: ArtifactRoot | undefined,
	allowedRoots: readonly ArtifactRoot[],
	collector: ArtifactCollector,
	maxBytes: number,
	options: ArtifactScanOptions,
): Promise<void> {
	const uriPath =
		update.resource.uri === undefined ? undefined : filePathFromUri(update.resource.uri);
	const inferredName = safeFileName(update.name);
	if (update.resource.blob !== undefined) {
		const bytes = decodeBase64Bytes(update.resource.blob);
		if (bytes !== undefined) {
			const hintName =
				inferredName ?? (uriPath === undefined ? undefined : safeFileName(basename(uriPath)));
			const detected = detectAcpMedia(bytes, update.resource.mimeType, hintName);
			if (detected !== undefined) {
				collector.add(detected.kind, bytes, detected.mimeType, hintName);
			}
		}
	}
	if (allowedRoots.length === 0 || uriPath === undefined) return;
	await collectContainedFile(
		uriPath,
		root,
		allowedRoots,
		inferredName,
		collector,
		maxBytes,
		options,
	);
}

async function collectAssistantTextPaths(
	text: string,
	root: ArtifactRoot | undefined,
	allowedRoots: readonly ArtifactRoot[],
	collector: ArtifactCollector,
	maxBytes: number,
	options: ArtifactScanOptions,
): Promise<void> {
	const pattern = new RegExp(MEDIA_PATH_SOURCE, "giu");
	const seen = new Set<string>();
	for (const match of text.matchAll(pattern)) {
		const token = match[0]?.replace(/[.,;:!?]+$/u, "");
		if (token === undefined || token.length === 0 || seen.has(token)) continue;
		seen.add(token);
		const mentionedPath = mentionPath(token);
		if (mentionedPath === undefined) continue;
		await collectContainedFile(
			mentionedPath,
			root,
			allowedRoots,
			undefined,
			collector,
			maxBytes,
			options,
		);
	}
}

async function collectContainedFile(
	candidatePath: string,
	root: ArtifactRoot | undefined,
	allowedRoots: readonly ArtifactRoot[],
	fileNameHint: string | undefined,
	collector: ArtifactCollector,
	maxBytes: number,
	options: ArtifactScanOptions,
): Promise<void> {
	if (!isAbsolute(candidatePath) && root === undefined) return;
	const absolute = isAbsolute(candidatePath) ? candidatePath : resolve(root!.dir, candidatePath);
	let target: string;
	try {
		target = await realpath(absolute);
	} catch {
		return;
	}
	const containingRoot = allowedRoots.find((entry) => isStrictlyInside(entry.realPath, target));
	if (containingRoot === undefined) return;
	if (isExcludedPath(target, options.excludedDirectories)) return;
	await collectFile(
		target,
		fileNameHint ?? basename(target),
		collector,
		maxBytes,
		containingRoot.realPath,
		options,
	);
}

function mentionPath(token: string): string | undefined {
	if (/^file:\/\//iu.test(token)) return filePathFromUri(token);
	if (/^[a-z][a-z0-9+.-]*:/iu.test(token) && !/^[A-Za-z]:[\\/]/u.test(token)) return undefined;
	return token;
}

function filePathFromUri(uri: string): string | undefined {
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		return undefined;
	}
	if (url.protocol !== "file:") return undefined;
	if (url.hostname.length > 0 && url.hostname.toLowerCase() !== "localhost") return undefined;
	try {
		return fileURLToPath(url);
	} catch {
		return undefined;
	}
}

/** Rejects the root itself and any path resolving outside it, including `..` traversal. */
function isStrictlyInside(rootRealPath: string, candidateRealPath: string): boolean {
	const rel = relative(rootRealPath, candidateRealPath);
	return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function decodeBase64Bytes(value: string): Uint8Array | undefined {
	let payload = value.trim();
	if (payload.length === 0) return undefined;
	const dataUrl = /^data:[^,]*;base64,(.*)$/isu.exec(payload);
	if (dataUrl !== null) {
		payload = dataUrl[1] ?? "";
	} else if (/^data:/iu.test(payload)) {
		return undefined;
	}
	payload = payload.replace(/\s+/gu, "");
	if (payload.length === 0 || payload.length % 4 !== 0) return undefined;
	if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(payload)) return undefined;
	const buffer = Buffer.from(payload, "base64");
	if (buffer.byteLength === 0) return undefined;
	return new Uint8Array(buffer);
}

function safeFileName(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const name = basename(value.replaceAll("\\", "/")).trim();
	if (name.length === 0 || name === "." || name === "..") return undefined;
	return name.slice(0, 160);
}

function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function normalizeMimeType(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const normalized = value.split(";")[0]?.trim().toLowerCase();
	return normalized === undefined || normalized.length === 0 ? undefined : normalized;
}

function fileExtension(fileName: string | undefined): string | undefined {
	if (fileName === undefined) return undefined;
	const extension = extname(fileName).slice(1).toLowerCase();
	return extension.length === 0 ? undefined : extension;
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
	if (bytes.byteLength < offset + length) return "";
	let out = "";
	for (let index = 0; index < length; index += 1) {
		out += String.fromCharCode(bytes[offset + index] ?? 0);
	}
	return out;
}

function detectMagicMedia(
	bytes: Uint8Array,
	fileName: string | undefined,
	declaredMimeType: string | undefined,
): DetectedAcpMedia | undefined {
	if (
		bytes.byteLength >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return EXTENSION_MEDIA.png;
	}
	if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return EXTENSION_MEDIA.jpg;
	}
	const header = asciiAt(bytes, 0, 4);
	if (header === "GIF8") return EXTENSION_MEDIA.gif;
	if (bytes.byteLength >= 12 && asciiAt(bytes, 0, 4) === "RIFF") {
		const riffType = asciiAt(bytes, 8, 4);
		if (riffType === "WEBP") return EXTENSION_MEDIA.webp;
		if (riffType === "WAVE") return EXTENSION_MEDIA.wav;
	}
	if (bytes.byteLength >= 4 && asciiAt(bytes, 0, 4) === "OggS") return EXTENSION_MEDIA.ogg;
	if (bytes.byteLength >= 3 && asciiAt(bytes, 0, 3) === "ID3") return EXTENSION_MEDIA.mp3;
	if (bytes.byteLength >= 2 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0) {
		return EXTENSION_MEDIA.mp3;
	}
	if (
		bytes.byteLength >= 4 &&
		bytes[0] === 0x1a &&
		bytes[1] === 0x45 &&
		bytes[2] === 0xdf &&
		bytes[3] === 0xa3
	) {
		return EXTENSION_MEDIA.webm;
	}
	if (bytes.byteLength >= 12 && asciiAt(bytes, 4, 4) === "ftyp") {
		const brand = asciiAt(bytes, 8, 4);
		const extension = fileExtension(fileName);
		if (brand === "qt  " || extension === "mov") return EXTENSION_MEDIA.mov;
		const declared = normalizeMimeType(declaredMimeType);
		if (
			brand === "M4A " ||
			brand === "M4B " ||
			extension === "m4a" ||
			declared?.startsWith("audio/") === true
		) {
			return EXTENSION_MEDIA.m4a;
		}
		return EXTENSION_MEDIA.mp4;
	}
	return undefined;
}

export function detectAcpMedia(
	bytes: Uint8Array,
	declaredMimeType?: string,
	fileName?: string,
): DetectedAcpMedia | undefined {
	const magic = detectMagicMedia(bytes, fileName, declaredMimeType);
	if (magic !== undefined) return magic;
	const declared = normalizeMimeType(declaredMimeType);
	if (declared !== undefined) {
		const byMime = MIME_MEDIA[declared];
		if (byMime !== undefined) return byMime;
	}
	const extension = fileExtension(fileName);
	return extension === undefined ? undefined : EXTENSION_MEDIA[extension];
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCliFlagValue(args: readonly string[], names: readonly string[]): string | undefined {
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === undefined) continue;
		for (const name of names) {
			if (arg === name) {
				const next = args[index + 1];
				if (next !== undefined && next.trim().length > 0 && !next.startsWith("-")) {
					return next.trim();
				}
			}
			if (arg.startsWith(`${name}=`)) {
				const value = arg.slice(name.length + 1).trim();
				if (value.length > 0) return value;
			}
		}
	}
	return undefined;
}

function isSafeSessionSegment(sessionId: string): boolean {
	return (
		sessionId.length > 0 &&
		sessionId !== "." &&
		sessionId !== ".." &&
		!sessionId.includes("/") &&
		!sessionId.includes("\\") &&
		!sessionId.includes("\0")
	);
}

const ANTIGRAVITY_INTERNAL_BRAIN_DIRS = [".system_generated", ".user_uploaded"] as const;

/**
 * Resolves the session-scoped Antigravity (`agy`) brain directory where built-in subagents such
 * as `image-generator` write their output files. Restricting extraction to the exact ACP
 * `sessionId` prevents reading unrelated sessions or arbitrary host paths.
 */
export function resolveAntigravitySessionBrainDirs(options: {
	readonly args: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
	readonly hostEnv?: Readonly<Record<string, string | undefined>>;
	readonly preset: string;
	readonly sessionId?: string;
}): readonly string[] {
	if (options.preset !== "antigravity") return [];
	const sessionId = options.sessionId?.trim();
	if (sessionId === undefined || !isSafeSessionSegment(sessionId)) return [];
	const home = options.env?.HOME ?? options.hostEnv?.HOME ?? process.env.HOME ?? homedir();
	if (home.trim().length === 0) return [];
	const geminiDirArg =
		readCliFlagValue(options.args, ["--gemini-dir", "--gemini_dir"]) ?? ".gemini";
	const appDataDirArg =
		readCliFlagValue(options.args, ["--app-data-dir", "--app_data_dir"]) ?? "antigravity-cli";
	const geminiRoot = isAbsolute(geminiDirArg) ? geminiDirArg : resolve(home, geminiDirArg);
	const appDataRoot = isAbsolute(appDataDirArg) ? appDataDirArg : join(geminiRoot, appDataDirArg);
	return [join(appDataRoot, "brain", sessionId)];
}

/**
 * Returns internal Antigravity session brain subdirectories (`.system_generated`,
 * `.user_uploaded`) that hold internal logs or uploaded prompt references, never generated
 * outputs.
 */
export function antigravityExcludedBrainDirectories(
	brainDirs: readonly string[],
): readonly string[] {
	return brainDirs.flatMap((dir) =>
		ANTIGRAVITY_INTERNAL_BRAIN_DIRS.map((subDir) => join(dir, subDir)),
	);
}

/** Computes SHA-256 hex digests for staged reference images so echoed copies are never emitted. */
export function referenceImageDigests(
	references: readonly { readonly bytes: Uint8Array }[] | undefined,
): readonly string[] {
	if (references === undefined || references.length === 0) return [];
	return references.map((reference) => sha256Hex(reference.bytes));
}

/**
 * Normalizes ACP `session/update` entries into `AcpArtifactUpdateInput` blocks, including tool
 * call `content`, `locations`, and nested `rawOutput` / `output` payloads.
 */
export function toAcpArtifactUpdates(
	updates: readonly Record<string, unknown>[],
	baseDir?: string,
): readonly AcpArtifactUpdateInput[] {
	const result: AcpArtifactUpdateInput[] = [];
	for (const update of updates) {
		const collected: AcpArtifactUpdateInput[] = [];
		collectArtifactNodes(update.content, collected, baseDir);
		collectArtifactNodes(update.locations, collected, baseDir);
		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			collectArtifactNodes(update.rawOutput, collected, baseDir);
			collectArtifactNodes(update.output, collected, baseDir);
			if (collected.length > 0) {
				result.push({
					content: collected,
					type: update.sessionUpdate === "tool_call" ? "tool_call" : "tool_call_update",
				});
			}
			continue;
		}
		result.push(...collected);
	}
	return result;
}

function toFileResourceLink(
	candidate: string,
	baseDir?: string,
): AcpResourceLinkArtifactUpdate | undefined {
	const trimmed = candidate.trim();
	if (trimmed.length === 0) return undefined;
	if (/^file:\/\//iu.test(trimmed)) {
		return { name: basename(trimmed), type: "resource_link", uri: trimmed };
	}
	if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed) && !/^[A-Za-z]:[\\/]/u.test(trimmed)) {
		return undefined;
	}
	const absolute = isAbsolute(trimmed)
		? trimmed
		: baseDir === undefined
			? undefined
			: resolve(baseDir, trimmed);
	if (absolute === undefined) return undefined;
	try {
		return {
			name: basename(absolute),
			type: "resource_link",
			uri: pathToFileURL(absolute).href,
		};
	} catch {
		return undefined;
	}
}

function collectArtifactNodes(
	value: unknown,
	out: AcpArtifactUpdateInput[],
	baseDir?: string,
	depth = 0,
): void {
	if (depth > 4 || value === undefined || value === null) return;
	if (Array.isArray(value)) {
		for (const item of value) collectArtifactNodes(item, out, baseDir, depth + 1);
		return;
	}
	if (!isRecordValue(value)) return;
	if (
		(value.type === "image" || value.type === "audio") &&
		typeof value.data === "string" &&
		typeof value.mimeType === "string"
	) {
		out.push({
			data: value.data,
			mimeType: value.mimeType,
			...(typeof value.name === "string" ? { name: value.name } : {}),
			type: value.type,
		});
		return;
	}
	if (value.type === "resource" && isRecordValue(value.resource)) {
		out.push({
			...(typeof value.name === "string" ? { name: value.name } : {}),
			resource: {
				...(typeof value.resource.blob === "string" ? { blob: value.resource.blob } : {}),
				...(typeof value.resource.mimeType === "string"
					? { mimeType: value.resource.mimeType }
					: {}),
				...(typeof value.resource.text === "string" ? { text: value.resource.text } : {}),
				...(typeof value.resource.uri === "string" ? { uri: value.resource.uri } : {}),
			},
			type: "resource",
		});
		return;
	}
	if (value.type === "resource_link" && typeof value.uri === "string") {
		out.push({
			...(typeof value.mimeType === "string" ? { mimeType: value.mimeType } : {}),
			...(typeof value.name === "string" ? { name: value.name } : {}),
			type: "resource_link",
			uri: value.uri,
		});
		return;
	}
	if (typeof value.path === "string") {
		const link = toFileResourceLink(value.path, baseDir);
		if (link !== undefined) out.push(link);
	}
	if (value.content !== undefined) {
		collectArtifactNodes(value.content, out, baseDir, depth + 1);
	}
}
