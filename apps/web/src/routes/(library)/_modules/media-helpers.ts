import type {
	MediaDeleteItemResult,
	MediaDeleteOutput,
	MediaItemSummary,
	MediaLibraryKind,
	MediaLibrarySource,
	MediaOriginKind,
} from "@tsukaima/contracts";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";

export type MediaViewMode = "grid" | "list";

export interface MediaSearch {
	readonly conversationId?: string;
	readonly favorite?: boolean;
	readonly kind?: MediaLibraryKind;
	readonly model?: string;
	readonly origin?: MediaOriginKind;
	readonly q?: string;
	readonly view?: MediaViewMode;
}

export const MEDIA_KINDS: readonly MediaLibraryKind[] = [
	"image",
	"video",
	"audio",
	"file",
	"sticker",
];

export const MEDIA_ORIGINS: readonly MediaOriginKind[] = [
	"generated",
	"received",
	"uploaded",
	"device_screenshot",
	"avatar",
	"outbound_file",
];

const VALID_KINDS = new Set<string>(MEDIA_KINDS);
const VALID_ORIGINS = new Set<string>(MEDIA_ORIGINS);

export const MEDIA_VIEW_STORAGE_KEY = "tsukaima.webui.library.media-view.v1";
export const MAX_SEND_MEDIA = 16;
export const MAX_DELETE_MEDIA = 100;
export const MEDIA_PAGE_SIZE = 60;

export function parseMediaSearch(search: Record<string, unknown>): MediaSearch {
	const q = typeof search.q === "string" ? search.q.trim() : "";
	const model = typeof search.model === "string" ? search.model.trim() : "";
	const conversationId =
		typeof search.conversationId === "string" ? search.conversationId.trim() : "";
	const favorite =
		search.favorite === true || search.favorite === "true" || search.favorite === "1";
	const kind =
		typeof search.kind === "string" && VALID_KINDS.has(search.kind)
			? (search.kind as MediaLibraryKind)
			: undefined;
	const origin =
		typeof search.origin === "string" && VALID_ORIGINS.has(search.origin)
			? (search.origin as MediaOriginKind)
			: undefined;
	const view =
		search.view === "grid" || search.view === "list" ? (search.view as MediaViewMode) : undefined;

	return {
		...(conversationId.length > 0 ? { conversationId } : {}),
		...(favorite ? { favorite: true } : {}),
		...(kind !== undefined ? { kind } : {}),
		...(model.length > 0 ? { model } : {}),
		...(origin !== undefined ? { origin } : {}),
		...(q.length > 0 ? { q } : {}),
		...(view !== undefined ? { view } : {}),
	};
}

export function readStoredMediaView(): MediaViewMode {
	if (typeof window === "undefined") return "grid";
	try {
		return window.localStorage.getItem(MEDIA_VIEW_STORAGE_KEY) === "list" ? "list" : "grid";
	} catch {
		return "grid";
	}
}

export function saveStoredMediaView(view: MediaViewMode): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(MEDIA_VIEW_STORAGE_KEY, view);
	} catch {
		// Ignore quota or private-mode errors.
	}
}

export function mediaContentUrl(mediaId: string): string {
	return `/media/${encodeURIComponent(mediaId)}`;
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	const kb = bytes / 1024;
	if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
	const mb = kb / 1024;
	if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
	const gb = mb / 1024;
	return `${gb < 10 ? gb.toFixed(2) : gb.toFixed(1)} GB`;
}

export function formatDurationCompact(durationMs: number | null | undefined): string | null {
	if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) {
		return null;
	}
	const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function mediaKindLabel(kind: MediaLibraryKind): string {
	switch (kind) {
		case "image":
			return m.library_media_kind_image();
		case "video":
			return m.library_media_kind_video();
		case "audio":
			return m.library_media_kind_audio();
		case "sticker":
			return m.library_media_kind_sticker();
		case "file":
			return m.library_media_kind_file();
	}
}

export function mediaOriginLabel(origin: MediaOriginKind): string {
	switch (origin) {
		case "generated":
			return m.library_media_origin_generated();
		case "received":
			return m.library_media_origin_received();
		case "uploaded":
			return m.library_media_origin_uploaded();
		case "device_screenshot":
			return m.library_media_origin_device_screenshot();
		case "avatar":
			return m.library_media_origin_avatar();
		case "outbound_file":
			return m.library_media_origin_outbound_file();
	}
}

export function mediaSourceLabel(source: MediaLibrarySource): string {
	switch (source) {
		case "channel":
			return m.library_media_source_channel();
		case "webui":
			return m.library_media_source_webui();
		case "migration":
			return m.library_media_source_migration();
		case "generated":
			return m.library_media_source_generated();
	}
}

/**
 * Tile and detail title: first 40 characters of `latestOrigin.prompt`, else the kind word (library.md).
 */
export function mediaDisplayTitle(item: Pick<MediaItemSummary, "kind" | "latestOrigin">): string {
	const prompt = item.latestOrigin?.prompt?.replace(/\s+/g, " ").trim() ?? "";
	if (prompt.length === 0) return mediaKindLabel(item.kind);
	const chars = Array.from(prompt);
	return chars.length <= 40 ? prompt : chars.slice(0, 40).join("");
}

export function dayBucketKey(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function formatDayHeading(iso: string, now = new Date()): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const locale = getLocale() === "zh-cn" ? "zh-CN" : "en";
	const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const startOfDay = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const diffDays = Math.round((startOfToday - startOfDay) / 86_400_000);
	if (diffDays === 0) return m.library_media_today();
	if (diffDays === 1) return m.library_media_yesterday();
	if (diffDays > 1 && diffDays < 7) {
		return new Intl.DateTimeFormat(locale, { weekday: "long" }).format(date);
	}
	return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(date);
}

export interface MediaDayGroup {
	readonly key: string;
	readonly label: string;
	readonly items: readonly MediaItemSummary[];
}

export function groupMediaByDay(
	items: readonly MediaItemSummary[],
	now = new Date(),
): MediaDayGroup[] {
	const groups: MediaDayGroup[] = [];
	const byKey = new Map<string, MediaItemSummary[]>();
	for (const item of items) {
		const key = dayBucketKey(item.createdAt);
		let bucket = byKey.get(key);
		if (bucket === undefined) {
			bucket = [];
			byKey.set(key, bucket);
			groups.push({ key, label: formatDayHeading(item.createdAt, now), items: bucket });
		}
		bucket.push(item);
	}
	return groups;
}

export interface PartitionedDeleteResults {
	readonly deletedCount: number;
	readonly freedBytes: number;
	readonly messageRefs: readonly MediaDeleteItemResult[];
	readonly otherRefs: readonly MediaDeleteItemResult[];
	readonly failed: readonly MediaDeleteItemResult[];
	readonly notFound: readonly MediaDeleteItemResult[];
}

export function partitionDeleteResults(output: MediaDeleteOutput): PartitionedDeleteResults {
	const messageRefs: MediaDeleteItemResult[] = [];
	const otherRefs: MediaDeleteItemResult[] = [];
	const failed: MediaDeleteItemResult[] = [];
	const notFound: MediaDeleteItemResult[] = [];
	for (const result of output.results) {
		if (result.status === "referenced") {
			if (result.referenceKind === "messages") messageRefs.push(result);
			else otherRefs.push(result);
		} else if (result.status === "failed") {
			failed.push(result);
		} else if (result.status === "not_found") {
			notFound.push(result);
		}
	}
	return {
		deletedCount: output.deleted,
		freedBytes: output.freedBytes,
		messageRefs,
		otherRefs,
		failed,
		notFound,
	};
}

export function hasActiveMediaFilters(search: MediaSearch): boolean {
	return Boolean(
		search.favorite ||
		search.kind !== undefined ||
		search.origin !== undefined ||
		search.conversationId !== undefined ||
		search.model !== undefined ||
		(search.q !== undefined && search.q.length > 0),
	);
}

export function hasNonEmptyPrompt(item: Pick<MediaItemSummary, "latestOrigin">): boolean {
	return (item.latestOrigin?.prompt?.trim().length ?? 0) > 0;
}

export function mediaPageTitle(search: MediaSearch): string {
	if (search.favorite) return m.library_sidebar_favorites();
	if (search.origin === "device_screenshot") return m.library_sidebar_screenshots();
	return m.library_sidebar_all_media();
}
