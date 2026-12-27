import type { FileHandle } from "node:fs/promises";
import { basename, extname } from "node:path";
import { conversationMediaMetadata } from "@tsukaima/sdk";
import { buildAnimatedFrameSheet, isAnimatedImage } from "./animated-frame-sheet.ts";
import { convertHeifToJpeg } from "./heif-image.ts";
import { sniffVideoMime, type MediaKind, type MediaService } from "./media-service.ts";
import { readPdfPages, type PdfPages } from "./pdf-pages.ts";
import { sniffMagicMime } from "./plugin-media.ts";

/** Largest image returned inline; base64 expands it by about 4/3. Matches `viewImage`. */
export const LOCAL_IMAGE_INLINE_MAX_BYTES = 5 * 1024 * 1024;
/** Largest local media file copied into the media store by one read. */
export const LOCAL_MEDIA_MAX_BYTES = 25 * 1024 * 1024;
/**
 * How long the stored copy of a local file is kept after its last read. The file itself stays on
 * disk, so the bot can read it again for a new copy.
 */
export const LOCAL_MEDIA_COPY_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

/** Text of a PDF returned by one read. */
const PDF_TEXT_BYTES = 64 * 1024;
const HEAD_BYTES = 8_192;
const UNKNOWN_BINARY = "application/octet-stream";
/** ISO-BMFF brands of still images, which share the `ftyp` box with MP4 video. */
const HEIF_BRANDS: ReadonlySet<string> = new Set(["avif", "avis", "heic", "heix", "mif1", "msf1"]);

/** Tells the model what `action=read` does with a media file. */
export const LOCAL_MEDIA_READ_HINT =
	"PNG, JPEG, GIF, WebP, HEIC, and AVIF files are returned as images you can see directly. PDF files return the text of consecutive pages, or an image of a page without text; continue with page=nextPage. Audio and video files return a mediaId for other media tools; never send a local file to the chat just to look at it.";

export interface LocalMediaRead {
	readonly image?: { readonly data: string; readonly mimeType: string };
	readonly summary: {
		readonly bytes: number;
		/** Original type of an image that was converted to `mimeType`. */
		readonly convertedFrom?: string;
		readonly kind: MediaKind | "binary";
		readonly mediaId?: string;
		readonly mimeType: string;
		readonly note: string;
		readonly path: string;
		readonly pdf?: Omit<PdfPages, "image">;
	};
}

/** Reads up to `length` bytes from `start`, or fewer at the end of the file. */
export async function readFully(handle: FileHandle, length: number, start = 0): Promise<Buffer> {
	const buffer = Buffer.alloc(length);
	let offset = 0;
	while (offset < length) {
		const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
		if (bytesRead <= 0) break;
		offset += bytesRead;
	}
	return buffer.subarray(0, offset);
}

function isPlainText(head: Uint8Array): boolean {
	if (head.includes(0)) return false;
	try {
		// `stream` tolerates a multi-byte character cut off at the end of the head.
		new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true });
		return true;
	} catch {
		return false;
	}
}

/** MIME type of a file that must not be decoded as text, or `undefined` for a text file. */
function detectNonTextMime(head: Buffer, path: string): string | undefined {
	if (head.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
	// "ID3" or "GIF89a" can also open an ordinary text file, so magic bytes alone do not decide.
	if (isPlainText(head)) return undefined;
	if (head.subarray(4, 8).toString("latin1") === "ftyp") {
		const brand = head.subarray(8, 12).toString("latin1");
		if (HEIF_BRANDS.has(brand)) return brand.startsWith("avi") ? "image/avif" : "image/heic";
	}
	const sniffed = sniffMagicMime(head, extname(path).toLowerCase()) ?? sniffVideoMime(head);
	if (sniffed !== undefined) return sniffed;
	// Without a NUL byte this is more likely text in a legacy encoding than a binary format.
	return head.includes(0) ? UNKNOWN_BINARY : undefined;
}

function isHeif(mimeType: string): mimeType is "image/avif" | "image/heic" {
	return mimeType === "image/avif" || mimeType === "image/heic";
}

function storableKind(mimeType: string): MediaKind | undefined {
	if (mimeType.startsWith("image/")) return "image";
	if (mimeType.startsWith("audio/")) return "audio";
	if (mimeType.startsWith("video/")) return "video";
	return mimeType === "application/pdf" ? "file" : undefined;
}

function noteFor(kind: MediaKind, inline: boolean, stored: boolean): string {
	if (inline) {
		return stored
			? "The image is attached to this result. If you cannot see it, pass the mediaId to understand_media."
			: "The image is attached to this result.";
	}
	if (!stored) return "This file cannot be shown here because no media store is available.";
	return kind === "image"
		? "The image is too large to attach. Pass the mediaId to understand_media to inspect it."
		: `Pass the mediaId to understand_media to inspect this ${kind}.`;
}

async function readPdf(
	bytes: Uint8Array,
	page: number,
): Promise<Pick<LocalMediaRead, "image"> & Pick<LocalMediaRead["summary"], "note" | "pdf">> {
	try {
		const { image, ...pdf } = await readPdfPages(bytes, { maxTextBytes: PDF_TEXT_BYTES, page });
		return {
			...(image === undefined
				? {}
				: { image: { data: Buffer.from(image).toString("base64"), mimeType: "image/jpeg" } }),
			note: [
				image === undefined
					? `Text of pages ${pdf.firstPage} to ${pdf.lastPage} of ${pdf.pageCount}.`
					: `Page ${pdf.firstPage} of ${pdf.pageCount} has no text, so it is attached as an image.`,
				...(pdf.truncated ? ["The page is too long and its end is missing."] : []),
				...(pdf.nextPage === undefined ? [] : [`Continue with page=${pdf.nextPage}.`]),
			].join(" "),
			pdf,
		};
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return {
			note: `The PDF could not be read (${reason}). Its mediaId can be passed to code_run inputFiles.`,
		};
	}
}

/**
 * Opens a local file as media when its content is not text, and returns `undefined` for a text
 * file so the caller reads it as before. The bytes are stored under `conversationId`, which lets
 * the media tools of that conversation use the returned `mediaId` without any chat message.
 *
 * The caller authorizes the read and confines the path; `handle` is the file it opened.
 */
export async function readLocalMediaFile(input: {
	/** Durable id of the conversation that reads the file. */
	readonly conversationId: string;
	readonly handle: FileHandle;
	readonly media: MediaService | undefined;
	/** First page to read of a PDF, counted from 1. */
	readonly page?: number;
	readonly path: string;
	readonly sizeBytes: number;
}): Promise<LocalMediaRead | undefined> {
	const { conversationId, handle, media, path, sizeBytes } = input;
	const head = await readFully(handle, Math.min(sizeBytes, HEAD_BYTES));
	const detected = detectNonTextMime(head, path);
	if (detected === undefined) return undefined;
	const describeOnly = (note: string): LocalMediaRead => ({
		summary: { bytes: sizeBytes, kind: "binary", mimeType: detected, note, path },
	});
	const kind = storableKind(detected);
	if (kind === undefined) {
		return describeOnly("This is a binary file, so no text content is returned.");
	}
	if (sizeBytes > LOCAL_MEDIA_MAX_BYTES) {
		throw new Error(`Media file exceeds the ${LOCAL_MEDIA_MAX_BYTES} byte limit`);
	}
	let bytes: Uint8Array = await readFully(handle, sizeBytes);
	let mimeType = detected;
	if (isHeif(detected)) {
		try {
			bytes = await convertHeifToJpeg(bytes, detected);
			mimeType = "image/jpeg";
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			return describeOnly(
				`This image could not be converted (${reason}). Convert it to PNG or JPEG and read the result.`,
			);
		}
	}
	const stored =
		media === undefined
			? undefined
			: await media.store({
					bytes,
					expiresAt: new Date(Date.now() + LOCAL_MEDIA_COPY_TTL_MS).toISOString(),
					kind,
					metadata: { ...conversationMediaMetadata(conversationId), fileName: basename(path) },
					mimeType,
					origin: {
						conversationId,
						origin: "uploaded",
						parameters: { fileName: basename(path) },
					},
					source: "generated",
				});
	const pdf = kind === "file" ? await readPdf(bytes, input.page ?? 1) : undefined;
	let image = pdf?.image;
	if (kind === "image") {
		const sheet = isAnimatedImage(mimeType, bytes)
			? await buildAnimatedFrameSheet(bytes, mimeType)
			: undefined;
		const shown = sheet ?? { bytes, mimeType };
		if (shown.bytes.byteLength <= LOCAL_IMAGE_INLINE_MAX_BYTES) {
			image = { data: Buffer.from(shown.bytes).toString("base64"), mimeType: shown.mimeType };
		}
	}
	return {
		...(image === undefined ? {} : { image }),
		summary: {
			bytes: sizeBytes,
			...(mimeType === detected ? {} : { convertedFrom: detected }),
			kind,
			...(stored === undefined ? {} : { mediaId: stored.id }),
			mimeType,
			note: pdf?.note ?? noteFor(kind, image !== undefined, stored !== undefined),
			path,
			...(pdf?.pdf === undefined ? {} : { pdf: pdf.pdf }),
		},
	};
}
