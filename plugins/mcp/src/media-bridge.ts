import { isPlainObject } from "es-toolkit";
import type {
	McpBridgeMediaKind,
	McpMediaBridgeResult,
	McpMediaIngestItem,
	McpStagedMediaFile,
} from "@tsukaima/contracts";
import type { TsukaimaMcpMediaBridge } from "@tsukaima/core";
import {
	conversationMediaMetadata,
	type PluginMediaApi,
	type PluginMediaRecord,
	type PluginStagedMediaFile,
} from "@tsukaima/sdk";

const MEDIA_URI_PATTERN = /tsukaima:\/\/media\/([A-Za-z0-9][A-Za-z0-9._:-]*)/gu;
const EXACT_MEDIA_URI_PATTERN = /^tsukaima:\/\/media\/([A-Za-z0-9][A-Za-z0-9._:-]*)$/u;
const CANDIDATE_MEDIA_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,127}$/u;
const MEDIA_KEY_HINT_PATTERN =
	/^(?:media_?id|path|file|image|img|audio|video|media|input|src|source|avatar|mask|reference|ref|photo|pic|picture|attachment|frame|clip|doc|document|url|uri)(?:s)?(?:[_-]?\d+)?$/iu;
const EXACT_ID_KEY_PATTERN = /^id$/iu;
const MEDIA_ID_TAG_PATTERN = /\bmediaId=([A-Za-z0-9][A-Za-z0-9._:-]{2,127})(?![\w:.-])/u;
const FILE_URI_MEDIA_PATTERN =
	/file:\/\/(\/[^\s"'`<>()[\]{}]+?\.(?:png|jpe?g|webp|gif|bmp|svg|mp3|wav|ogg|oga|opus|m4a|aac|flac|mp4|mov|webm|mkv|avi))/giu;
const QUOTED_PATH_MEDIA_PATTERN =
	/["'`](\/[^"'`\n\r]+?\.(?:png|jpe?g|webp|gif|bmp|svg|mp3|wav|ogg|oga|opus|m4a|aac|flac|mp4|mov|webm|mkv|avi))["'`]/giu;
const UNQUOTED_PATH_MEDIA_PATTERN =
	/(?:^|[\s:=(,[{`"'])(\/[^\s"'`<>()[\]{},;]+?\.(?:png|jpe?g|webp|gif|bmp|svg|mp3|wav|ogg|oga|opus|m4a|aac|flac|mp4|mov|webm|mkv|avi))(?=$|[\s"'`<>()[\]{},;:.!?])/giu;

const EXTENSION_KIND: Readonly<Record<string, McpBridgeMediaKind>> = {
	".aac": "audio",
	".avi": "video",
	".bmp": "image",
	".flac": "audio",
	".gif": "image",
	".jpeg": "image",
	".jpg": "image",
	".m4a": "audio",
	".mkv": "video",
	".mov": "video",
	".mp3": "audio",
	".mp4": "video",
	".oga": "audio",
	".ogg": "audio",
	".opus": "audio",
	".png": "image",
	".svg": "image",
	".wav": "audio",
	".webm": "video",
	".webp": "image",
};

type McpContentBlock =
	| { readonly type: "text"; readonly text: string }
	| { readonly data: string; readonly mimeType: string; readonly type: "image" };

function inferKindFromPath(filePath: string): McpBridgeMediaKind | undefined {
	const dot = filePath.lastIndexOf(".");
	if (dot < 0) return undefined;
	return EXTENSION_KIND[filePath.slice(dot).toLowerCase()];
}

function mediaKeyHintSegments(key: string): string[] {
	return key
		.replace(/([a-z0-9])([A-Z])/gu, "$1_$2")
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/gu)
		.filter((segment) => segment.length > 0);
}

function isMediaKeyHint(key: string | undefined): boolean {
	if (key === undefined) return false;
	if (EXACT_ID_KEY_PATTERN.test(key)) return true;
	if (MEDIA_KEY_HINT_PATTERN.test(key)) return true;
	return mediaKeyHintSegments(key).some((segment) => MEDIA_KEY_HINT_PATTERN.test(segment));
}

const MEDIA_SCHEMA_MAX_DEPTH = 6;
const MEDIA_SCHEMA_HINT_PATTERN =
	/^(?:media_?id|path|file|image|img|audio|video|media|avatar|mask|reference|ref|photo|pic|picture|attachment|frame|clip|doc|document)(?:s)?(?:[_-]?\d+)?$/iu;

function isMediaSchemaKeyHint(key: string): boolean {
	if (MEDIA_SCHEMA_HINT_PATTERN.test(key)) return true;
	return mediaKeyHintSegments(key).some((segment) => MEDIA_SCHEMA_HINT_PATTERN.test(segment));
}

function schemaHasMediaInputSchema(schema: unknown, depth: number): boolean {
	if (depth > MEDIA_SCHEMA_MAX_DEPTH || !isPlainObject(schema)) return false;
	const properties = schema.properties;
	if (isPlainObject(properties)) {
		for (const key of Object.keys(properties)) {
			if (isMediaSchemaKeyHint(key)) return true;
		}
	}
	for (const value of Object.values(schema)) {
		if (schemaHasMediaInputSchema(value, depth + 1)) return true;
	}
	return false;
}

export function hasMediaInputSchema(schema: unknown): boolean {
	return schemaHasMediaInputSchema(schema, 0);
}

function decodeBase64Payload(data: string): Buffer {
	const comma = data.startsWith("data:") ? data.indexOf(",") : -1;
	const raw = comma >= 0 ? data.slice(comma + 1) : data;
	return Buffer.from(raw, "base64");
}

function toIngestItem(
	record: PluginMediaRecord,
	source: McpMediaIngestItem["source"],
): McpMediaIngestItem {
	return {
		height: record.height !== null && record.height > 0 ? record.height : null,
		kind: record.kind,
		mediaId: record.id,
		mimeType: record.mimeType,
		sha256: record.sha256,
		sizeBytes: record.sizeBytes,
		source,
		width: record.width !== null && record.width > 0 ? record.width : null,
	};
}

function toStagedContract(staged: PluginStagedMediaFile): McpStagedMediaFile {
	return {
		expiresAtMs: staged.expiresAtMs,
		filePath: staged.filePath,
		mediaId: staged.mediaId,
		mimeType: staged.mimeType,
		sizeBytes: staged.sizeBytes,
	};
}

function collectCandidatePathsFromJson(value: unknown, output: Set<string>): void {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.startsWith("file:///")) {
			const filePath = trimmed.slice("file://".length);
			if (inferKindFromPath(filePath) !== undefined) output.add(filePath);
			return;
		}
		if (trimmed.startsWith("/") && inferKindFromPath(trimmed) !== undefined) {
			output.add(trimmed);
		}
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) collectCandidatePathsFromJson(item, output);
		return;
	}
	if (isPlainObject(value)) {
		for (const entry of Object.values(value)) collectCandidatePathsFromJson(entry, output);
	}
}

function extractCandidateLocalMediaPaths(text: string): string[] {
	const candidates = new Set<string>();
	const trimmed = text.trim();
	if (
		(trimmed.startsWith("{") && trimmed.endsWith("}")) ||
		(trimmed.startsWith("[") && trimmed.endsWith("]"))
	) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			collectCandidatePathsFromJson(parsed, candidates);
		} catch {
			// Fall back to text pattern scanning when JSON parsing fails.
		}
	}

	for (const pattern of [
		FILE_URI_MEDIA_PATTERN,
		QUOTED_PATH_MEDIA_PATTERN,
		UNQUOTED_PATH_MEDIA_PATTERN,
	]) {
		pattern.lastIndex = 0;
		for (const match of text.matchAll(pattern)) {
			const candidate = match[1];
			if (candidate !== undefined && inferKindFromPath(candidate) !== undefined) {
				candidates.add(candidate);
			}
		}
	}

	return [...candidates];
}

/**
 * Automatic MCP <-> MediaStore closed-loop bridge.
 * Stages canonical `mediaId` and `tsukaima://media/<id>` arguments to host-managed temporary files
 * on input (with idempotent `finally` cleanup) and auto-ingests returned image blocks and local
 * media file paths into `MediaStore` on output.
 */
export class McpMediaBridge implements TsukaimaMcpMediaBridge {
	readonly #media: PluginMediaApi;
	readonly #activeStagedPaths = new Set<string>();

	constructor(media: PluginMediaApi) {
		this.#media = media;
	}

	async stageInputArguments(
		input: Record<string, unknown>,
		options?: { readonly ttlMs?: number | undefined },
	): Promise<{
		readonly args: Record<string, unknown>;
		readonly cleanup: () => Promise<void>;
		readonly stagedFiles: readonly McpStagedMediaFile[];
	}> {
		if (typeof this.#media.stageToTempFile !== "function") {
			return {
				args: input,
				cleanup: async () => {},
				stagedFiles: [],
			};
		}
		const stageToTempFile = this.#media.stageToTempFile.bind(this.#media);
		const stagedByMediaId = new Map<string, PluginStagedMediaFile>();
		const stagedHandles: PluginStagedMediaFile[] = [];

		const stageOnce = async (mediaId: string, filenameHint?: string): Promise<string> => {
			const existing = stagedByMediaId.get(mediaId);
			if (existing !== undefined) return existing.filePath;
			const stageOptions = {
				...(filenameHint === undefined ? {} : { filenameHint }),
				...(options?.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
			};
			const staged = await stageToTempFile(
				mediaId,
				Object.keys(stageOptions).length === 0 ? undefined : stageOptions,
			);
			stagedByMediaId.set(mediaId, staged);
			stagedHandles.push(staged);
			this.#activeStagedPaths.add(staged.filePath);
			return staged.filePath;
		};

		const cleanup = async (): Promise<void> => {
			const handles = stagedHandles.splice(0, stagedHandles.length);
			await Promise.allSettled(
				handles.map(async (handle) => {
					this.#activeStagedPaths.delete(handle.filePath);
					await handle.cleanup();
				}),
			);
		};

		const rewriteString = async (value: string, keyHint: string | undefined): Promise<string> => {
			const exactUri = EXACT_MEDIA_URI_PATTERN.exec(value);
			if (exactUri?.[1] !== undefined) {
				return await stageOnce(exactUri[1], keyHint);
			}

			MEDIA_URI_PATTERN.lastIndex = 0;
			const uriMatches = [...value.matchAll(MEDIA_URI_PATTERN)];
			if (uriMatches.length > 0) {
				let rewritten = "";
				let cursor = 0;
				for (const match of uriMatches) {
					const matchedId = match[1];
					const index = match.index ?? 0;
					rewritten += value.slice(cursor, index);
					if (matchedId !== undefined) {
						rewritten += await stageOnce(matchedId, keyHint);
					} else {
						rewritten += match[0];
					}
					cursor = index + match[0].length;
				}
				rewritten += value.slice(cursor);
				return rewritten;
			}

			if (isMediaKeyHint(keyHint) && MEDIA_ID_TAG_PATTERN.test(value)) {
				const mediaId = MEDIA_ID_TAG_PATTERN.exec(value)?.[1];
				if (mediaId !== undefined) {
					const record = await this.#media.findById(mediaId);
					if (record !== undefined) {
						return await stageOnce(record.id, keyHint);
					}
				}
			}

			if (
				isMediaKeyHint(keyHint) &&
				CANDIDATE_MEDIA_ID_PATTERN.test(value) &&
				!value.includes("/") &&
				!value.includes("\\")
			) {
				const record = await this.#media.findById(value);
				if (record !== undefined) {
					return await stageOnce(record.id, keyHint);
				}
			}

			return value;
		};

		const rewriteValue = async (
			value: unknown,
			keyHint: string | undefined,
			seen: WeakSet<object>,
		): Promise<unknown> => {
			if (typeof value === "string") {
				return await rewriteString(value, keyHint);
			}
			if (Array.isArray(value)) {
				if (seen.has(value)) return value;
				seen.add(value);
				const next: unknown[] = [];
				for (const item of value) {
					next.push(await rewriteValue(item, keyHint, seen));
				}
				return next;
			}
			if (isPlainObject(value)) {
				if (seen.has(value)) return value;
				seen.add(value);
				const next: Record<string, unknown> = {};
				for (const [key, entry] of Object.entries(value)) {
					next[key] = await rewriteValue(entry, key, seen);
				}
				return next;
			}
			return value;
		};

		try {
			const args = (await rewriteValue(input, undefined, new WeakSet())) as Record<string, unknown>;
			return {
				args,
				cleanup,
				stagedFiles: stagedHandles.map(toStagedContract),
			};
		} catch (error) {
			await cleanup();
			throw error;
		}
	}

	async ingestToolOutput(output: {
		readonly content: readonly McpContentBlock[];
		/** Conversation that ran the tool, so it can open the ingested media by `mediaId`. */
		readonly conversationId?: string | undefined;
		readonly isError: boolean;
		readonly stagedInputMediaIds?: readonly string[] | undefined;
	}): Promise<{
		readonly bridge: McpMediaBridgeResult;
		readonly content: readonly McpContentBlock[];
	}> {
		const stagedInputMediaIds = [...(output.stagedInputMediaIds ?? [])];
		if (output.isError) {
			return {
				bridge: { ingested: [], stagedInputMediaIds },
				content: output.content,
			};
		}

		const ingested: McpMediaIngestItem[] = [];
		const seenIngestedKeys = new Set<string>();
		const scope =
			output.conversationId === undefined
				? {}
				: { metadata: conversationMediaMetadata(output.conversationId) };
		const storeFromLocalFile = this.#media.storeFromLocalFile?.bind(this.#media);

		for (const block of output.content) {
			if (block.type === "image") {
				const bytes = decodeBase64Payload(block.data);
				if (bytes.byteLength === 0) continue;
				const record = await this.#media.store({
					bytes,
					kind: "image",
					...scope,
					mimeType: block.mimeType,
					origin: {
						conversationId: output.conversationId,
						origin: "generated",
					},
					source: "generated",
				});
				const dedupeKey = `inline:${record.id}`;
				if (!seenIngestedKeys.has(dedupeKey)) {
					seenIngestedKeys.add(dedupeKey);
					ingested.push(toIngestItem(record, "inline-image"));
				}
				continue;
			}

			if (storeFromLocalFile === undefined) continue;
			for (const candidatePath of extractCandidateLocalMediaPaths(block.text)) {
				if (this.#activeStagedPaths.has(candidatePath)) continue;
				const kind = inferKindFromPath(candidatePath);
				if (kind === undefined) continue;
				try {
					const record = await storeFromLocalFile(candidatePath, {
						kind,
						...scope,
						origin: {
							conversationId: output.conversationId,
							origin: "generated",
						},
						source: "generated",
					});
					const dedupeKey = `file:${record.id}`;
					if (!seenIngestedKeys.has(dedupeKey)) {
						seenIngestedKeys.add(dedupeKey);
						ingested.push(toIngestItem(record, "local-file"));
					}
				} catch {
					// Ignore non-existent, disallowed, or invalid candidate paths without failing the tool call.
				}
			}
		}

		const bridge: McpMediaBridgeResult = {
			ingested,
			stagedInputMediaIds,
		};
		if (ingested.length === 0) {
			return { bridge, content: output.content };
		}

		const summaryBlock: McpContentBlock = {
			text: `MediaStore ingested ${ingested.length} item(s): ${JSON.stringify(bridge)}`,
			type: "text",
		};
		return {
			bridge,
			content: [...output.content, summaryBlock],
		};
	}
}
