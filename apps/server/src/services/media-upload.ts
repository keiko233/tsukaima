import type { MediaUploadOutput } from "@tsukaima/contracts";
import { safeMediaMime } from "../http/response-helpers.ts";
import {
	sniffAudioMime,
	sniffImageMime,
	sniffVideoMime,
	type MediaService,
} from "./media-service.ts";

export type MediaUploadErrorCode = "BAD_REQUEST" | "PAYLOAD_TOO_LARGE" | "UNSUPPORTED_MEDIA_TYPE";

export class MediaUploadError extends Error {
	readonly code: MediaUploadErrorCode;
	readonly status: number;

	constructor(code: MediaUploadErrorCode, message: string) {
		super(message);
		this.name = "MediaUploadError";
		this.code = code;
		this.status =
			code === "PAYLOAD_TOO_LARGE" ? 413 : code === "UNSUPPORTED_MEDIA_TYPE" ? 415 : 400;
	}
}

const AUDIO_MP4_BRANDS = new Set(["M4A ", "M4B ", "M4P "]);

export function sniffSafeUploadedMedia(
	bytes: Uint8Array,
	declaredMimeHint?: string,
): { readonly kind: "audio" | "image" | "video"; readonly mimeType: string } {
	const declaredBase = declaredMimeHint?.split(";")[0]?.trim().toLowerCase() ?? "";

	const imageMime = sniffImageMime(bytes);
	if (imageMime !== undefined) {
		const safeMime = safeMediaMime(imageMime);
		if (safeMime !== "application/octet-stream") {
			return { kind: "image", mimeType: safeMime };
		}
	}

	// ISO BMFF (`ftyp`) containers cover both video/mp4 and audio/mp4 (m4a/m4b).
	if (
		bytes.byteLength >= 12 &&
		bytes[4] === 0x66 &&
		bytes[5] === 0x74 &&
		bytes[6] === 0x79 &&
		bytes[7] === 0x70
	) {
		const brand = Buffer.from(bytes.subarray(8, 12)).toString("latin1");
		if (AUDIO_MP4_BRANDS.has(brand) || declaredBase.startsWith("audio/")) {
			return { kind: "audio", mimeType: "audio/mp4" };
		}
		const videoMime = sniffVideoMime(bytes);
		if (videoMime !== undefined) {
			const safeMime = safeMediaMime(videoMime);
			if (safeMime !== "application/octet-stream") {
				return { kind: "video", mimeType: safeMime };
			}
		}
	}

	const videoMime = sniffVideoMime(bytes);
	if (videoMime !== undefined) {
		if (videoMime === "video/webm" && declaredBase === "audio/webm") {
			return { kind: "audio", mimeType: "audio/webm" };
		}
		const safeMime = safeMediaMime(videoMime);
		if (safeMime !== "application/octet-stream") {
			return { kind: "video", mimeType: safeMime };
		}
	}

	const audioMime = sniffAudioMime(bytes);
	if (audioMime !== undefined) {
		const safeMime = safeMediaMime(audioMime);
		if (safeMime !== "application/octet-stream") {
			return { kind: "audio", mimeType: safeMime };
		}
	}

	throw new MediaUploadError(
		"UNSUPPORTED_MEDIA_TYPE",
		"Unsupported or unsafe media content; only verified image, audio, and video files may be uploaded",
	);
}

/**
 * Stream the uploaded file while enforcing `maxBytes` so a forged or absent `File.size` cannot
 * allocate unbounded memory.
 */
export async function readBoundedUploadBytes(file: File, maxBytes: number): Promise<Uint8Array> {
	if (file.size <= 0) {
		throw new MediaUploadError("BAD_REQUEST", "Uploaded file is empty");
	}
	if (file.size > maxBytes) {
		throw new MediaUploadError(
			"PAYLOAD_TOO_LARGE",
			`Uploaded file exceeds the maximum allowed size of ${maxBytes} bytes`,
		);
	}
	const reader = file.stream().getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value === undefined || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				throw new MediaUploadError(
					"PAYLOAD_TOO_LARGE",
					`Uploaded file exceeds the maximum allowed size of ${maxBytes} bytes`,
				);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	if (total === 0) {
		throw new MediaUploadError("BAD_REQUEST", "Uploaded file is empty");
	}
	return Buffer.concat(chunks, total);
}

function sanitizeFileName(name: string): string | undefined {
	const base = name.replace(/[/\\]/gu, "_").trim();
	if (base.length === 0) return undefined;
	return base.length > 200 ? base.slice(0, 200) : base;
}

export async function storeUploadedMedia(input: {
	readonly conversationId?: string | undefined;
	readonly file: File;
	readonly maxBytes: number;
	readonly media: Pick<MediaService, "store">;
}): Promise<MediaUploadOutput> {
	const bytes = await readBoundedUploadBytes(input.file, input.maxBytes);
	const sniffed = sniffSafeUploadedMedia(bytes, input.file.type);
	const fileName = sanitizeFileName(input.file.name);
	const stored = await input.media.store({
		bytes,
		kind: sniffed.kind,
		mimeType: sniffed.mimeType,
		origin: {
			...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
			origin: "uploaded",
			...(fileName === undefined ? {} : { parameters: { fileName } }),
		},
		source: "webui",
	});
	return {
		kind: stored.kind,
		mediaId: stored.id,
		mimeType: stored.mimeType,
		sizeBytes: stored.sizeBytes,
	};
}
