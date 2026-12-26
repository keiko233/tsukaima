import { z } from "zod";

/**
 * Leaf schemas shared by the domain model and the oRPC contract. They live in their own
 * module so `api.ts` can build the contract without importing `index.ts` back
 * (which would create a module evaluation cycle).
 */

const mediaReferenceShape = {
	/** Canonical `media.id` row (content-addressed by `sha256`). */
	mediaId: z.string().min(1).optional(),
	/**
	 * Content hash. Kept optional so historical `{ type: "image", sha256 }` rows keep
	 * parsing even before the matching `media` row exists.
	 */
	sha256: z.string().min(1).optional(),
	/** Remote/retrieval source that may be materialized into the media store later. */
	sourceUrl: z.string().min(1).optional(),
	/** Opaque platform reference (NapCat file id, local path, base64 marker, ...). */
	channelRef: z.string().min(1).optional(),
} as const;

/**
 * Bounded reason an inbound media part has no local bytes. It is deliberately an enum, never a
 * raw upstream error: the WebUI can render an honest unavailable state and a backfill can decide
 * whether a retry is worthwhile without trusting attacker-controlled text.
 */
export const mediaUnavailableReasonSchema = z.enum([
	"blocked_address",
	"blocked_content_type",
	"blocked_host",
	"blocked_scheme",
	"channel_fetch_failed",
	"channel_unavailable",
	"dns_failure",
	"expired",
	"http_error",
	"invalid_redirect",
	"invalid_url",
	"network_error",
	"not_found",
	"redirect_limit",
	"response_too_large",
	"timeout",
	"unknown",
]);
export type MediaUnavailableReason = z.infer<typeof mediaUnavailableReasonSchema>;

const mediaMetadataShape = {
	/** Set only when no bytes could be stored; `mediaId` stays absent in that case. */
	mediaUnavailableReason: mediaUnavailableReasonSchema.optional(),
	mimeType: z.string().min(1).optional(),
	sizeBytes: z.number().int().nonnegative().optional(),
	previewText: z.string().optional(),
	modelReadable: z.boolean().optional(),
} as const;

const imagePartSchema = z.object({
	...mediaReferenceShape,
	...mediaMetadataShape,
	height: z.number().int().positive().optional(),
	type: z.literal("image"),
	width: z.number().int().positive().optional(),
});

const stickerPartSchema = z.object({
	...mediaReferenceShape,
	...mediaMetadataShape,
	height: z.number().int().positive().optional(),
	type: z.literal("sticker"),
	width: z.number().int().positive().optional(),
});

const audioPartSchema = z.object({
	...mediaReferenceShape,
	...mediaMetadataShape,
	durationMs: z.number().int().nonnegative().optional(),
	transcript: z.string().optional(),
	transcriptStatus: z.enum(["ok", "fallback", "skipped", "failed"]).optional(),
	type: z.literal("audio"),
});

const videoFrameSchema = z.object({
	mediaId: z.string().min(1).optional(),
	offsetMs: z.number().int().nonnegative().optional(),
	sha256: z.string().min(1).optional(),
});

const videoPartSchema = z.object({
	...mediaReferenceShape,
	...mediaMetadataShape,
	durationMs: z.number().int().nonnegative().optional(),
	frames: z.array(videoFrameSchema).max(16).optional(),
	height: z.number().int().positive().optional(),
	type: z.literal("video"),
	width: z.number().int().positive().optional(),
});

const filePartSchema = z.object({
	...mediaReferenceShape,
	...mediaMetadataShape,
	fileName: z.string().min(1),
	type: z.literal("file"),
});

const mentionPartSchema = z.object({
	all: z.boolean().optional(),
	label: z.string().min(1).optional(),
	type: z.literal("mention"),
	userId: z.string().min(1).optional(),
});

const channelNativePartSchema = z.object({
	diagnostic: z.string().optional(),
	nativeType: z.string().min(1),
	rawRef: z.string().optional(),
	safeFields: z
		.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
		.optional(),
	summary: z.string().optional(),
	type: z.literal("channel-native"),
});

const messagePartUnionSchema = z.discriminatedUnion("type", [
	z.object({ text: z.string(), type: z.literal("text") }),
	imagePartSchema,
	stickerPartSchema,
	audioPartSchema,
	videoPartSchema,
	filePartSchema,
	mentionPartSchema,
	channelNativePartSchema,
]);

/**
 * A message part can reference bytes through a local media row, a content hash, a remote
 * source, or a platform-native reference. At least one is required so a persisted part is
 * always resolvable; legacy hash-only image/sticker rows remain valid.
 */
export const messagePartSchema = messagePartUnionSchema.superRefine((part, context) => {
	if (part.type === "text" || part.type === "channel-native") return;
	if (part.type === "mention") {
		if (part.all === true) return;
		if (part.userId === undefined || part.userId.trim().length === 0) {
			context.addIssue({
				code: "custom",
				message: "mention part requires userId or all: true",
				path: [],
			});
		}
		return;
	}
	if (
		part.mediaId === undefined &&
		part.sha256 === undefined &&
		part.sourceUrl === undefined &&
		part.channelRef === undefined
	) {
		context.addIssue({
			code: "custom",
			message: `${part.type} part requires mediaId, sha256, sourceUrl, or channelRef`,
			path: [],
		});
	}
});

export type MessagePart = z.infer<typeof messagePartSchema>;

/**
 * Human/model-facing fallback text for one part. Channel-native parts expose only their safe
 * summary; card payload URLs and IDs never leak through this helper.
 */
export function messagePartText(part: MessagePart): string {
	switch (part.type) {
		case "text":
			return part.text;
		case "image":
			return part.previewText ? `[image: ${part.previewText}]` : "[image]";
		case "sticker":
			return part.previewText ? `[sticker: ${part.previewText}]` : "[sticker]";
		case "audio": {
			if (part.transcript !== undefined && part.transcript.trim().length > 0) {
				return `[voice: ${part.transcript.trim()}]`;
			}
			return part.previewText ? `[audio: ${part.previewText}]` : "[audio]";
		}
		case "video":
			return part.previewText ? `[video: ${part.previewText}]` : "[video]";
		case "file":
			return `[file: ${part.fileName}]`;
		case "mention":
			return part.all === true ? "@all" : `@${part.label?.trim() || part.userId?.trim() || ""}`;
		case "channel-native":
			return part.summary !== undefined && part.summary.trim().length > 0
				? part.summary
				: `[${part.nativeType}]`;
	}
}

/** Joins part text with single spaces, matching existing message storage/display behavior. */
export function messagePartsText(parts: readonly MessagePart[]): string {
	return parts.map(messagePartText).join(" ").trim();
}

/** Media part kinds a delegation tool can analyze by canonical `media.id`. */
export type MessagePartMediaKind = Extract<MessagePart, { type: "audio" | "image" | "video" }>;

/**
 * Model-facing text for a stored media part that the running model cannot consume directly.
 *
 * `messagePartText` stays the neutral transcript rendering. This helper additionally exposes the
 * canonical `mediaId` (plus MIME type and duration when known) so a model that lacks the input
 * modality can still hand the exact reference to a delegation tool instead of guessing. The
 * reference is only emitted for bytes that actually live in the media store; a part that carries
 * a remote URL or an opaque channel reference would not be resolvable by id.
 */
export function messagePartMediaReferenceText(part: MessagePartMediaKind): string {
	const attributes: string[] = [];
	if (part.mediaId !== undefined) attributes.push(`mediaId=${part.mediaId}`);
	if (part.mimeType !== undefined && part.mimeType.length > 0)
		attributes.push(`mime=${part.mimeType}`);
	if (part.type !== "image" && part.durationMs !== undefined && part.durationMs > 0) {
		attributes.push(`duration=${Math.round(part.durationMs / 1000)}s`);
	}
	const suffix = attributes.length === 0 ? "" : ` ${attributes.join(" ")}`;
	return `[${part.type}${suffix}]`;
}

/**
 * Part text for one model-visible rendering. A stored media part keeps its canonical reference so
 * a tool can resolve it; everything else falls back to the neutral transcript text.
 */
export function messagePartModelText(part: MessagePart): string {
	if (part.type === "file" && part.mediaId !== undefined) {
		const mime = part.mimeType === undefined ? "" : ` mime=${part.mimeType}`;
		return `[file: ${part.fileName} mediaId=${part.mediaId}${mime}]`;
	}
	if (part.type === "audio" && part.transcript !== undefined && part.transcript.trim().length > 0) {
		const transcript = `[voice: ${part.transcript.trim()}]`;
		return part.mediaId === undefined
			? transcript
			: `${transcript} ${messagePartMediaReferenceText(part)}`;
	}
	return part.type === "audio" || part.type === "image" || part.type === "video"
		? messagePartMediaReferenceText(part)
		: messagePartText(part);
}

export const healthStateSchema = z.enum(["starting", "degraded", "ready", "maintenance", "failed"]);

export const healthResponseSchema = z.object({
	stage: z.string(),
	state: healthStateSchema,
	uptimeMs: z.number().int().nonnegative(),
	version: z.string(),
});

export type HealthResponse = z.infer<typeof healthResponseSchema>;
