import type { OneBotSegment } from "./types.ts";

const MEDIA_HASH_PATTERN = /^[0-9a-f]{64}$/iu;

export const asString = (value: unknown): string | undefined => {
	if (typeof value === "string" && value.length > 0) return value;
	if (typeof value === "number" && Number.isFinite(value)) return String(value);
	return undefined;
};

/**
 * NapCat builds private-file links from an unchecked packet reply, so a failed lookup arrives as
 * `http://undefined:undefined...`. Such a link must not count as a retrieval source.
 */
export const isHttpUrl = (value: string): boolean => {
	if (!/^https?:\/\//iu.test(value)) return false;
	const hostname = URL.parse(value)?.hostname;
	return hostname !== undefined && hostname !== "undefined" && hostname !== "null";
};

const safeLocalPath = (value: string): boolean => {
	if (value.includes("\0") || value.includes("..")) return false;
	if (!value.startsWith("/")) return false;
	return !/^[a-z][a-z0-9+.-]*:/iu.test(value);
};

const safeChannelFileRef = (value: string): boolean => {
	if (value.length === 0 || value.includes("\0") || value.includes("..")) return false;
	if (value.includes("/") || value.includes("\\")) return false;
	return !/^[a-z][a-z0-9+.-]*:/iu.test(value);
};

type MediaReferences = {
	readonly channelRef?: string;
	readonly sha256?: string;
	readonly sourceUrl?: string;
};

export const mediaReferences = (segment: OneBotSegment): MediaReferences => {
	const data = segment.data ?? {};
	const rawHash = asString(data.sha256) ?? asString(data.hash);
	const hash = rawHash !== undefined && MEDIA_HASH_PATTERN.test(rawHash) ? rawHash : undefined;
	const url = asString(data.url);
	const file = asString(data.file);
	const fileId = asString(data.file_id) ?? asString(data.fileId);
	const path = asString(data.path);
	let sourceUrl: string | undefined;
	let channelRef: string | undefined;

	if (url !== undefined && isHttpUrl(url)) sourceUrl = url;
	if (file !== undefined) {
		if (isHttpUrl(file)) sourceUrl ??= file;
		else if (file.startsWith("base64://") || file.startsWith("data:")) {
			channelRef ??= file;
		} else {
			channelRef ??=
				fileId ??
				(safeLocalPath(file) || (segment.type === "record" && safeChannelFileRef(file))
					? file
					: undefined);
		}
	}
	// A path is only readable inside NapCat's own container; its actions resolve the file id.
	channelRef ??= fileId;
	if (path !== undefined && safeLocalPath(path)) channelRef ??= path;
	if (hash !== undefined)
		return {
			...(channelRef ? { channelRef } : {}),
			sha256: hash,
			...(sourceUrl ? { sourceUrl } : {}),
		};
	if (channelRef !== undefined || sourceUrl !== undefined) {
		return {
			...(channelRef === undefined ? {} : { channelRef }),
			...(sourceUrl === undefined ? {} : { sourceUrl }),
		};
	}
	// Never drop a valid message just because a segment lacked usable media metadata.
	return { channelRef: `onebot:${segment.type}:unknown` };
};
