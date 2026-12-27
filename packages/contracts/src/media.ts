import { z } from "zod";

export const MEDIA_KINDS = ["image", "sticker", "audio", "video", "file"] as const;
export const mediaKindSchema = z.enum(MEDIA_KINDS);
export type MediaLibraryKind = z.infer<typeof mediaKindSchema>;

export const MEDIA_SOURCES = ["channel", "webui", "migration", "generated"] as const;
export const mediaSourceSchema = z.enum(MEDIA_SOURCES);
export type MediaLibrarySource = z.infer<typeof mediaSourceSchema>;

export const MEDIA_ORIGINS = [
	"generated",
	"received",
	"uploaded",
	"device_screenshot",
	"avatar",
	"outbound_file",
] as const;
export const mediaOriginKindSchema = z.enum(MEDIA_ORIGINS);
export type MediaOriginKind = z.infer<typeof mediaOriginKindSchema>;

export const mediaOriginRecordSchema = z.object({
	conversationId: z.string().nullable(),
	createdAt: z.string().min(1),
	id: z.string().min(1),
	mediaId: z.string().min(1),
	messageId: z.string().nullable(),
	model: z.string().nullable(),
	origin: mediaOriginKindSchema,
	parameters: z.record(z.string(), z.unknown()).nullable(),
	prompt: z.string().nullable(),
	provider: z.string().nullable(),
	runId: z.string().nullable(),
});
export type MediaOriginRecord = z.infer<typeof mediaOriginRecordSchema>;

export const mediaItemSummarySchema = z.object({
	createdAt: z.string().min(1),
	durationMs: z.number().int().nonnegative().nullable(),
	expiresAt: z.string().nullable(),
	favorite: z.boolean(),
	height: z.number().int().nonnegative().nullable(),
	id: z.string().min(1),
	kind: mediaKindSchema,
	latestOrigin: mediaOriginRecordSchema.nullable(),
	mimeType: z.string().min(1),
	originCount: z.number().int().nonnegative(),
	origins: z.array(mediaOriginKindSchema),
	sha256: z.string().min(1),
	sizeBytes: z.number().int().nonnegative(),
	source: mediaSourceSchema,
	width: z.number().int().nonnegative().nullable(),
});
export type MediaItemSummary = z.infer<typeof mediaItemSummarySchema>;

export const mediaUsageItemSchema = z.object({
	conversationId: z.string().nullable(),
	kind: z.enum(["message", "sticker", "avatar", "plugin", "domain"]),
	label: z.string().nullable(),
	recordId: z.string().nullable(),
	table: z.string().min(1),
});
export type MediaUsageItem = z.infer<typeof mediaUsageItemSchema>;

export const mediaDetailSchema = mediaItemSummarySchema.extend({
	originRecords: z.array(mediaOriginRecordSchema),
	referenced: z.boolean(),
	usages: z.array(mediaUsageItemSchema),
});
export type MediaDetail = z.infer<typeof mediaDetailSchema>;

export const mediaListInputSchema = z
	.object({
		conversationId: z.string().trim().min(1).max(200).optional(),
		cursor: z.string().min(1).max(512).optional(),
		favorite: z.boolean().optional(),
		kind: mediaKindSchema.optional(),
		limit: z.number().int().min(1).max(100).optional(),
		model: z.string().trim().min(1).max(200).optional(),
		origin: mediaOriginKindSchema.optional(),
		query: z.string().trim().min(1).max(200).optional(),
	})
	.optional();
export type MediaListInput = z.infer<typeof mediaListInputSchema>;

export const mediaListOutputSchema = z.object({
	items: z.array(mediaItemSummarySchema),
	nextCursor: z.string().nullable(),
});
export type MediaListOutput = z.infer<typeof mediaListOutputSchema>;

export const mediaModelFacetSchema = z.object({
	count: z.number().int().nonnegative(),
	model: z.string().min(1),
});
export type MediaModelFacet = z.infer<typeof mediaModelFacetSchema>;

export const mediaFacetsOutputSchema = z.object({
	byKind: z.object({
		audio: z.number().int().nonnegative(),
		file: z.number().int().nonnegative(),
		image: z.number().int().nonnegative(),
		sticker: z.number().int().nonnegative(),
		video: z.number().int().nonnegative(),
	}),
	byOrigin: z.object({
		avatar: z.number().int().nonnegative(),
		device_screenshot: z.number().int().nonnegative(),
		generated: z.number().int().nonnegative(),
		outbound_file: z.number().int().nonnegative(),
		received: z.number().int().nonnegative(),
		uploaded: z.number().int().nonnegative(),
	}),
	favoriteCount: z.number().int().nonnegative(),
	models: z.array(mediaModelFacetSchema),
	totalBytes: z.number().int().nonnegative(),
	totalCount: z.number().int().nonnegative(),
});
export type MediaFacetsOutput = z.infer<typeof mediaFacetsOutputSchema>;

export const mediaIdInputSchema = z.object({
	mediaId: z.string().trim().min(1).max(200),
});
export type MediaIdInput = z.infer<typeof mediaIdInputSchema>;

export const mediaSetFavoriteInputSchema = z.object({
	favorite: z.boolean(),
	mediaId: z.string().trim().min(1).max(200),
});
export type MediaSetFavoriteInput = z.infer<typeof mediaSetFavoriteInputSchema>;

export const mediaSetFavoriteOutputSchema = z.object({
	favorite: z.boolean(),
	mediaId: z.string().min(1),
});
export type MediaSetFavoriteOutput = z.infer<typeof mediaSetFavoriteOutputSchema>;

export const mediaDeleteInputSchema = z.object({
	allowMessageReferences: z.boolean().optional(),
	mediaIds: z.array(z.string().trim().min(1).max(200)).min(1).max(100),
});
export type MediaDeleteInput = z.infer<typeof mediaDeleteInputSchema>;

export const mediaDeleteReferenceKindSchema = z.enum(["messages", "other"]);
export type MediaDeleteReferenceKind = z.infer<typeof mediaDeleteReferenceKindSchema>;

export const mediaDeleteItemResultSchema = z.object({
	freedBytes: z.number().int().nonnegative(),
	mediaId: z.string().min(1),
	reason: z.string().nullable(),
	referenceKind: mediaDeleteReferenceKindSchema.nullable(),
	status: z.enum(["deleted", "referenced", "not_found", "failed"]),
});
export type MediaDeleteItemResult = z.infer<typeof mediaDeleteItemResultSchema>;

export const mediaDeleteOutputSchema = z.object({
	deleted: z.number().int().nonnegative(),
	failed: z.number().int().nonnegative(),
	freedBytes: z.number().int().nonnegative(),
	notFound: z.number().int().nonnegative(),
	referenced: z.number().int().nonnegative(),
	results: z.array(mediaDeleteItemResultSchema),
});
export type MediaDeleteOutput = z.infer<typeof mediaDeleteOutputSchema>;

export const mediaUploadInputSchema = z.object({
	conversationId: z.string().trim().min(1).max(200).optional(),
	file: z.instanceof(File),
});
export type MediaUploadInput = z.infer<typeof mediaUploadInputSchema>;

export const mediaUploadOutputSchema = z.object({
	kind: mediaKindSchema,
	mediaId: z.string().min(1),
	mimeType: z.string().min(1),
	sizeBytes: z.number().int().nonnegative(),
});
export type MediaUploadOutput = z.infer<typeof mediaUploadOutputSchema>;
