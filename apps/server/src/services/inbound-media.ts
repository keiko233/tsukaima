import type { MediaUnavailableReason, MessagePart } from "@tsukaima/contracts";
import type { Logger } from "../logging.ts";
import {
	DEFAULT_MEDIA_FETCH_POLICY,
	MediaFetchError,
	type MediaFetchFailureCode,
} from "./media-fetch-guard.ts";
import { type MediaService, sniffVideoMime, type StoredMedia } from "./media-service.ts";

/** Bounded channel read: a channel hook must answer quickly and never stream unbounded bytes. */
export const INBOUND_CHANNEL_MEDIA_TIMEOUT_MS = 10_000;
export const INBOUND_CHANNEL_MEDIA_MAX_BYTES = DEFAULT_MEDIA_FETCH_POLICY.maxBytes;

export interface InboundMediaChannel {
	fetchMedia?(part: MessagePart): Promise<Uint8Array | undefined>;
}

const VIDEO_FILE_NAME = /\.(?:avi|flv|m4v|mkv|mov|mp4|webm)$/iu;

/** QQ sends a video dropped as a file without any MIME type. */
const fileMimeType = (
	part: Extract<MessagePart, { type: "file" }>,
	bytes: Uint8Array,
): string | undefined =>
	part.mimeType ?? (VIDEO_FILE_NAME.test(part.fileName) ? sniffVideoMime(bytes) : undefined);

/**
 * Inbound parts whose bytes the host stores. Video and audio are included so a delegation tool
 * can resolve them by canonical `mediaId` later, instead of the transcript carrying only a
 * placeholder the model cannot act on.
 */
type InboundMediaPart = Extract<
	MessagePart,
	{ type: "audio" | "file" | "image" | "sticker" | "video" }
>;

export type InboundMediaResolution =
	| {
			readonly kind: "stored";
			readonly stored: StoredMedia;
			readonly via: "channel" | "url";
	  }
	| {
			readonly kind: "unavailable";
			readonly reason: MediaUnavailableReason;
	  };

type ChannelMediaResult =
	| { readonly kind: "bytes"; readonly bytes: Uint8Array }
	| { readonly kind: "failed"; readonly reason: MediaUnavailableReason };

const GUARD_REASONS: readonly MediaFetchFailureCode[] = [
	"blocked_address",
	"blocked_content_type",
	"blocked_host",
	"blocked_scheme",
	"dns_failure",
	"http_error",
	"invalid_redirect",
	"invalid_url",
	"network_error",
	"redirect_limit",
	"response_too_large",
	"timeout",
];

const isExplicitlyExpired = (error: unknown): boolean =>
	/expired|过期/iu.test(error instanceof Error ? error.message : String(error));

/** Map a fetch failure to the bounded reason stored on the part. */
export function mediaUnavailableReasonFor(error: unknown): MediaUnavailableReason {
	if (error instanceof MediaFetchError) {
		return GUARD_REASONS.includes(error.code) ? error.code : "unknown";
	}
	return isExplicitlyExpired(error) ? "expired" : "unknown";
}

const hostnameOf = (value: string | undefined): string | undefined => {
	if (value === undefined) return undefined;
	try {
		return new URL(value).hostname.toLowerCase();
	} catch {
		return undefined;
	}
};

const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number): Promise<T> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("inbound media fetch timed out")), timeoutMs);
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
};

/**
 * Resolves inbound image/sticker bytes without unconditionally giving the host's network access
 * to an attacker-controlled URL. A channel-side hook wins; the guarded HTTP fetch is only the
 * fallback. A failure is returned as a bounded reason so the transcript never pretends a part
 * is renderable and a later backfill can retry the source reference.
 */
export class InboundMediaResolver {
	readonly #addressWarnings = new Set<string>();
	readonly #channelTimeoutMs: number;
	readonly #logger: Logger;
	readonly #maxBytes: number;
	readonly #media: MediaService;

	constructor(options: {
		readonly channelTimeoutMs?: number;
		readonly logger: Logger;
		readonly maxBytes?: number;
		readonly media: MediaService;
	}) {
		this.#channelTimeoutMs = options.channelTimeoutMs ?? INBOUND_CHANNEL_MEDIA_TIMEOUT_MS;
		this.#logger = options.logger;
		this.#maxBytes = options.maxBytes ?? INBOUND_CHANNEL_MEDIA_MAX_BYTES;
		this.#media = options.media;
	}

	async resolve(
		part: InboundMediaPart,
		channel: InboundMediaChannel | undefined,
		context?: {
			readonly conversationId?: string | undefined;
			readonly messageId?: string | undefined;
		},
	): Promise<InboundMediaResolution> {
		const channelResult = await this.#fromChannel(part, channel);
		if (channelResult.kind === "bytes") {
			try {
				const mimeType = part.type === "file" ? fileMimeType(part, channelResult.bytes) : undefined;
				const stored =
					part.type === "file"
						? await this.#media.store({
								bytes: channelResult.bytes,
								...(mimeType === undefined ? {} : { mimeType }),
								kind: "file",
								origin: {
									conversationId: context?.conversationId,
									messageId: context?.messageId,
									origin: "received",
								},
								...(part.sourceUrl === undefined ? {} : { sourceUrl: part.sourceUrl }),
								source: "channel",
							})
						: await this.#media.storeFetchedBytes(
								channelResult.bytes,
								this.#storeInput(part, true, context),
							);
				return { kind: "stored", stored, via: "channel" };
			} catch (error) {
				this.#logger.warn("inbound channel media could not be stored", {
					error: error instanceof Error ? error.message : String(error),
					type: part.type,
				});
				return { kind: "unavailable", reason: "unknown" };
			}
		}
		if (part.sourceUrl !== undefined) {
			try {
				const stored = await this.#media.storeFromUrl(
					part.sourceUrl,
					this.#storeInput(part, false, context),
				);
				return { kind: "stored", stored, via: "url" };
			} catch (error) {
				const reason = mediaUnavailableReasonFor(error);
				if (reason === "blocked_address") this.#warnBlockedAddress(part.sourceUrl);
				this.#logger.debug("inbound media url fetch failed", {
					host: hostnameOf(part.sourceUrl),
					reason,
					type: part.type,
				});
				return { kind: "unavailable", reason };
			}
		}
		return { kind: "unavailable", reason: channelResult.reason };
	}

	#storeInput(
		part: InboundMediaPart,
		withSourceUrl: boolean,
		context?: {
			readonly conversationId?: string | undefined;
			readonly messageId?: string | undefined;
		},
	): {
		readonly durationMs?: number;
		readonly kind: "audio" | "file" | "image" | "sticker" | "video";
		readonly mimeType?: string;
		readonly origin: {
			readonly conversationId?: string | undefined;
			readonly messageId?: string | undefined;
			readonly origin: "received";
			readonly parameters?: Readonly<Record<string, unknown>> | undefined;
		};
		readonly source: "channel";
		readonly sourceUrl?: string;
	} {
		const durationMs = part.type === "audio" || part.type === "video" ? part.durationMs : undefined;
		return {
			...(durationMs === undefined ? {} : { durationMs }),
			kind: part.type,
			...(part.mimeType === undefined ? {} : { mimeType: part.mimeType }),
			origin: {
				conversationId: context?.conversationId,
				messageId: context?.messageId,
				origin: "received",
				...(durationMs === undefined ? {} : { parameters: { durationMs } }),
			},
			source: "channel",
			...(withSourceUrl && part.sourceUrl !== undefined ? { sourceUrl: part.sourceUrl } : {}),
		};
	}

	async #fromChannel(
		part: InboundMediaPart,
		channel: InboundMediaChannel | undefined,
	): Promise<ChannelMediaResult> {
		const fetchMedia = channel?.fetchMedia;
		if (fetchMedia === undefined) return { kind: "failed", reason: "channel_unavailable" };
		if (part.channelRef === undefined && part.sourceUrl === undefined) {
			return { kind: "failed", reason: "not_found" };
		}
		let bytes: Uint8Array | undefined;
		try {
			bytes = await withTimeout(
				Promise.resolve(fetchMedia.call(channel, part)),
				this.#channelTimeoutMs,
			);
		} catch (error) {
			this.#logger.debug("inbound channel media fetch failed", {
				error: error instanceof Error ? error.message : String(error),
				type: part.type,
			});
			return { kind: "failed", reason: "channel_fetch_failed" };
		}
		if (bytes === undefined || bytes.byteLength === 0) {
			return { kind: "failed", reason: "not_found" };
		}
		if (bytes.byteLength > this.#maxBytes) {
			return { kind: "failed", reason: "response_too_large" };
		}
		return { kind: "bytes", bytes };
	}

	#warnBlockedAddress(sourceUrl: string): void {
		const host = hostnameOf(sourceUrl);
		if (host === undefined || this.#addressWarnings.has(host)) return;
		this.#addressWarnings.add(host);
		this.#logger.warn("inbound media host resolves to a non-public address", {
			host,
			remedy:
				"Add the exact CDN hostname to TSUKAIMA_MEDIA_FETCH_ALLOWED_HOSTS when that host is trusted",
		});
	}
}
