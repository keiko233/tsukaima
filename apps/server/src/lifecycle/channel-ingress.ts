import type {
	ChannelNotice,
	ChannelRequest,
	MessageEnvelope,
	MessagePart,
} from "@tsukaima/contracts";
import type { ActivityWindowEvent, LiveRunSnapshot } from "@tsukaima/core";
import { media, type TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import { eq } from "drizzle-orm";
import type { Logger } from "../logging.ts";
import { buildAnimatedFrameSheet, isAnimatedImage } from "../services/animated-frame-sheet.ts";
import type { ChannelRegistry } from "../services/channel-registry.ts";
import type { ConversationRouter } from "../services/conversation-router.ts";
import type { ConversationRunService } from "../services/conversation-runs.ts";
import type { HookBus } from "../services/hook-bus.ts";
import { InboundMediaResolver } from "../services/inbound-media.ts";
import type { MediaService } from "../services/media-service.ts";
import type { MemoryService } from "../services/memory-service.ts";
import type { RequestService } from "../services/request-service.ts";
import type { ScheduleService } from "../services/schedule-service.ts";
import { INBOUND_FAILURE_LOG_INTERVAL_MS } from "./types.ts";

function inboundDuration(
	part: MessagePart,
	storedDurationMs: number | null,
): { readonly durationMs?: number } {
	if (part.type !== "audio" && part.type !== "video") return {};
	const durationMs = part.durationMs ?? storedDurationMs;
	return durationMs === null || durationMs === undefined ? {} : { durationMs };
}

function conversationKeyOf(value: unknown): string {
	if (typeof value !== "object" || value === null) return "unknown";
	const record = value as Record<string, unknown>;
	const kind = typeof record.kind === "string" ? record.kind : "unknown";
	const peer =
		typeof record.groupId === "string"
			? `group:${record.groupId}`
			: typeof record.peerId === "string"
				? `peer:${record.peerId}`
				: "unknown";
	return `${kind}:${peer}`;
}

export interface LifecycleChannelIngressDeps {
	readonly audit: (entry: AuditEntry) => Promise<void>;
	readonly channels: () => ChannelRegistry;
	readonly conversationRouter: () => ConversationRouter;
	readonly conversationRuns: () => ConversationRunService;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly hooks: () => HookBus;
	readonly media: () => MediaService;
	readonly memory: () => MemoryService;
	readonly requestService: () => RequestService;
	readonly runtimeLog: Logger;
	readonly schedules: () => ScheduleService;
	readonly sessionIdForDurableConversation: (durableConversationId: string) => string | undefined;
}

export class LifecycleChannelIngress {
	lastProcessingError: Error | undefined;
	processedMessageCount = 0;
	private readonly inboundFailureLoggedAt = new Map<string, number>();
	private readonly deps: LifecycleChannelIngressDeps;
	private inboundMediaResolver: InboundMediaResolver | undefined;

	constructor(deps: LifecycleChannelIngressDeps) {
		this.deps = deps;
	}

	private inboundMedia(): InboundMediaResolver {
		if (this.inboundMediaResolver === undefined) {
			this.inboundMediaResolver = new InboundMediaResolver({
				logger: this.deps.runtimeLog,
				media: this.deps.media(),
			});
		}
		return this.inboundMediaResolver;
	}

	reportInboundFailure(
		stage: "envelope" | "notice" | "request",
		channelId: string,
		payload: unknown,
		error: unknown,
	): void {
		const cause = error instanceof Error ? error : new Error(String(error));
		this.lastProcessingError = cause;
		const record =
			typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
		const conversationKey = conversationKeyOf(record.conversationKey);
		const key = `${stage}:${channelId}:${conversationKey}`;
		const now = Date.now();
		const lastLoggedAt = this.inboundFailureLoggedAt.get(key);
		const shouldLog =
			lastLoggedAt === undefined || now - lastLoggedAt >= INBOUND_FAILURE_LOG_INTERVAL_MS;
		if (shouldLog) this.inboundFailureLoggedAt.set(key, now);
		const eventId = typeof record.id === "string" ? record.id : undefined;
		this.deps.runtimeLog.warn("inbound channel event could not be processed", {
			channelId,
			conversationKey,
			error: cause.message,
			...(eventId === undefined ? {} : { eventId }),
			...(shouldLog ? {} : { suppressed: true }),
			stage,
		});
	}

	async handleChannelEnvelope(_channelId: string, envelope: MessageEnvelope): Promise<void> {
		try {
			const result = await this.deps.conversationRouter().ingest(envelope);
			if (!result.duplicated && !result.ignored) {
				this.processedMessageCount += 1;
				void this.deps
					.schedules()
					.cancelRepliedSchedules(result.sessionId)
					.catch((error: unknown) => {
						this.deps.runtimeLog.warn("cancel-if-replied schedule check failed", {
							error: error instanceof Error ? error.message : String(error),
							sessionId: result.sessionId,
						});
					});
			}
		} catch (error) {
			this.lastProcessingError = error instanceof Error ? error : new Error(String(error));
			throw error;
		}
	}

	async handleChannelNotice(channelId: string, notice: ChannelNotice): Promise<void> {
		try {
			const router = this.deps.conversationRouter();
			const result = await router.ingestNotice(notice);
			if (notice.noticeType === "poke" && notice.isSelfTarget === true && !result.duplicated) {
				const wake = await router.wakeFromNotice(notice, result);
				this.deps.runtimeLog.info("poke at bot received", {
					channelId,
					conversationKey: notice.conversationKey,
					senderId: notice.actorId,
					wakeReason: wake.reason,
					woken: wake.woken,
				});
				await this.deps.audit({
					action: "channel.poke-at-bot",
					actorId: notice.actorId ?? "unknown",
					actorKind: "user",
					payload: {
						noticeId: notice.id,
						sessionId: result.sessionId,
						wakeReason: wake.reason,
						woken: wake.woken,
					},
					result: "ok",
					...(notice.actorId === undefined ? {} : { targetId: notice.actorId }),
					targetKind: "channel-user",
				});
			}
		} catch (error) {
			this.lastProcessingError = error instanceof Error ? error : new Error(String(error));
			throw error;
		}
	}

	async handleChannelRequest(_channelId: string, request: ChannelRequest): Promise<void> {
		try {
			await this.deps.requestService().persist(request);
		} catch (error) {
			this.lastProcessingError = error instanceof Error ? error : new Error(String(error));
			throw error;
		}
	}

	async ingestInboundMedia(
		part: MessagePart,
		channelId: string,
		context?: {
			readonly conversationId?: string | undefined;
			readonly messageId?: string | undefined;
		},
	): Promise<MessagePart> {
		if (
			part.type !== "audio" &&
			part.type !== "file" &&
			part.type !== "image" &&
			part.type !== "sticker" &&
			part.type !== "video"
		) {
			return part;
		}
		if (part.channelRef?.startsWith("face:") === true) return part;
		const mediaService = this.deps.media();
		if (part.sha256 !== undefined && /^[0-9a-f]{64}$/iu.test(part.sha256)) {
			const existing = await mediaService.findBySha(part.sha256);
			if (existing !== undefined) {
				await mediaService.recordOrigin(existing.id, {
					conversationId: context?.conversationId,
					messageId: context?.messageId,
					origin: "received",
				});
				this.deps.runtimeLog.trace("inbound media reused from store", {
					mediaId: existing.id,
					sha256: existing.sha256,
					type: part.type,
				});
				const { mediaUnavailableReason: _previousReason, ...base } = part;
				return {
					...base,
					mediaId: existing.id,
					mimeType: part.mimeType ?? existing.mimeType,
					sha256: existing.sha256,
					sizeBytes: part.sizeBytes ?? existing.sizeBytes,
					...inboundDuration(part, existing.durationMs),
				};
			}
		}
		const channel = this.deps.channels().get(channelId);
		const resolved = await this.inboundMedia().resolve(part, channel, context);
		if (resolved.kind === "unavailable") {
			this.deps.runtimeLog.debug("inbound media is unavailable", {
				channelId,
				reason: resolved.reason,
				type: part.type,
			});
			return { ...part, mediaUnavailableReason: resolved.reason };
		}
		const { stored } = resolved;
		this.deps.runtimeLog.debug("inbound media stored", {
			channelId,
			mediaId: stored.id,
			mimeType: stored.mimeType,
			sizeBytes: stored.sizeBytes,
			type: part.type,
			via: resolved.via,
		});
		const { mediaUnavailableReason: _previousReason, ...base } = part;
		return {
			...base,
			mediaId: stored.id,
			mimeType: stored.mimeType,
			sha256: stored.sha256,
			sizeBytes: stored.sizeBytes,
			...inboundDuration(part, stored.durationMs),
		};
	}

	async resolveHostImage(
		part: MessagePart,
	): Promise<{ readonly data: string; readonly mimeType: string } | undefined> {
		if (part.type !== "image" && part.type !== "sticker") return undefined;
		if (part.channelRef?.startsWith("face:") === true) return undefined;
		const sha256 = part.sha256 ?? this.mediaShaFor(part.mediaId);
		if (sha256 === undefined) return undefined;
		try {
			let bytes = await this.deps.media().readBytes(sha256);
			let mimeType = part.mimeType ?? "image/png";
			if (isAnimatedImage(mimeType, bytes)) {
				const sheet = await buildAnimatedFrameSheet(bytes, mimeType, {
					logger: this.deps.runtimeLog,
				});
				if (sheet !== undefined) {
					bytes = sheet.bytes;
					mimeType = sheet.mimeType;
				}
			}
			return {
				data: Buffer.from(bytes).toString("base64"),
				mimeType,
			};
		} catch {
			return undefined;
		}
	}

	private mediaShaFor(mediaId: string | undefined): string | undefined {
		if (mediaId === undefined) return undefined;
		const database = this.deps.domainDatabase();
		if (database === undefined) return undefined;
		const [row] = database
			.select({ sha256: media.sha256 })
			.from(media)
			.where(eq(media.id, mediaId))
			.limit(1)
			.all();
		return row?.sha256;
	}

	forwardLiveRun(state: LiveRunSnapshot): void {
		this.deps.hooks().emitDetached("agent.activity", state);
		const sessionId = this.deps.sessionIdForDurableConversation(state.conversationId);
		if (sessionId === undefined) return;
		void this.deps
			.conversationRuns()
			.observeRunSnapshot(sessionId, state)
			.catch((error: unknown) => {
				this.deps.runtimeLog.warn("failed to persist live run rounds", {
					conversationId: state.conversationId,
					error: error instanceof Error ? error.message : String(error),
				});
			});
	}

	forwardActivityEvent(event: ActivityWindowEvent): void {
		this.deps
			.hooks()
			.emitDetached(event.type === "opened" ? "activity.opened" : "activity.closed", {
				activityId: event.activityId,
				conversationId: event.conversationId,
				envelopeCount: event.envelopeCount,
			});
		if (event.type === "closed") {
			void this.deps
				.memory()
				.noteConversationActivity({ durableConversationId: event.conversationId });
		}
	}
}
