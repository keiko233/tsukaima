import { stat } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { media, type TsukaimaDatabase } from "@tsukaima/db";
import type { Logger } from "../logging.ts";
import type { AuthService } from "../services/auth.ts";
import { eventAuthResponse } from "../services/event-stream.ts";
import { safeMediaMime } from "./response-helpers.ts";

export type ByteRangeResult =
	| { readonly kind: "none" }
	| { readonly kind: "invalid" }
	| { readonly kind: "range"; readonly start: number; readonly end: number };

const BYTE_RANGE_PATTERN = /^(\d*)-(\d*)$/u;

/**
 * Parse a single HTTP byte `Range` header per RFC 9110. Unknown units and multi-range requests
 * are ignored (`none`) so the caller falls back to a full 200 response; syntactically valid byte
 * ranges that cannot be satisfied against `totalBytes` return `invalid` (416).
 */
export function parseSingleByteRange(
	header: string | null,
	totalBytes: number,
): ByteRangeResult {
	if (header === null) return { kind: "none" };
	const trimmed = header.trim();
	if (trimmed.length === 0) return { kind: "none" };
	if (!/^bytes=/iu.test(trimmed)) return { kind: "none" };
	const spec = trimmed.slice(6).trim();
	if (spec.length === 0 || spec.includes(",")) return { kind: "none" };
	const match = BYTE_RANGE_PATTERN.exec(spec);
	if (match === null) return { kind: "none" };
	const startRaw = match[1] ?? "";
	const endRaw = match[2] ?? "";
	if (startRaw.length === 0 && endRaw.length === 0) return { kind: "none" };
	if (totalBytes <= 0) return { kind: "invalid" };

	if (startRaw.length === 0) {
		const suffix = Number.parseInt(endRaw, 10);
		if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "invalid" };
		const start = Math.max(0, totalBytes - suffix);
		return { end: totalBytes - 1, kind: "range", start };
	}

	const start = Number.parseInt(startRaw, 10);
	if (!Number.isSafeInteger(start) || start < 0 || start >= totalBytes) {
		return { kind: "invalid" };
	}

	if (endRaw.length === 0) {
		return { end: totalBytes - 1, kind: "range", start };
	}

	const end = Number.parseInt(endRaw, 10);
	if (!Number.isSafeInteger(end) || end < start) return { kind: "invalid" };
	return { end: Math.min(end, totalBytes - 1), kind: "range", start };
}

export async function handleMediaRequest(options: {
	readonly auth: AuthService;
	readonly blobPath: (sha256: string) => string;
	readonly database: TsukaimaDatabase | undefined;
	readonly logger: Logger;
	readonly mediaId: string;
	readonly request: Request;
	readonly requireAuth: boolean;
}): Promise<Response> {
	if (options.requireAuth) {
		const denied = await eventAuthResponse(options.auth, options.request);
		if (denied !== undefined) return denied;
	}
	if (options.database === undefined) {
		return new Response("Database is not ready", { status: 503 });
	}
	const [row] = options.database
		.select({ mimeType: media.mimeType, sha256: media.sha256 })
		.from(media)
		.where(eq(media.id, options.mediaId))
		.limit(1)
		.all();
	if (row === undefined) {
		options.logger.debug("media metadata not found", { mediaId: options.mediaId });
		return new Response("Media not found", { status: 404 });
	}

	let filePath: string;
	let totalBytes: number;
	try {
		filePath = options.blobPath(row.sha256);
		const info = await stat(filePath);
		if (!info.isFile()) {
			return new Response("Media bytes not found", { status: 404 });
		}
		totalBytes = info.size;
	} catch {
		// The row survived but its bytes are gone; the transcript falls back to the placeholder
		// instead of showing a broken image.
		options.logger.warn("media blob missing from disk", {
			mediaId: options.mediaId,
			sha256: row.sha256,
		});
		return new Response("Media bytes not found", { status: 404 });
	}

	// `nosniff` stops a crafted upload from being interpreted as HTML/JS in the admin origin,
	// and the sandbox CSP keeps a directly opened blob inert.
	const baseHeaders: Record<string, string> = {
		"accept-ranges": "bytes",
		"cache-control": "private, max-age=31536000, immutable",
		"content-security-policy": "default-src 'none'; sandbox",
		"content-type": safeMediaMime(row.mimeType),
		"x-content-type-options": "nosniff",
	};

	const parsed = parseSingleByteRange(options.request.headers.get("range"), totalBytes);
	if (parsed.kind === "invalid") {
		return new Response(null, {
			headers: {
				...baseHeaders,
				"content-range": `bytes */${totalBytes}`,
			},
			status: 416,
		});
	}

	const file = Bun.file(filePath);
	if (parsed.kind === "range") {
		const length = parsed.end - parsed.start + 1;
		options.logger.trace("media range served", {
			bytes: length,
			end: parsed.end,
			mediaId: options.mediaId,
			mimeType: row.mimeType,
			start: parsed.start,
			totalBytes,
		});
		return new Response(file.slice(parsed.start, parsed.end + 1), {
			headers: {
				...baseHeaders,
				"content-length": String(length),
				"content-range": `bytes ${parsed.start}-${parsed.end}/${totalBytes}`,
			},
			status: 206,
		});
	}

	options.logger.trace("media served", {
		bytes: totalBytes,
		mediaId: options.mediaId,
		mimeType: row.mimeType,
	});
	return new Response(file, {
		headers: {
			...baseHeaders,
			"content-length": String(totalBytes),
		},
	});
}
