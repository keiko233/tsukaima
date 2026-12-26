import type { MessagePart } from "@tsukaima/contracts";
import type { OneBotConfig, OneBotSegment } from "./types.ts";

export const DEFAULT_ACTION_TIMEOUT_MS = 5_000;
/** Uploading sticker/media bytes can take much longer than a plain text send. */
export const DEFAULT_MEDIA_ACTION_TIMEOUT_MS = 30_000;

/** QQ renders an `image` segment as a native animated sticker when these fields are set. */
const NATIVE_STICKER_SUMMARY = "[动画表情]";

export interface OneBotSegmentOptions {
	/** Send sticker media as QQ native animated stickers instead of plain images. Default true. */
	readonly nativeSticker?: boolean | undefined;
}

const mediaFile = (part: MessagePart): string | undefined => {
	if (part.type === "text" || part.type === "mention" || part.type === "channel-native") {
		return undefined;
	}
	return part.channelRef ?? part.sourceUrl ?? part.sha256 ?? part.mediaId;
};

/**
 * A local filesystem reference is only valid inside the process that owns the path. NapCat runs
 * as its own container, so such parts must be read through the host media bridge and re-sent as
 * inline `base64://` bytes instead of being copied into the outbound payload verbatim.
 */
export const isLocalMediaReference = (value: string): boolean =>
	value.startsWith("/") || value.startsWith("file://");

const nativeStickerEnabled = (options?: OneBotSegmentOptions): boolean =>
	options?.nativeSticker !== false;

const hasRenderableMedia = (parts: readonly MessagePart[]): boolean =>
	parts.some((p) => p.type !== "text" && p.type !== "mention" && p.type !== "channel-native");

const isStandaloneMediaPart = (part: MessagePart): boolean =>
	part.type !== "text" && part.type !== "mention" && part.type !== "channel-native";

export const supportsQuoteReply = (batch: readonly MessagePart[]): boolean =>
	batch.length > 0 &&
	!batch.some((part) => part.type === "video" || part.type === "audio" || part.type === "file");

/**
 * Split outbound parts into ordered OneBot message batches so text and every media part
 * (`image`, `sticker`, `audio`, `video`, `file`) are sent as separate messages.
 *
 * NapCat/NTQQ cannot mix `video`, `record`, or `file` with text in a single message, and mixing
 * text with `image` or `sticker` creates combined graphic-text bubbles / breaks native animated
 * stickers. Consecutive text, `mention`, and `channel-native` parts stay grouped in one batch.
 */
export const splitOutboundPartBatches = (parts: readonly MessagePart[]): MessagePart[][] => {
	if (parts.length === 0) return [[]];
	const batches: MessagePart[][] = [];
	let textBatch: MessagePart[] = [];
	const flushText = () => {
		if (textBatch.length > 0) {
			batches.push(textBatch);
			textBatch = [];
		}
	};
	for (const part of parts) {
		if (isStandaloneMediaPart(part)) {
			flushText();
			batches.push([part]);
		} else {
			textBatch.push(part);
		}
	}
	flushText();
	return batches.length === 0 ? [[]] : batches;
};

/**
 * Outbound sends carrying media get a longer default timeout because NapCat uploads the bytes
 * before answering. An explicit `actionTimeoutMs` always wins.
 */
export const outboundActionTimeoutMs = (
	config: OneBotConfig,
	parts: readonly MessagePart[],
): number =>
	config.actionTimeoutMs ??
	(hasRenderableMedia(parts) ? DEFAULT_MEDIA_ACTION_TIMEOUT_MS : DEFAULT_ACTION_TIMEOUT_MS);

/**
 * Serialize a core message part into OneBot v11 segments. `channel-native` parts degrade to
 * their safe summary because the remote platform cannot render an opaque local structure.
 */
export const toSegments = (
	parts: readonly MessagePart[],
	options?: OneBotSegmentOptions,
): OneBotSegment[] => {
	const segments: OneBotSegment[] = [];
	for (const part of parts) {
		switch (part.type) {
			case "text":
				segments.push({ data: { text: part.text }, type: "text" });
				break;
			case "image": {
				const file = mediaFile(part);
				if (file !== undefined) segments.push({ data: { file }, type: "image" });
				break;
			}
			case "sticker": {
				const face = /^face:(.+)$/u.exec(part.channelRef ?? "");
				if (face?.[1] !== undefined) {
					segments.push({ data: { id: face[1] }, type: "face" });
					break;
				}
				const file = mediaFile(part);
				if (file !== undefined) {
					// `sub_type: 1` is NapCat/QQ's collected animated sticker subtype; `summary`
					// keeps clients that ignore it from rendering an empty image.
					segments.push({
						data: nativeStickerEnabled(options)
							? { file, sub_type: 1, summary: NATIVE_STICKER_SUMMARY }
							: { file },
						type: "image",
					});
				}
				break;
			}
			case "audio": {
				const file = mediaFile(part);
				if (file !== undefined) {
					const data: Record<string, unknown> = { file };
					if (part.sourceUrl !== undefined) data.url = part.sourceUrl;
					if (part.durationMs !== undefined) data.duration = part.durationMs;
					segments.push({ data, type: "record" });
				}
				break;
			}
			case "video": {
				const file = mediaFile(part);
				if (file !== undefined) {
					const data: Record<string, unknown> = { file };
					if (part.sourceUrl !== undefined) data.url = part.sourceUrl;
					if (part.durationMs !== undefined) data.duration = part.durationMs;
					segments.push({ data, type: "video" });
				}
				break;
			}
			case "file": {
				const file = mediaFile(part);
				if (file !== undefined) {
					segments.push({
						data: {
							file,
							name: part.fileName,
							...(part.mimeType === undefined ? {} : { mime_type: part.mimeType }),
							...(part.sizeBytes === undefined ? {} : { size: part.sizeBytes }),
						},
						type: "file",
					});
				}
				break;
			}
			case "mention": {
				const qq = part.all === true ? "all" : part.userId?.trim();
				if (qq) segments.push({ data: { qq }, type: "at" });
				break;
			}
			case "channel-native":
				if (part.summary !== undefined && part.summary.trim().length > 0) {
					segments.push({ data: { text: part.summary }, type: "text" });
				}
				break;
		}
	}
	return segments;
};

export const textOfSegments = (segments: unknown): string => {
	if (!Array.isArray(segments)) return "";
	return segments
		.map((segment) => {
			if (typeof segment !== "object" || segment === null) return "";
			const record = segment as { data?: Record<string, unknown>; type?: unknown };
			if (record.type === "text" && typeof record.data?.text === "string") return record.data.text;
			if (record.type === "at" && record.data?.qq !== undefined)
				return `@${String(record.data.qq)}`;
			return typeof record.type === "string" ? `[${record.type}]` : "";
		})
		.join("")
		.trim();
};
