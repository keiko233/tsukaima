import { STICKER_MEME_PLUGIN_ID } from "./manifest.ts";

/** Browser-safe view of the fields this panel receives over plugin RPC. */
export interface StickerPack {
	readonly id: string;
	readonly name: string;
	readonly source: string;
	readonly enabled: boolean;
	readonly tags: readonly string[];
	readonly personaIds: readonly string[];
	readonly metadata: Record<string, unknown>;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface StickerItem {
	readonly id: string;
	readonly packId: string;
	readonly name: string;
	readonly description: string;
	readonly keywords: readonly string[];
	readonly emotions: readonly string[];
	readonly mimeType: string;
	readonly mediaId: string;
	readonly hash: string;
	readonly width: number | null;
	readonly height: number | null;
	readonly enabled: boolean;
	readonly reviewStatus: string;
	readonly score: number;
	readonly semantic?: {
		readonly confidence: number;
		readonly labels: readonly string[];
		readonly source: string;
	};
	readonly useCount: number;
	readonly lastUsedAt: string | null;
	readonly sourceConversationId: string | null;
	readonly sourceConversationTitle?: string | null;
	readonly revokedAt: string | null;
	readonly createdAt: string;
	readonly updatedAt: string;
}

export interface PackRow extends StickerPack {
	readonly itemCount: number;
}

export type ItemRow = StickerItem;

export interface StatsRow {
	readonly approved: number;
	readonly items: number;
	readonly packs: number;
	readonly pending: number;
	readonly rejected: number;
	readonly revoked: number;
	readonly sends: number;
	readonly usage: number;
}

export interface PreviewRow {
	readonly dataBase64: string;
	readonly mediaId: string;
	readonly mimeType: string;
}

export interface ExportRow {
	readonly files: readonly { readonly dataBase64: string; readonly path: string }[];
	readonly manifest: Record<string, unknown>;
	readonly warnings?: readonly string[];
}

export interface TelegramImportRow {
	readonly classified: number;
	readonly classifier: string;
	readonly deduped: number;
	readonly dryRun: boolean;
	readonly items: number;
	readonly missingMedia: number;
	readonly setName: string;
	readonly skipped: number;
	readonly title: string;
	readonly warnings: readonly string[];
}

export interface UrlImportRow {
	readonly convertedFromVideo: boolean;
	readonly duplicate: boolean;
	readonly item: ItemRow;
	readonly originalMimeType: string;
	readonly pack: PackRow;
}

export interface QqRecentMediaRow {
	readonly alreadyInLibrary: boolean;
	readonly channelId: string;
	readonly conversationId: string;
	readonly conversationTitle: string;
	readonly createdAt: string;
	readonly existingItemId?: string;
	readonly mediaId: string;
	readonly messageId: string;
	readonly mimeType: string;
	readonly partType: "image" | "sticker";
	readonly previewText?: string;
	readonly sha256?: string;
}

export interface ReclassifyRow {
	readonly classifier: string;
	readonly skipped: number;
	readonly updated: number;
}

export interface SemanticModelRow {
	readonly capabilities: readonly string[];
	readonly id: string;
	readonly input: readonly string[];
	readonly name: string;
	readonly pluginId?: string;
	readonly providerId: string;
	readonly supportsImage: boolean;
}

export interface SemanticModelsResponse {
	readonly configuredCustom?: boolean;
	readonly models: readonly SemanticModelRow[];
}

export type SemanticMode = "auto" | "heuristic" | "vision";
export type TelegramAnimatedFormat = "gif" | "thumbnail";
export type TelegramVideoFormat = "gif" | "thumbnail";

export type JobKind =
	| "packs.importBundle"
	| "packs.importDir"
	| "packs.importDsh"
	| "semantic.reclassify"
	| "telegram.import";

export type JobStage =
	| "classifying"
	| "converting"
	| "done"
	| "downloading"
	| "error"
	| "fetching"
	| "saving";

export interface JobProgressRow {
	readonly classified: number;
	readonly current: number;
	readonly currentItem?: string;
	readonly dryRun?: boolean;
	readonly error?: string;
	readonly id: string;
	readonly kind: JobKind;
	readonly skipped: number;
	readonly stage: JobStage;
	readonly startedAt: string;
	readonly status: "completed" | "failed" | "running";
	readonly title?: string;
	readonly total: number | null;
	readonly updatedAt: string;
}

export interface ProgressResponse {
	readonly active: JobProgressRow | null;
	readonly jobs?: readonly JobProgressRow[];
}

export const AUTO_MODEL_OPTION = "";
export const CUSTOM_MODEL_OPTION = "__custom__";
export const STICKER_SIDEBAR_SYNC_EVENT = "tsukaima:sticker-meme-changed";

export const controlClass =
	"h-8 rounded-none border-0 border-b border-border bg-transparent px-0 text-xs text-ink transition-colors focus:border-ink focus:outline-none disabled:opacity-40";

export const textareaClass =
	"w-full rounded-none border border-border bg-transparent px-2.5 py-2 text-xs text-ink placeholder:text-muted-foreground focus:border-ink focus:outline-none disabled:opacity-40";

export function rpcName(suffix: string): string {
	return `${STICKER_MEME_PLUGIN_ID}.${suffix}`;
}

export function splitList(value: string): string[] {
	return value
		.split(",")
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
}

export function joinList(values: readonly string[]): string {
	return values.join(", ");
}

export function encodeModelOption(providerId: string, modelId: string): string {
	if (providerId.length === 0 || modelId.length === 0) {
		return AUTO_MODEL_OPTION;
	}
	return `${providerId}\u0000${modelId}`;
}

export function decodeModelOption(
	value: string,
): { readonly modelId: string; readonly providerId: string } | null {
	if (value === AUTO_MODEL_OPTION || value === CUSTOM_MODEL_OPTION) {
		return null;
	}
	const separator = value.indexOf("\u0000");
	if (separator <= 0) {
		return null;
	}
	return {
		modelId: value.slice(separator + 1),
		providerId: value.slice(0, separator),
	};
}

export function clampWorkerCount(value: string, fallback: number): number {
	const parsed = Number.parseInt(value, 10);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.max(1, Math.min(16, parsed));
}

export function emitStickerDataChanged(): void {
	const eventTarget = globalThis as typeof globalThis & {
		readonly CustomEvent?: new (type: string) => Event;
		readonly window?: EventTarget;
	};
	if (eventTarget.window && eventTarget.CustomEvent) {
		eventTarget.window.dispatchEvent(new eventTarget.CustomEvent(STICKER_SIDEBAR_SYNC_EVENT));
	}
}
