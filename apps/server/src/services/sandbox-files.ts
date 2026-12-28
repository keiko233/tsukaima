import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, unlink } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative } from "node:path";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { conversations, media, messages, type TsukaimaDatabase } from "@tsukaima/db";
import { conversationMediaMetadata, isMediaScopedToConversation } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { record } from "../records.ts";
import { sniffMimeForKind, type MediaKind, type MediaService } from "./media-service.ts";

export const SANDBOX_INPUT_MAX_FILES = 20;
export const SANDBOX_INPUT_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const SANDBOX_OUTPUT_MAX_FILES = 20;
export const SANDBOX_OUTPUT_MAX_FILE_BYTES = 50 * 1024 * 1024;

export interface SandboxStagedInput {
	readonly mediaId: string;
	readonly mimeType: string;
	readonly name: string;
	readonly sizeBytes: number;
}

export interface SandboxOutputFile {
	readonly fileName: string;
	readonly mediaId: string;
	readonly mimeType: string;
	readonly sizeBytes: number;
}

function safeFileName(input: string): string {
	const base = basename(input.replaceAll("\\", "/"))
		.replace(/[\p{Cc}]+/gu, "")
		.replace(/[^A-Za-z0-9._-]+/gu, "_")
		.replace(/^\.+/u, "")
		.slice(0, 120);
	return base.length === 0 ? "file" : base;
}

function uniqueName(name: string, used: Set<string>): string {
	if (!used.has(name)) {
		used.add(name);
		return name;
	}
	const extension = extname(name);
	const stem = extension.length === 0 ? name : name.slice(0, -extension.length);
	let index = 2;
	while (true) {
		const candidate = `${stem}-${index}${extension}`;
		if (!used.has(candidate)) {
			used.add(candidate);
			return candidate;
		}
		index += 1;
	}
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
	"application/json": ".json",
	"application/pdf": ".pdf",
	"audio/aac": ".aac",
	"audio/flac": ".flac",
	"audio/mp4": ".m4a",
	"audio/mpeg": ".mp3",
	"audio/ogg": ".ogg",
	"audio/opus": ".opus",
	"audio/wav": ".wav",
	"image/gif": ".gif",
	"image/jpeg": ".jpg",
	"image/jpg": ".jpg",
	"image/png": ".png",
	"image/webp": ".webp",
	"text/csv": ".csv",
	"text/plain": ".txt",
	"video/mp4": ".mp4",
	"video/quicktime": ".mov",
	"video/webm": ".webm",
	"video/x-flv": ".flv",
	"video/x-matroska": ".mkv",
	"video/x-msvideo": ".avi",
};

function extensionForMimeType(mimeType: string): string {
	const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
	return MIME_EXTENSIONS[normalized] ?? "";
}

/**
 * Channel attachments often arrive without a file name and are stored under their media id.
 * Append the extension implied by the stored MIME type so sandbox tools can recognize them.
 */
function stagedFileName(rawName: string, mimeType: string): string {
	const safe = safeFileName(rawName);
	if (extname(safe).length > 0) return safe;
	const extension = extensionForMimeType(mimeType);
	return extension.length === 0 ? safe : `${safe}${extension}`;
}

function isInside(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel.length === 0 || (!rel.startsWith("..") && !isAbsolute(rel));
}

function parseMediaMetadata(raw: string | null): Readonly<Record<string, unknown>> {
	try {
		return record(raw === null ? undefined : JSON.parse(raw));
	} catch {
		return {};
	}
}

/** Durable conversation id of a session; stored media is scoped by it, not by the session id. */
export async function durableConversationIdOf(
	database: TsukaimaDatabase,
	sessionId: string | null,
): Promise<string | undefined> {
	if (sessionId === null) return undefined;
	const [row] = await database
		.select({ durableConversationId: conversations.durableConversationId })
		.from(conversations)
		.where(eq(conversations.id, sessionId))
		.limit(1);
	return row?.durableConversationId ?? undefined;
}

async function safeInputsDirectory(sandboxPath: string): Promise<string> {
	const root = await realpath(sandboxPath);
	const inputs = join(root, "inputs");
	try {
		await mkdir(inputs, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	const info = await lstat(inputs);
	if (!info.isDirectory() || info.isSymbolicLink()) {
		throw new Error("sandbox_inputs_unsafe");
	}
	const resolved = await realpath(inputs);
	if (resolved !== inputs || !isInside(root, resolved)) {
		throw new Error("sandbox_inputs_unsafe");
	}
	return resolved;
}

async function writeExclusiveFile(
	directory: { readonly fd: number; readonly path: string },
	baseName: string,
	used: Set<string>,
	bytes: Uint8Array,
): Promise<string> {
	let name = uniqueName(baseName, used);
	for (let attempt = 0; attempt < 100; attempt += 1) {
		const target =
			process.platform === "linux"
				? `/proc/self/fd/${directory.fd}/${name}`
				: join(directory.path, name);
		let handle;
		try {
			handle = await open(
				target,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
				0o600,
			);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") {
				name = uniqueName(baseName, used);
				continue;
			}
			throw error;
		}
		try {
			await handle.writeFile(bytes);
			return name;
		} catch (error) {
			await handle.close().catch(() => undefined);
			await unlink(target).catch(() => undefined);
			throw error;
		} finally {
			await handle.close().catch(() => undefined);
		}
	}
	throw new Error("sandbox_input_name_collision");
}

/**
 * Stage only media referenced by messages in the caller's own session, or stored for it by one of
 * its tool calls. Message ids and media ids are both caller-supplied, so an id from another
 * conversation must never be reachable by naming it here.
 */
export async function stageSandboxInputs(input: {
	readonly autoStageRecentFiles?: boolean;
	readonly database: TsukaimaDatabase;
	readonly fileNames?: readonly string[];
	readonly logger: Logger;
	readonly media: MediaService;
	readonly mediaIds: readonly string[];
	readonly sandboxPath: string;
	readonly senderPlatformId?: string;
	readonly sourceSessionId: string;
}): Promise<readonly SandboxStagedInput[]> {
	const requestedIds = [
		...new Set(input.mediaIds.map((id) => id.trim()).filter((id) => id.length > 0)),
	];
	const requestedNames = [
		...new Set(
			(input.fileNames ?? []).map((name) => name.trim()).filter((name) => name.length > 0),
		),
	];
	if (
		requestedIds.length === 0 &&
		requestedNames.length === 0 &&
		input.autoStageRecentFiles !== true
	) {
		return [];
	}
	const rows = await input.database
		.select({
			direction: messages.direction,
			partsJson: messages.partsJson,
			senderExternalId: messages.senderExternalId,
		})
		.from(messages)
		.where(
			and(
				eq(messages.conversationId, input.sourceSessionId),
				inArray(messages.direction, ["inbound", "outbound", "system"]),
			),
		)
		.orderBy(desc(messages.occurredAt), desc(messages.ingestedAt), desc(sql`${messages}.rowid`));
	const owned = new Map<string, string>();
	const ownedByFileName = new Map<string, string>();
	const recentCallerFileIds: string[] = [];
	for (const row of rows) {
		if (row.partsJson === null) continue;
		let parts: unknown;
		try {
			parts = JSON.parse(row.partsJson);
		} catch {
			continue;
		}
		if (!Array.isArray(parts)) continue;
		const rowFileIds: string[] = [];
		const senderMatches =
			input.senderPlatformId === undefined || row.senderExternalId === input.senderPlatformId;
		const inbound = row.direction === "inbound";
		for (const part of parts) {
			if (
				typeof part === "object" &&
				part !== null &&
				"type" in part &&
				(part.type === "file" ||
					part.type === "image" ||
					part.type === "video" ||
					part.type === "audio") &&
				"mediaId" in part &&
				typeof part.mediaId === "string"
			) {
				const rawName =
					"fileName" in part && typeof part.fileName === "string" ? part.fileName : part.mediaId;
				if (!owned.has(part.mediaId)) owned.set(part.mediaId, rawName);
				const normalizedRaw = rawName.trim().toLowerCase();
				const normalizedSafe = safeFileName(rawName).toLowerCase();
				if (senderMatches || !ownedByFileName.has(normalizedRaw)) {
					if (!ownedByFileName.has(normalizedRaw)) ownedByFileName.set(normalizedRaw, part.mediaId);
					if (!ownedByFileName.has(normalizedSafe)) {
						ownedByFileName.set(normalizedSafe, part.mediaId);
					}
				}
				if (part.type === "file" && inbound && senderMatches) {
					rowFileIds.push(part.mediaId);
				}
			}
		}
		if (recentCallerFileIds.length === 0 && rowFileIds.length > 0) {
			recentCallerFileIds.push(...rowFileIds);
		}
	}
	const unreferencedIds = requestedIds.filter((id) => !owned.has(id));
	const conversationId =
		unreferencedIds.length === 0
			? undefined
			: await durableConversationIdOf(input.database, input.sourceSessionId);
	if (conversationId !== undefined) {
		const candidates = await input.database
			.select({ id: media.id, metadataJson: media.metadataJson, source: media.source })
			.from(media)
			.where(inArray(media.id, unreferencedIds));
		for (const row of candidates) {
			const metadata = parseMediaMetadata(row.metadataJson);
			if (!isMediaScopedToConversation({ metadata, source: row.source }, conversationId)) {
				continue;
			}
			owned.set(row.id, typeof metadata.fileName === "string" ? metadata.fileName : row.id);
		}
	}
	const resolvedIds = new Set<string>();
	for (const id of requestedIds) {
		if (owned.has(id)) resolvedIds.add(id);
	}
	if (requestedIds.length !== resolvedIds.size) {
		input.logger.warn("sandbox input media rejected outside the source session", {
			requested: requestedIds.length,
			accepted: resolvedIds.size,
			sourceSessionId: input.sourceSessionId,
		});
	}
	for (const fileName of requestedNames) {
		const matchedId =
			ownedByFileName.get(fileName.toLowerCase()) ??
			ownedByFileName.get(safeFileName(fileName).toLowerCase());
		if (matchedId !== undefined) resolvedIds.add(matchedId);
	}
	if (
		input.autoStageRecentFiles === true &&
		requestedIds.length === 0 &&
		requestedNames.length === 0
	) {
		for (const id of recentCallerFileIds) resolvedIds.add(id);
	}
	const accepted = [...resolvedIds];
	const mediaRows =
		accepted.length === 0
			? []
			: await input.database.select().from(media).where(inArray(media.id, accepted));
	const inputsDir = await safeInputsDirectory(input.sandboxPath);
	const directory = await open(
		inputsDir,
		constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
	);
	const used = new Set<string>();
	const staged: SandboxStagedInput[] = [];
	let total = 0;
	try {
		for (const row of mediaRows.slice(0, SANDBOX_INPUT_MAX_FILES)) {
			if (total + row.sizeBytes > SANDBOX_INPUT_MAX_TOTAL_BYTES) break;
			try {
				const stored = await input.media.findById(row.id);
				if (stored === undefined) continue;
				const bytes = await input.media.readBytes(stored.sha256);
				if (total + bytes.byteLength > SANDBOX_INPUT_MAX_TOTAL_BYTES) break;
				const effectiveMimeType =
					stored.mimeType === "application/octet-stream"
						? (sniffMimeForKind(stored.kind, bytes) ?? stored.mimeType)
						: stored.mimeType;
				const name = await writeExclusiveFile(
					{ fd: directory.fd, path: inputsDir },
					stagedFileName(owned.get(row.id) ?? row.id, effectiveMimeType),
					used,
					bytes,
				);
				total += bytes.byteLength;
				staged.push({
					mediaId: stored.id,
					mimeType: effectiveMimeType,
					name,
					sizeBytes: bytes.byteLength,
				});
			} catch (error) {
				input.logger.warn("sandbox input staging failed", {
					error: error instanceof Error ? error.message : String(error),
					mediaId: row.id,
				});
			}
		}
	} finally {
		await directory.close().catch(() => undefined);
	}
	return staged;
}

export function describeStagedInputs(inputs: readonly SandboxStagedInput[]): string {
	if (inputs.length === 0) return "";
	return [
		"Staged user input files are available under inputs/ (read-only guidance; the directory is writable because it is inside the sandbox):",
		...inputs.map(
			(entry) => `- inputs/${entry.name} (${entry.mimeType}, ${entry.sizeBytes} bytes)`,
		),
	].join("\n");
}

function mimeForOutput(fileName: string): { kind: MediaKind; mimeType: string } {
	const extension = extname(fileName).toLowerCase();
	switch (extension) {
		case ".csv":
			return { kind: "file", mimeType: "text/csv" };
		case ".gif":
			return { kind: "image", mimeType: "image/gif" };
		case ".htm":
		case ".html":
			return { kind: "file", mimeType: "text/html" };
		case ".jpeg":
		case ".jpg":
			return { kind: "image", mimeType: "image/jpeg" };
		case ".json":
			return { kind: "file", mimeType: "application/json" };
		case ".md":
			return { kind: "file", mimeType: "text/markdown" };
		case ".pdf":
			return { kind: "file", mimeType: "application/pdf" };
		case ".png":
			return { kind: "image", mimeType: "image/png" };
		case ".svg":
			return { kind: "file", mimeType: "image/svg+xml" };
		case ".txt":
		case ".log":
			return { kind: "file", mimeType: "text/plain" };
		case ".webp":
			return { kind: "image", mimeType: "image/webp" };
		case ".xml":
		case ".yaml":
		case ".yml":
			return { kind: "file", mimeType: "application/xml" };
		default:
			return { kind: "file", mimeType: "application/octet-stream" };
	}
}

/** Store bounded regular files the sandbox produced under output/. Symlinks are ignored. */
export async function collectSandboxOutputs(input: {
	readonly logger: Logger;
	readonly media: MediaService;
	/** Durable id of the conversation that started the run; its media tools may open the outputs. */
	readonly ownerConversationId: string | undefined;
	readonly sandboxPath: string;
	readonly sandboxSessionId: string;
}): Promise<readonly SandboxOutputFile[]> {
	const outputDir = join(input.sandboxPath, "output");
	const resolved = await realpath(outputDir).catch(() => undefined);
	if (resolved === undefined) return [];
	const entries = await readdir(resolved).catch(() => []);
	const outputs: SandboxOutputFile[] = [];
	for (const entry of entries.slice(0, SANDBOX_OUTPUT_MAX_FILES * 2)) {
		if (outputs.length >= SANDBOX_OUTPUT_MAX_FILES) break;
		const path = join(resolved, entry);
		try {
			const info = await lstat(path);
			if (!info.isFile() || info.isSymbolicLink()) continue;
			const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
			try {
				const opened = await handle.stat();
				if (!opened.isFile() || opened.size <= 0 || opened.size > SANDBOX_OUTPUT_MAX_FILE_BYTES) {
					continue;
				}
				const bytes = Buffer.alloc(opened.size);
				let offset = 0;
				while (offset < bytes.byteLength) {
					const read = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
					if (read.bytesRead === 0) break;
					offset += read.bytesRead;
				}
				const content = bytes.subarray(0, offset);
				const kind = mimeForOutput(entry);
				const stored = await input.media.store({
					bytes: content,
					kind: kind.kind,
					metadata: {
						...(input.ownerConversationId === undefined
							? {}
							: conversationMediaMetadata(input.ownerConversationId)),
						fileName: entry,
						sandboxSessionId: input.sandboxSessionId,
						sha256: createHash("sha256").update(content).digest("hex"),
					},
					mimeType: kind.mimeType,
					origin: {
						conversationId: input.ownerConversationId,
						origin: "outbound_file",
						parameters: {
							fileName: entry,
							sandboxSessionId: input.sandboxSessionId,
						},
					},
					source: "generated",
				});
				outputs.push({
					fileName: safeFileName(entry),
					mediaId: stored.id,
					mimeType: stored.mimeType,
					sizeBytes: stored.sizeBytes,
				});
			} finally {
				await handle.close().catch(() => undefined);
			}
		} catch (error) {
			input.logger.warn("sandbox output collection failed", {
				error: error instanceof Error ? error.message : String(error),
				file: entry,
				sandboxSessionId: input.sandboxSessionId,
			});
		}
	}
	return outputs;
}
