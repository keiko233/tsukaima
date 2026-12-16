import type { MessagePart } from "@tsukaima/contracts";
import type { AuditEntry, PluginLogger, PluginMediaApi } from "@tsukaima/sdk";
import { normalizeText, sanitizeModelText, type StickerItem } from "./domain.ts";
import { elapsedMs, traceLog } from "./logging.ts";
import { STICKER_MEME_INLINE_MARKER_PATTERN } from "./manifest.ts";
import type { StickerRepository } from "./repository.ts";
import { rankStickerItem, type StickerSelectionService } from "./selection.ts";

export type StickerTextPiece =
	| { readonly text: string; readonly type: "text" }
	| { readonly query: string; readonly type: "inline" };

export interface StickerReplyTransformPayload {
	readonly conversationId?: string;
	readonly parts?: readonly MessagePart[];
	readonly personaId?: string;
	readonly sessionId?: string;
	readonly text?: string;
}

export interface StickerReplyTransformResult {
	readonly parts: readonly MessagePart[];
	readonly text: string;
}

export interface StickerOutputOptions {
	readonly audit?: { record(entry: AuditEntry): Promise<void> };
	readonly logger?: PluginLogger | undefined;
	/** Maximum number of `[表情:描述]` / `[sticker:描述]` inline markers resolved per turn (default 1). */
	readonly maxInlineStickersPerTurn?: number;
	readonly media: PluginMediaApi;
	readonly repository: StickerRepository;
	readonly selection?: StickerSelectionService;
}

const normalizeDirectiveText = (text: string, logger?: PluginLogger): StickerTextPiece[] => {
	const pattern = new RegExp(STICKER_MEME_INLINE_MARKER_PATTERN.source, "giu");
	const pieces: StickerTextPiece[] = [];
	let cursor = 0;
	for (const match of text.matchAll(pattern)) {
		const index = match.index ?? 0;
		if (index > cursor) pieces.push({ text: text.slice(cursor, index), type: "text" });
		const inlineQuery = match[1]?.trim();
		if (inlineQuery !== undefined && inlineQuery.length > 0) {
			pieces.push({ query: inlineQuery, type: "inline" });
		}
		cursor = index + match[0].length;
	}
	if (cursor < text.length) pieces.push({ text: text.slice(cursor), type: "text" });
	if (pieces.length === 0) {
		traceLog(logger, "sticker directive parse fallback", {
			reason: "no_directive",
			textLength: text.length,
		});
		return [{ text, type: "text" }];
	}
	traceLog(logger, "sticker directive text parsed", {
		inlineCount: pieces.filter((piece) => piece.type === "inline").length,
		pieceCount: pieces.length,
		textLength: text.length,
	});
	return pieces;
};

export function splitStickerDirectives(text: string, logger?: PluginLogger): StickerTextPiece[] {
	return normalizeDirectiveText(text, logger);
}

/** Remove stray sticker directives or inline markers so markup never reaches chat text. */
export function stripStickerMarkers(text: string): string {
	const stripped = text.replace(new RegExp(STICKER_MEME_INLINE_MARKER_PATTERN.source, "giu"), "");
	if (stripped === text) return text;
	return stripped.replace(/[ \t]{2,}/gu, " ").trim();
}

export const toStickerMessagePart = (item: StickerItem): MessagePart => {
	const mediaPart = {
		...(item.height === null ? {} : { height: item.height }),
		mediaId: item.mediaId,
		mimeType: item.mimeType,
		modelReadable: false,
		previewText: sanitizeModelText(item.name),
		sha256: item.hash,
		...(item.width === null ? {} : { width: item.width }),
	} as const;
	return item.mimeType.toLowerCase().startsWith("video/")
		? { ...mediaPart, type: "video" }
		: { ...mediaPart, type: "sticker" };
};

/** Replace validated directives with real sticker parts while preserving part order. */
export function createStickerReplyTransform(options: StickerOutputOptions) {
	const logger = options.logger;
	const audit = async (entry: AuditEntry): Promise<void> => {
		try {
			await options.audit?.record(entry);
		} catch (error) {
			options.logger?.warn("sticker transform audit failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	};
	const resolveInlineFallback = async (
		query: string,
		personaId?: string,
	): Promise<StickerItem | undefined> => {
		if (options.selection !== undefined) {
			return await options.selection.resolveInline(
				query,
				personaId === undefined ? undefined : { personaId },
			);
		}
		const packs = new Map(
			(await options.repository.listPacks()).map((pack) => [pack.id, pack] as const),
		);
		const items = await options.repository.listItems();
		let bestItem: StickerItem | undefined;
		let bestScore = Number.NEGATIVE_INFINITY;
		for (const item of items) {
			const pack = packs.get(item.packId);
			if (
				pack === undefined ||
				!pack.enabled ||
				!item.enabled ||
				item.revokedAt !== null ||
				item.reviewStatus !== "approved" ||
				item.mediaId.length === 0
			) {
				continue;
			}
			if ((await options.media.findById(item.mediaId)) === undefined) continue;
			if (item.id === query) {
				bestItem = item;
				break;
			}
			const score =
				rankStickerItem(item, pack, {
					...(personaId === undefined ? {} : { personaId }),
					query,
				}) ??
				rankStickerItem(item, pack, {
					emotion: query,
					...(personaId === undefined ? {} : { personaId }),
				});
			if (score !== undefined && score > bestScore) {
				bestScore = score;
				bestItem = item;
			}
		}
		if (bestItem !== undefined) {
			await options.repository.recordUse(bestItem.id);
		}
		return bestItem;
	};
	const maxInline = Math.max(0, Math.floor(options.maxInlineStickersPerTurn ?? 1));
	return async (payload: unknown): Promise<StickerReplyTransformResult | undefined> => {
		const startedAt = Date.now();
		if (typeof payload !== "object" || payload === null) {
			traceLog(logger, "sticker transform skipped", { reason: "invalid_payload" });
			return undefined;
		}
		const input = payload as StickerReplyTransformPayload;
		const conversationId = normalizeText(input.conversationId ?? input.sessionId);
		const parts = Array.isArray(input.parts) ? input.parts : [];
		if (conversationId.length === 0) {
			traceLog(logger, "sticker transform skipped", { reason: "missing_conversation" });
			return undefined;
		}
		let directiveCount = 0;
		let inlineCount = 0;
		let resolvedCount = 0;
		const output: MessagePart[] = [];
		for (const part of parts) {
			if (part.type !== "text") {
				output.push(part);
				continue;
			}
			for (const piece of splitStickerDirectives(part.text, logger)) {
				if (piece.type === "text") {
					const clean = stripStickerMarkers(piece.text);
					if (clean.length > 0) output.push({ text: clean, type: "text" });
					continue;
				}
				if (inlineCount >= maxInline) {
					traceLog(logger, "sticker inline marker capped", {
						maxInline,
						query: piece.query,
					});
					continue;
				}
				directiveCount += 1;
				const item = await resolveInlineFallback(piece.query, input.personaId);
				if (item === undefined) {
					traceLog(logger, "sticker inline marker unmatched", {
						query: piece.query,
					});
					// Inline markers degrade silently when no sticker matches so chat text stays clean.
					continue;
				}
				inlineCount += 1;
				output.push(toStickerMessagePart(item));
				await audit({
					action: "sticker.transform.sent",
					actorKind: "plugin",
					payload: {
						conversationId,
						inline: true,
						itemId: item.id,
						packId: item.packId,
						query: piece.query,
					},
					result: "ok",
					targetId: item.id,
					targetKind: "sticker-item",
				});
				resolvedCount += 1;
			}
		}
		const text = output
			.filter((part): part is Extract<MessagePart, { type: "text" }> => part.type === "text")
			.map((part) => part.text)
			.join("\n")
			.trim();
		logger?.debug("sticker reply transform completed", {
			directiveCount,
			durationMs: elapsedMs(startedAt),
			outputParts: output.length,
			resolvedCount,
			unresolvedCount: directiveCount - resolvedCount,
		});
		return { parts: output, text };
	};
}
