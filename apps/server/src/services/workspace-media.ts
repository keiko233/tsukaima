import type { AnyTextAdapter, ContentPart } from "@tanstack/ai";
import type { UserInput } from "@tanstack/ai-harness";
import { messagePartModelText, messagePartText, type MessagePart } from "@tsukaima/contracts";
import type { PluginImageReference } from "@tsukaima/sdk";
import type { MediaService } from "./media-service.ts";

export class UnknownMediaError extends Error {
	readonly mediaId: string;

	constructor(mediaId: string) {
		super(`Unknown mediaId: ${mediaId}`);
		this.name = "UnknownMediaError";
		this.mediaId = mediaId;
	}
}

export type MediaLookupPort = Pick<MediaService, "findById">;
export type MediaReadPort = Pick<MediaService, "findById" | "readBytes">;

export function collectPartMediaIds(parts: readonly MessagePart[] | undefined): string[] {
	if (parts === undefined || parts.length === 0) return [];
	const ids = new Set<string>();
	for (const part of parts) {
		if ("mediaId" in part && typeof part.mediaId === "string" && part.mediaId.trim().length > 0) {
			ids.add(part.mediaId.trim());
		}
		if (part.type === "video" && part.frames !== undefined) {
			for (const frame of part.frames) {
				if (typeof frame.mediaId === "string" && frame.mediaId.trim().length > 0) {
					ids.add(frame.mediaId.trim());
				}
			}
		}
	}
	return [...ids];
}

export async function validateMessagePartsMedia(
	media: MediaLookupPort,
	parts: readonly MessagePart[] | undefined,
): Promise<void> {
	for (const mediaId of collectPartMediaIds(parts)) {
		const found = await media.findById(mediaId);
		if (found === undefined) {
			throw new UnknownMediaError(mediaId);
		}
	}
}

function hasNonTextParts(parts: readonly MessagePart[] | undefined): boolean {
	if (parts === undefined || parts.length === 0) return false;
	return parts.some((part) => part.type !== "text");
}

function composePlainPrompt(text: string, context: string | undefined): string {
	const attached = (context ?? "").trim();
	return attached.length === 0 ? text : `${attached}\n\n${text}`;
}

function includesUserText(parts: readonly MessagePart[], text: string): boolean {
	const needle = text.trim();
	if (needle.length === 0) return true;
	return parts.some((part) => part.type === "text" && part.text.includes(needle));
}

/**
 * Converts a workspace message (text, optional context, and durable `MessagePart[]`) into a
 * `UserInput` for `TanStackWorkspaceRunner`. Images are attached inline only when the adapter
 * declares image modality and bytes are readable; every other kind is preserved as a text
 * reference so nothing is ever silently dropped.
 */
export async function buildWorkspaceUserInput(input: {
	readonly adapter?: Pick<AnyTextAdapter, "inputModalities"> | undefined;
	readonly context?: string | undefined;
	readonly media?: MediaReadPort | undefined;
	readonly parts?: readonly MessagePart[] | undefined;
	readonly text: string;
}): Promise<UserInput> {
	const parts = input.parts;
	if (parts === undefined || parts.length === 0 || !hasNonTextParts(parts)) {
		return composePlainPrompt(input.text, input.context);
	}

	const acceptsImages = input.adapter?.inputModalities?.includes("image") === true;
	const contentParts: ContentPart[] = [];
	const attached = (input.context ?? "").trim();
	if (attached.length > 0) {
		contentParts.push({ content: attached, type: "text" });
	}

	let textBuffer: string[] = [];
	if (!includesUserText(parts, input.text)) {
		textBuffer.push(input.text);
	}
	let sawInlineImage = false;
	const flushText = () => {
		const joined = textBuffer.join(" ").trim();
		if (joined.length > 0) {
			contentParts.push({ content: joined, type: "text" });
		}
		textBuffer = [];
	};

	for (const part of parts) {
		if (part.type === "text") {
			if (part.text.length > 0) textBuffer.push(part.text);
			continue;
		}
		if (
			(part.type === "image" || part.type === "sticker") &&
			acceptsImages &&
			input.media !== undefined &&
			part.mediaId !== undefined
		) {
			const stored = await input.media.findById(part.mediaId).catch(() => undefined);
			if (stored !== undefined) {
				const bytes = await input.media.readBytes(stored.sha256).catch(() => undefined);
				if (bytes !== undefined) {
					textBuffer.push(`[${part.type} mediaId=${part.mediaId} mime=${stored.mimeType}]`);
					flushText();
					contentParts.push({
						source: {
							mimeType: stored.mimeType,
							type: "data",
							value: Buffer.from(bytes).toString("base64"),
						},
						type: "image",
					});
					sawInlineImage = true;
					continue;
				}
			}
			textBuffer.push(
				part.type === "sticker" && part.channelRef?.startsWith("face:") === true
					? messagePartText(part)
					: `[${part.type} unavailable mediaId=${part.mediaId}]`,
			);
			continue;
		}
		textBuffer.push(messagePartModelText(part));
	}
	flushText();

	if (!sawInlineImage) {
		return contentParts
			.filter((entry): entry is { content: string; type: "text" } => entry.type === "text")
			.map((entry) => entry.content)
			.join("\n\n");
	}
	return contentParts;
}

/**
 * Resolves attachments for turn-based workspace providers (ACP CLIs). Image/sticker bytes are
 * passed as `referenceImages`; all other kinds remain explicit text references in the prompt.
 */
export async function loadWorkspaceProviderAttachments(input: {
	readonly context?: string | undefined;
	readonly media?: MediaReadPort | undefined;
	readonly parts?: readonly MessagePart[] | undefined;
	readonly text: string;
}): Promise<{
	readonly prompt: string;
	readonly referenceImages: readonly PluginImageReference[];
}> {
	const parts = input.parts;
	if (parts === undefined || parts.length === 0 || !hasNonTextParts(parts)) {
		return {
			prompt: composePlainPrompt(input.text, input.context),
			referenceImages: [],
		};
	}

	const referenceImages: PluginImageReference[] = [];
	const segments: string[] = [];
	if (!includesUserText(parts, input.text)) {
		segments.push(input.text);
	}
	for (const part of parts) {
		if (part.type === "text") {
			if (part.text.length > 0) segments.push(part.text);
			continue;
		}
		if (
			(part.type === "image" || part.type === "sticker") &&
			input.media !== undefined &&
			part.mediaId !== undefined
		) {
			const stored = await input.media.findById(part.mediaId).catch(() => undefined);
			if (stored !== undefined) {
				const bytes = await input.media.readBytes(stored.sha256).catch(() => undefined);
				if (bytes !== undefined) {
					referenceImages.push({ bytes, mimeType: stored.mimeType });
					segments.push(`[${part.type} mediaId=${part.mediaId} mime=${stored.mimeType}]`);
					continue;
				}
			}
			segments.push(`[${part.type} unavailable mediaId=${part.mediaId}]`);
			continue;
		}
		segments.push(messagePartModelText(part));
	}
	return {
		prompt: composePlainPrompt(segments.join(" ").trim(), input.context),
		referenceImages,
	};
}
