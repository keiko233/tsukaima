"use client";

import {
	File as FileIcon,
	FileAudio,
	FileText,
	Image as ImageIcon,
	ImageOff,
	MessageSquareOff,
	Smile,
	StickyNote,
	Video,
} from "lucide-react";
import { useState } from "react";
import type {
	InboundReplyDecision,
	MessageDeliveryMode,
	MessageReplyPreview,
	MessageSummary,
} from "@tsukaima/contracts";
import {
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	StatusIcon,
	Tag,
	TextLink,
} from "@tsukaima/ui";
import { statusFromDelivery } from "@/lib/status";
import { runtimeUrl } from "@/lib/runtime-url";
import { m } from "@/paraglide/messages";

export type DeliveryStatus = MessageSummary["deliveryStatus"];
type MediaPart = Extract<MessageSummary["parts"][number], { type: "image" | "sticker" }>;

export interface MediaContent {
	readonly fileName?: string;
	readonly height?: number;
	readonly mediaId?: string;
	readonly mediaKind: string;
	readonly mediaUnavailableReason?: string;
	readonly nativeType?: string;
	readonly previewText?: string;
	readonly summary?: string;
	readonly transcript?: string;
	readonly width?: number;
}

export function DeliveryModeTag({ mode }: { readonly mode: MessageDeliveryMode }) {
	const label =
		mode === "steer"
			? m.message_delivery_steer()
			: mode === "follow-up"
				? m.message_delivery_follow_up()
				: m.message_delivery_interrupt();
	return <Tag>{label}</Tag>;
}

export function DeliveryProblem({ status }: { readonly status: DeliveryStatus | undefined }) {
	if (!status) return null;
	const spec = statusFromDelivery(status);
	if (!spec) return null;
	const label =
		status === "pending"
			? m.chats_delivery_pending()
			: status === "failed"
				? m.chats_delivery_failed()
				: m.chats_delivery_uncertain();
	return (
		<span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
			<StatusIcon state={spec.state} size={14} aria-hidden />
			<span>{label}</span>
		</span>
	);
}

function PartIcon({ type }: { readonly type: string }) {
	switch (type) {
		case "image":
			return <ImageIcon aria-hidden="true" className="size-3.5" />;
		case "sticker":
			return <Smile aria-hidden="true" className="size-3.5" />;
		case "audio":
			return <FileAudio aria-hidden="true" className="size-3.5" />;
		case "video":
			return <Video aria-hidden="true" className="size-3.5" />;
		case "file":
			return <FileText aria-hidden="true" className="size-3.5" />;
		case "channel-native":
			return <FileIcon aria-hidden="true" className="size-3.5" />;
		default:
			return <StickyNote aria-hidden="true" className="size-3.5" />;
	}
}

export function mediaLabel(media: MediaContent): string {
	switch (media.mediaKind) {
		case "image":
			return media.previewText ? `${m.message_image()} · ${media.previewText}` : m.message_image();
		case "sticker":
			return media.previewText
				? `${m.message_sticker()} · ${media.previewText}`
				: m.message_sticker();
		case "audio":
			return media.transcript?.trim()
				? media.transcript.trim()
				: (media.previewText ?? m.message_unsupported());
		case "video":
			return media.previewText ?? m.message_unsupported();
		case "file":
			return media.fileName ?? media.previewText ?? m.message_unsupported();
		case "channel-native":
			return media.summary?.trim() ? media.summary : `[${media.nativeType ?? "native"}]`;
		default:
			return media.previewText ?? "";
	}
}

export function isInlineMedia(media: MediaContent): media is MediaContent & { mediaId: string } {
	return (
		(media.mediaKind === "image" || media.mediaKind === "sticker") && media.mediaId !== undefined
	);
}

export function isUnavailableMedia(media: MediaContent): boolean {
	return (
		(media.mediaKind === "image" || media.mediaKind === "sticker") &&
		media.mediaId === undefined &&
		media.mediaUnavailableReason !== undefined
	);
}

export function MediaUnavailable({ media }: { readonly media: MediaContent }) {
	return (
		<span
			title={m.message_media_unavailable_hint()}
			className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg border border-dashed border-border bg-sunk px-2.5 py-1.5 text-xs text-muted-foreground"
		>
			<ImageOff aria-hidden="true" className="size-3.5 shrink-0" />
			<span className="min-w-0 wrap-anywhere">
				{media.mediaKind === "sticker"
					? m.message_sticker_unavailable()
					: m.message_image_unavailable()}
			</span>
		</span>
	);
}

export function InlineMedia({ media }: { readonly media: MediaContent & { mediaId: string } }) {
	const [failed, setFailed] = useState(false);
	if (failed) return <MediaUnavailable media={media} />;
	const url = runtimeUrl(`/media/${encodeURIComponent(media.mediaId)}`);
	return (
		<a
			href={url}
			target="_blank"
			rel="noopener noreferrer"
			className="inline-block max-w-60 overflow-hidden rounded-lg border border-border focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
		>
			<img
				src={url}
				alt={mediaLabel(media)}
				loading="lazy"
				onError={() => setFailed(true)}
				className="block max-h-60 max-w-60 rounded-lg object-contain"
			/>
		</a>
	);
}

export function MediaChip({ media }: { readonly media: MediaContent }) {
	const [audioFailed, setAudioFailed] = useState(false);
	if (media.mediaKind === "audio" && media.mediaId !== undefined && !audioFailed) {
		return (
			<div className="flex max-w-full flex-col gap-1 rounded-lg border border-border bg-sunk px-2.5 py-1.5">
				<audio
					controls
					preload="metadata"
					src={runtimeUrl(`/media/${encodeURIComponent(media.mediaId)}`)}
					onError={() => setAudioFailed(true)}
					className="h-8 max-w-72"
				/>
				{media.transcript?.trim() ? (
					<span className="min-w-0 wrap-anywhere text-xs text-muted-foreground">
						{media.transcript.trim()}
					</span>
				) : null}
			</div>
		);
	}
	return (
		<span className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg bg-sunk px-2 py-1 text-xs text-muted-foreground">
			<PartIcon type={media.mediaKind} />
			<span className="min-w-0 wrap-anywhere">{mediaLabel(media)}</span>
		</span>
	);
}

export function ReplyPreview({
	reply,
	fallbackId,
	onJumpToMessage,
}: {
	readonly reply: MessageReplyPreview | undefined;
	readonly fallbackId: string | null;
	readonly onJumpToMessage?: ((messageId: string) => void) | undefined;
}) {
	if (reply === undefined && fallbackId === null) return null;
	const replySender =
		reply?.fromSelf === true
			? m.message_sender_tsukaima()
			: reply?.senderDisplayName?.trim()
				? reply.senderDisplayName
				: m.message_sender_unknown();
	const replyParts = reply?.parts ?? [];
	const inlineMedia = replyParts.find(
		(part): part is MediaPart =>
			(part.type === "image" || part.type === "sticker") && part.mediaId !== undefined,
	);
	const textPreview = reply?.contentText.trim() ?? "";
	const nonTextLabel = replyParts
		.filter((part) => part.type !== "text")
		.map((part) => {
			if (part.type === "file") return part.fileName;
			if (part.type === "mention") {
				return part.all === true ? "@all" : `@${part.label?.trim() || part.userId?.trim() || ""}`;
			}
			if (part.type === "channel-native") return part.summary ?? `[${part.nativeType}]`;
			return part.type;
		})
		.join(" · ");
	const bodyPreview =
		textPreview.length > 0
			? textPreview
			: nonTextLabel.length > 0
				? nonTextLabel
				: m.message_reply_unavailable();
	const jumpTargetId = reply?.messageId ?? fallbackId;
	const content = (
		<div className="flex min-w-0 items-center gap-2 border-s-2 border-line2 ps-2.5 py-0.5 text-start">
			{inlineMedia?.mediaId !== undefined ? (
				<img
					src={runtimeUrl(`/media/${encodeURIComponent(inlineMedia.mediaId)}`)}
					alt={m.message_image()}
					loading="lazy"
					className="size-8 shrink-0 rounded-sm border border-border object-cover"
				/>
			) : null}
			<span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
				{reply ? <span className="font-medium text-ink-soft">{replySender}: </span> : null}
				<span>{bodyPreview}</span>
			</span>
		</div>
	);
	if (!onJumpToMessage || jumpTargetId === null) return content;
	return (
		<TextLink
			onClick={() => onJumpToMessage(jumpTargetId)}
			className="block w-full min-w-0 max-w-full text-start no-underline hover:bg-hover hover:no-underline"
		>
			{content}
		</TextLink>
	);
}

export function ReplyDecisionRow({
	decision,
	lurkReason,
	stayedOut,
}: {
	readonly decision?: InboundReplyDecision | undefined;
	readonly lurkReason?: string | undefined;
	readonly stayedOut: boolean;
}) {
	if (!stayedOut && !decision) return null;
	const summaryText = stayedOut
		? lurkReason && lurkReason.trim().length > 0
			? m.chats_reply_lurk_reason({ reason: lurkReason.trim() })
			: decision?.gate?.reason
				? m.chats_reply_lurk_reason({ reason: decision.gate.reason })
				: m.chats_reply_lurk_plain()
		: null;

	if (!decision) {
		return (
			<p className="inline-flex max-w-full min-w-0 items-start gap-1.5 text-xs text-muted-foreground">
				<MessageSquareOff aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
				<span className="min-w-0 wrap-anywhere">{summaryText}</span>
			</p>
		);
	}

	return (
		<Disclosure className="max-w-full min-w-0">
			<div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
				{summaryText ? (
					<span className="inline-flex max-w-full min-w-0 items-start gap-1.5">
						<MessageSquareOff aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
						<span className="min-w-0 wrap-anywhere">{summaryText}</span>
					</span>
				) : null}
				<DisclosureTrigger className="inline-flex h-auto cursor-pointer items-center gap-1 rounded-sm p-0 text-xs font-medium text-accent-ink hover:underline">
					{m.chats_reply_decision_view()}
				</DisclosureTrigger>
			</div>
			<DisclosurePanel className="mt-1 min-w-0 space-y-1 border-s-2 border-border ps-3 text-xs wrap-anywhere text-muted-foreground">
				<div>{m.reply_decision_trigger({ reason: decision.reason })}</div>
				{decision.gate ? (
					<div>
						{decision.gate.source === "fallback"
							? m.reply_decision_gate_fallback()
							: decision.gate.decision === "SKIP"
								? m.reply_decision_gate_skip()
								: m.reply_decision_gate_reply()}
						{decision.gate.modelId ? <span> · {decision.gate.modelId}</span> : null}
						{decision.gate.confidence !== undefined ? (
							<span>
								{" "}
								·{" "}
								{m.reply_decision_confidence({
									percent: Math.round(decision.gate.confidence * 100),
								})}
							</span>
						) : null}
						{decision.gate.reason ? <div>{decision.gate.reason}</div> : null}
					</div>
				) : null}
				{decision.cooldownMs > 0 ? (
					<div>{m.reply_decision_cooldown({ seconds: Math.ceil(decision.cooldownMs / 1000) })}</div>
				) : null}
			</DisclosurePanel>
		</Disclosure>
	);
}
