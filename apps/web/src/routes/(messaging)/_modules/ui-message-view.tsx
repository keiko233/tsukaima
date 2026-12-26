"use client";

import type {
	ActivityPart,
	MessagePart,
	TextPart,
	ToolCallPart,
	ToolResultPart,
	UIMessage,
} from "@tanstack/ai/client";
import {
	File as FileIcon,
	FileAudio,
	FileText,
	Image as ImageIcon,
	ImageOff,
	Smile,
	StickyNote,
	Video,
} from "lucide-react";
import { useState } from "react";
import {
	Message,
	MessageAvatar,
	MessageBubble,
	MessageBubbleContent,
	MessageContent,
	MessageFooter,
	MessageHeader,
} from "@tsukaima/ui/components/agents/message";
import type {
	InboundReplyDecision,
	MessageDeliveryMode,
	MessageReplyPreview,
	MessageSummary,
	RunSegmentStatus,
	RunSegmentTriggerKind,
} from "@tsukaima/contracts";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import type {
	PhaseActivityContent,
	RoundActivityContent,
	SegmentStatusActivityContent,
	SubagentActivityContent,
	TsukaimaMessageMetadata,
} from "@/lib/tanstack-ai/tsukaima-messages";
import { TSUKAIMA_ACTIVITY } from "@/lib/tanstack-ai/tsukaima-messages";
import { runtimeUrl } from "@/lib/runtime-url";
import { formatDateTime, formatTimestamp } from "../../_modules/lib/format";
import { MessageText } from "./message-text";
import { RunStatusLabel, statusTone, statusToneClass } from "./run-status";
import {
	LazyProcessDisclosure,
	ProcessDisclosure,
	type ProcessRound,
	type ProcessTool,
} from "./process-disclosure";
export type { ProcessRound, ProcessTool } from "./process-disclosure";
import { type ToolCallStatus } from "./tool-call-row";

type DeliveryStatus = MessageSummary["deliveryStatus"];
type MediaPart = Extract<MessageSummary["parts"][number], { type: "image" | "sticker" }>;

interface TsukaimaMeta {
	readonly deliveryMode: MessageDeliveryMode | null;
	readonly deliveryStatus: DeliveryStatus;
	readonly direction: MessageSummary["direction"];
	readonly kind: string;
	readonly messageId: string;
	readonly replyToMessageId: string | null;
	readonly runId: string | null;
	readonly segmentIndex: number | null;
	readonly senderDisplayName: string;
	readonly senderExternalId: string | null;
	readonly senderKind: MessageSummary["senderKind"];
	readonly triggerClassification: MessageSummary["triggerClassification"];
}

interface MediaContent {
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

export function tsukaimaMeta(message: UIMessage): TsukaimaMeta | undefined {
	const metadata = message.metadata as TsukaimaMessageMetadata | undefined;
	return metadata?.tsukaima as TsukaimaMeta | undefined;
}

function activityContent<T>(part: ActivityPart): T {
	return (part.content ?? {}) as T;
}

function isActivity(part: MessagePart, activityType: string): part is ActivityPart {
	return part.type === "activity" && part.activityType === activityType;
}

function mediaOf(part: ActivityPart): MediaContent {
	const content = activityContent<Record<string, unknown> & { mediaKind?: string }>(part);
	return { ...content, mediaKind: content.mediaKind ?? "file" };
}

/* ── delivery & sender chrome ─────────────────────────────────────────────── */

function deliveryLabel(status: DeliveryStatus): string {
	switch (status) {
		case "received":
			return m.delivery_received();
		case "pending":
			return m.delivery_pending();
		case "accepted":
			return m.delivery_accepted();
		case "sent":
			return m.delivery_sent();
		case "failed":
			return m.delivery_failed();
		case "uncertain":
			return m.delivery_uncertain();
	}
}

function deliveryClass(status: DeliveryStatus): string {
	if (status === "failed") return "text-terra";
	if (status === "uncertain") return "text-amber";
	return "text-muted-foreground";
}

function deliveryModeLabel(mode: MessageDeliveryMode): string {
	switch (mode) {
		case "steer":
			return m.message_delivery_steer();
		case "follow-up":
			return m.message_delivery_follow_up();
		case "interrupt":
			return m.message_delivery_interrupt();
	}
}

function deliveryModeClass(mode: MessageDeliveryMode): string {
	return mode === "interrupt"
		? "border-border-strong text-ink-soft"
		: "border-border text-muted-foreground";
}

function DeliveryModeBadge({ mode }: { mode: MessageDeliveryMode }) {
	return (
		<span
			title={m.delivery_mode()}
			className={cn(
				"inline-flex shrink-0 items-center rounded-md border px-1.5 text-[11px] leading-4",
				deliveryModeClass(mode),
			)}
		>
			{deliveryModeLabel(mode)}
		</span>
	);
}

function senderName(meta: TsukaimaMeta | undefined): string {
	if (meta === undefined || meta.senderKind === "assistant") return m.message_sender_tsukaima();
	if (meta.senderExternalId === "webui-admin") return m.message_sender_webui();
	if (meta.senderDisplayName.trim().length === 0) return m.message_sender_unknown();
	return meta.senderDisplayName;
}

export function sameSender(left: UIMessage, right: UIMessage): boolean {
	const a = tsukaimaMeta(left);
	const b = tsukaimaMeta(right);
	if (a === undefined || b === undefined) return false;
	return (
		a.senderKind === b.senderKind &&
		a.senderExternalId === b.senderExternalId &&
		a.senderDisplayName === b.senderDisplayName
	);
}

/* ── media ────────────────────────────────────────────────────────────────── */

function PartIcon({ type }: { type: string }) {
	switch (type) {
		case "image":
			return <ImageIcon className="size-3.5" />;
		case "sticker":
			return <Smile className="size-3.5" />;
		case "audio":
			return <FileAudio className="size-3.5" />;
		case "video":
			return <Video className="size-3.5" />;
		case "file":
			return <FileText className="size-3.5" />;
		case "channel-native":
			return <FileIcon className="size-3.5" />;
		default:
			return <StickyNote className="size-3.5" />;
	}
}

function mediaLabel(media: MediaContent): string {
	switch (media.mediaKind) {
		case "image":
			return media.previewText ? `${m.message_image()} · ${media.previewText}` : m.message_image();
		case "sticker":
			return media.previewText
				? `${m.message_sticker()} · ${media.previewText}`
				: m.message_sticker();
		case "audio":
			return media.transcript?.trim()
				? `Voice · ${media.transcript.trim()}`
				: (media.previewText ?? "Voice message");
		case "video":
			return media.previewText ?? "Video";
		case "file":
			return `File · ${media.fileName ?? ""}`;
		case "channel-native":
			return media.summary?.trim() ? media.summary : `[${media.nativeType ?? "native"}]`;
		default:
			return "";
	}
}

function isInlineMedia(media: MediaContent): media is MediaContent & { mediaId: string } {
	return (
		(media.mediaKind === "image" || media.mediaKind === "sticker") && media.mediaId !== undefined
	);
}

function isUnavailableMedia(media: MediaContent): boolean {
	return (
		(media.mediaKind === "image" || media.mediaKind === "sticker") &&
		media.mediaId === undefined &&
		media.mediaUnavailableReason !== undefined
	);
}

function MediaUnavailable({ media }: { media: MediaContent }) {
	return (
		<span
			title={m.message_media_unavailable_hint()}
			className="inline-flex items-center gap-1 rounded-lg border border-dashed border-border/70 bg-background/40 px-2 py-1 text-[11px] text-muted-foreground"
		>
			<ImageOff className="size-3.5" />
			{media.mediaKind === "sticker"
				? m.message_sticker_unavailable()
				: m.message_image_unavailable()}
		</span>
	);
}

function InlineMedia({ media }: { media: MediaContent & { mediaId: string } }) {
	const [failed, setFailed] = useState(false);
	if (failed) return <MediaUnavailable media={media} />;
	return (
		<img
			src={runtimeUrl(`/media/${encodeURIComponent(media.mediaId)}`)}
			alt={mediaLabel(media)}
			loading="lazy"
			onError={() => setFailed(true)}
			className="h-auto w-auto max-w-full rounded-lg border border-border object-contain"
			{...(media.width !== undefined && media.height !== undefined
				? { height: media.height, width: media.width }
				: {})}
		/>
	);
}

function MediaChip({ media }: { media: MediaContent }) {
	const [audioFailed, setAudioFailed] = useState(false);
	if (media.mediaKind === "audio" && media.mediaId !== undefined && !audioFailed) {
		return (
			<div className="flex max-w-full flex-col gap-1 rounded-lg border border-border/70 bg-background/60 px-2.5 py-1.5">
				<audio
					controls
					preload="metadata"
					src={runtimeUrl(`/media/${encodeURIComponent(media.mediaId)}`)}
					onError={() => setAudioFailed(true)}
					className="h-8 max-w-[18rem]"
				/>
				{media.transcript?.trim() ? (
					<span className="text-[11px] text-muted-foreground">{media.transcript.trim()}</span>
				) : null}
			</div>
		);
	}
	return (
		<span className="inline-flex items-center gap-1 rounded-lg bg-background/60 px-2 py-1 text-[11px] text-muted-foreground">
			<PartIcon type={media.mediaKind} />
			{mediaLabel(media)}
		</span>
	);
}

/* ── reply preview & decision ─────────────────────────────────────────────── */

function ReplyPreview({
	reply,
	fallbackId,
	onJumpToMessage,
}: {
	reply: MessageReplyPreview | undefined;
	fallbackId: string | null;
	onJumpToMessage?: ((messageId: string) => void) | undefined;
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
			if (part.type === "file") return `File · ${part.fileName}`;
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
	const clickable = onJumpToMessage !== undefined && jumpTargetId !== null;
	const content = (
		<div className="flex min-w-0 items-center gap-2 rounded-r-md border-l-2 border-border bg-background/45 px-2 py-1 text-left">
			{inlineMedia?.mediaId !== undefined ? (
				<img
					src={runtimeUrl(`/media/${encodeURIComponent(inlineMedia.mediaId)}`)}
					alt={m.message_image()}
					loading="lazy"
					className="size-8 shrink-0 rounded border border-border/60 object-cover"
				/>
			) : null}
			<div className="min-w-0 flex-1">
				{reply === undefined ? null : (
					<div className="truncate text-[11px] font-medium text-foreground/75">{replySender}</div>
				)}
				<div className="line-clamp-2 break-words text-[11px] text-muted-foreground">
					{bodyPreview}
				</div>
			</div>
		</div>
	);
	if (!clickable) return content;
	return (
		<button
			type="button"
			onClick={() => onJumpToMessage(jumpTargetId)}
			className="block w-full cursor-pointer rounded-r-md transition-colors hover:bg-background/70"
		>
			{content}
		</button>
	);
}

function ReplyDecisionDetails({
	decision,
	ambient,
}: {
	decision: InboundReplyDecision;
	ambient: boolean;
}) {
	return (
		<details className="max-w-full px-0.5 text-xs text-muted-foreground">
			<summary className="cursor-pointer">
				{ambient ? m.reply_decision_ambient() : m.reply_decision_show()}
			</summary>
			<ul className="mt-1 space-y-1 ps-3">
				<li>{m.reply_decision_trigger({ reason: decision.reason })}</li>
				{decision.gate ? (
					<li>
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
					</li>
				) : null}
				{decision.cooldownMs > 0 ? (
					<li>{m.reply_decision_cooldown({ seconds: Math.ceil(decision.cooldownMs / 1000) })}</li>
				) : null}
			</ul>
		</details>
	);
}

/* ── process model ────────────────────────────────────────────────────────── */

export interface ParsedAssistant {
	answerMedia: MediaContent[];
	answerText: string;
	deliveryStatus?: DeliveryStatus;
	phase?: PhaseActivityContent;
	process: ProcessRound[];
	replyDecision?: InboundReplyDecision;
	replyLurk?: string;
	replyTo?: MessageReplyPreview;
	segment?: SegmentStatusActivityContent;
	segmentRef?: SegmentStatusActivityContent;
	subagents: SubagentActivityContent[];
}

function toolOutputOf(result: ToolResultPart | undefined): string {
	if (result === undefined) return "";
	if (typeof result.content === "string") return result.content;
	return result.content.map((part) => (part.type === "text" ? part.content : "")).join("");
}

function resultStateOf(state: ToolResultPart["state"]): ToolCallStatus {
	return state === "streaming" ? "running" : state;
}

/** Split one assistant `UIMessage` into process rounds, the answer, and its sidecar metadata. */
export function parseAssistant(message: UIMessage): ParsedAssistant {
	const parsed: ParsedAssistant = {
		answerMedia: [],
		answerText: "",
		process: [],
		subagents: [],
	};
	const tools = new Map<string, ProcessTool>();
	const calls = new Map<string, ToolCallPart>();
	let current: ProcessRound | undefined;
	let answerStarted = false;
	const hasExplicitAnswerMarker = message.parts.some((part) =>
		isActivity(part, TSUKAIMA_ACTIVITY.answer),
	);
	const hasSegmentStatus = message.parts.some((part) =>
		isActivity(part, TSUKAIMA_ACTIVITY.segmentStatus),
	);
	let lastProcessPartIndex = -1;
	if (!hasExplicitAnswerMarker && !hasSegmentStatus) {
		for (let index = message.parts.length - 1; index >= 0; index -= 1) {
			const part = message.parts[index];
			if (
				part !== undefined &&
				(part.type === "thinking" ||
					part.type === "tool-call" ||
					part.type === "tool-result" ||
					isActivity(part, TSUKAIMA_ACTIVITY.round) ||
					isActivity(part, TSUKAIMA_ACTIVITY.failure))
			) {
				lastProcessPartIndex = index;
				break;
			}
		}
	}
	const loose = (): ProcessRound => {
		if (current === undefined) {
			current = { active: false, roundIndex: 0, texts: [], thinking: "", tools: [] };
			parsed.process.push(current);
		}
		return current;
	};
	const answerTexts: string[] = [];
	for (const [partIndex, part] of message.parts.entries()) {
		if (part.type === "activity") {
			switch (part.activityType) {
				case TSUKAIMA_ACTIVITY.answer:
					answerStarted = true;
					continue;
				case TSUKAIMA_ACTIVITY.phase:
					parsed.phase = activityContent<PhaseActivityContent>(part);
					continue;
				case TSUKAIMA_ACTIVITY.round: {
					const content = activityContent<RoundActivityContent>(part);
					current = {
						active: content.active === true,
						...(content.durationMs === undefined ? {} : { durationMs: content.durationMs }),
						...(content.model === undefined ? {} : { model: content.model }),
						roundIndex: content.roundIndex,
						...(content.stopReason === undefined ? {} : { stopReason: content.stopReason }),
						texts: [],
						thinking: "",
						tools: [],
					};
					parsed.process.push(current);
					continue;
				}
				case TSUKAIMA_ACTIVITY.failure: {
					const content = activityContent<{ detail?: string }>(part);
					if (content.detail !== undefined) loose().failure = content.detail;
					continue;
				}
				case TSUKAIMA_ACTIVITY.segmentRef:
					parsed.segmentRef = activityContent<SegmentStatusActivityContent>(part);
					continue;
				case TSUKAIMA_ACTIVITY.segmentStatus:
					parsed.segment = activityContent<SegmentStatusActivityContent>(part);
					continue;
				case TSUKAIMA_ACTIVITY.deliveryStatus: {
					const content = activityContent<{ status?: DeliveryStatus }>(part);
					if (content.status !== undefined) parsed.deliveryStatus = content.status;
					continue;
				}
				case TSUKAIMA_ACTIVITY.replyTo:
					parsed.replyTo = activityContent<MessageReplyPreview>(part);
					continue;
				case TSUKAIMA_ACTIVITY.replyDecision:
					parsed.replyDecision = activityContent<InboundReplyDecision>(part);
					continue;
				case TSUKAIMA_ACTIVITY.replyLurk: {
					const content = activityContent<{ reason?: string }>(part);
					parsed.replyLurk = content.reason ?? "";
					continue;
				}
				case TSUKAIMA_ACTIVITY.media:
					parsed.answerMedia.push(mediaOf(part));
					continue;
				case TSUKAIMA_ACTIVITY.subagent:
					parsed.subagents.push(activityContent<SubagentActivityContent>(part));
					continue;
				default:
					continue;
			}
		}
		if (part.type === "text") {
			const isTrailingLiveAnswer =
				!hasExplicitAnswerMarker && !hasSegmentStatus && partIndex > lastProcessPartIndex;
			if (answerStarted || isTrailingLiveAnswer) answerTexts.push(part.content);
			else if (part.content.trim().length > 0) loose().texts.push(part.content);
			continue;
		}
		if (part.type === "thinking") {
			const round = loose();
			round.thinking =
				round.thinking.length === 0 ? part.content : `${round.thinking}\n\n${part.content}`;
			continue;
		}
		if (part.type === "tool-call") {
			const round = loose();
			const tool: ProcessTool = {
				argumentsText: part.arguments,
				id: part.id,
				isError: part.state === "error",
				name: part.name,
				output: typeof part.output === "string" ? part.output : "",
				state: part.state,
			};
			round.tools.push(tool);
			tools.set(part.id, tool);
			calls.set(part.id, part);
			continue;
		}
		if (part.type === "tool-result") {
			const tool = tools.get(part.toolCallId);
			const output = toolOutputOf(part);
			if (tool === undefined) {
				loose().tools.push({
					argumentsText: "",
					id: part.toolCallId,
					isError: part.state === "error",
					name: part.name ?? "tool",
					output,
					state: resultStateOf(part.state),
				});
				continue;
			}
			tool.output = output;
			tool.isError = part.state === "error";
			if (calls.get(part.toolCallId) === undefined) tool.state = resultStateOf(part.state);
		}
	}
	parsed.answerText = answerTexts.join("");
	return parsed;
}

/* ── segment header ───────────────────────────────────────────────────────── */

function segmentStatusLabel(status: RunSegmentStatus): string {
	switch (status) {
		case "running":
			return m.run_segment_status_running();
		case "steered":
			return m.run_segment_status_steered();
		case "completed":
			return m.run_segment_status_completed();
		case "interrupted":
			return m.run_segment_status_interrupted();
		case "suppressed":
			return m.run_segment_status_suppressed();
		case "failed":
			return m.run_segment_status_failed();
	}
}

function segmentTriggerLabel(kind: RunSegmentTriggerKind): string {
	switch (kind) {
		case "initial":
			return m.run_segment_trigger_initial();
		case "steer":
			return m.run_segment_trigger_steer();
		case "follow-up":
			return m.run_segment_trigger_follow_up();
	}
}

function SegmentHeader({ segment }: { segment: SegmentStatusActivityContent }) {
	const tone = statusTone({
		failure: segment.failureDetail,
		status: segment.status,
		working: segment.status === "running",
	});
	const seconds =
		segment.durationMs === undefined
			? undefined
			: Math.round((segment.durationMs / 1_000) * 10) / 10;
	return (
		<div className="flex w-full min-w-0 flex-wrap items-center gap-2 text-[12px] leading-5 text-muted-foreground">
			<span className="font-medium text-ink-soft">{m.run_segment_title()}</span>
			<span>{segmentTriggerLabel(segment.triggerKind)}</span>
			{tone === "completed" || tone === "working" ? null : (
				<span className={statusToneClass(tone)}>{segmentStatusLabel(segment.status)}</span>
			)}
			{seconds === undefined ? null : (
				<span className="font-mono tabular-nums text-faint">{seconds}s</span>
			)}
		</div>
	);
}

/* ── row renderer ─────────────────────────────────────────────────────────── */

function phaseElapsed(phase: PhaseActivityContent | undefined, now: number): number | undefined {
	if (phase === undefined) return undefined;
	return Math.max(0, Math.floor((now - phase.startedAtMs) / 1_000));
}

export interface UiMessageRowProps {
	/** Phase content folded in from the standalone activity row, when this is the active turn. */
	phase?: PhaseActivityContent | undefined;
	/** This is the assistant message a live run is streaming into. */
	active: boolean;
	grouped: boolean;
	markdown: boolean;
	message: UIMessage;
	now: number;
	onJumpToMessage?: ((messageId: string) => void) | undefined;
	/** Switches the composer to a delivery mode so the next send steers or interrupts the run. */
	onRequestMode?: ((mode: "steer" | "interrupt") => void) | undefined;
	sessionId?: string | undefined;
}

function shouldRenderUserMarkdown(meta: TsukaimaMeta | undefined, markdown: boolean): boolean {
	if (markdown) return true;
	if (meta === undefined) return false;
	return (
		meta.direction === "system" ||
		meta.kind === "scheduler" ||
		meta.senderExternalId === "tsukaima-system" ||
		meta.senderExternalId === "tsukaima-scheduler"
	);
}

function UserRow({
	message,
	meta,
	grouped,
	markdown,
	onJumpToMessage,
}: {
	message: UIMessage;
	meta: TsukaimaMeta | undefined;
	grouped: boolean;
	markdown: boolean;
	onJumpToMessage?: ((messageId: string) => void) | undefined;
}) {
	const self = meta?.senderKind === "system";
	const replyTo = message.parts.find((part): part is ActivityPart =>
		isActivity(part, TSUKAIMA_ACTIVITY.replyTo),
	);
	const replyDecision = message.parts.find((part): part is ActivityPart =>
		isActivity(part, TSUKAIMA_ACTIVITY.replyDecision),
	);
	const deliveryMode = message.parts.find((part): part is ActivityPart =>
		isActivity(part, TSUKAIMA_ACTIVITY.deliveryMode),
	);
	const replyLurk = message.parts.find((part): part is ActivityPart =>
		isActivity(part, TSUKAIMA_ACTIVITY.replyLurk),
	);
	const texts = message.parts.filter((part): part is TextPart => part.type === "text");
	const media = message.parts
		.filter((part): part is ActivityPart => isActivity(part, TSUKAIMA_ACTIVITY.media))
		.map(mediaOf);
	const inline = media.filter(isInlineMedia);
	const unavailable = media.filter(isUnavailableMedia);
	const chips = media.filter((part) => !isInlineMedia(part) && !isUnavailableMedia(part));
	const mode =
		deliveryMode === undefined
			? null
			: (activityContent<{ mode?: MessageDeliveryMode }>(deliveryMode).mode ?? null);
	const timeIso = message.createdAt?.toISOString();
	const showBubble = texts.length > 0 || media.length > 0 || replyLurk === undefined;
	return (
		<Message from={self ? "user" : "assistant"} align={self ? "end" : "start"} className="gap-2">
			<MessageAvatar placeholder={grouped} className="size-7 text-[11px] [&_svg]:size-3">
				{senderName(meta).slice(0, 1).toUpperCase()}
			</MessageAvatar>
			<MessageContent className="gap-1">
				{grouped ? null : (
					<MessageHeader className="gap-1 px-0.5">
						<span className="text-[12px] font-medium text-ink">{senderName(meta)}</span>
						{timeIso === undefined ? null : (
							<>
								<time dateTime={timeIso} title={formatDateTime(timeIso)}>
									{formatTimestamp(timeIso)}
								</time>
							</>
						)}
					</MessageHeader>
				)}
				{mode === null ? null : <DeliveryModeBadge mode={mode} />}
				{replyLurk === undefined ? null : (
					<p className="text-xs text-muted-foreground">
						{activityContent<{ reason?: string }>(replyLurk).reason ?? m.reply_decision_lurk()}
					</p>
				)}
				{showBubble ? (
					<MessageBubble
						variant={self ? "soft" : "ghost"}
						className={cn("max-w-full", self && "items-end")}
					>
						<MessageBubbleContent
							className={cn(
								self ? "max-w-[min(32rem,80%)] rounded-lg px-2.5 py-1.5" : "max-w-[46rem]",
							)}
						>
							<div className="space-y-1.5">
								<ReplyPreview
									fallbackId={meta?.replyToMessageId ?? null}
									onJumpToMessage={onJumpToMessage}
									reply={
										replyTo === undefined
											? undefined
											: activityContent<MessageReplyPreview>(replyTo)
									}
								/>
								{texts.length === 0 ? null : (
									<MessageText
										markdown={shouldRenderUserMarkdown(meta, markdown)}
										text={texts.map((part) => part.content).join("")}
									/>
								)}
								{inline.length > 0 ? (
									<div className="flex flex-wrap gap-1.5">
										{inline.map((part, index) => (
											<InlineMedia key={`media-${index}`} media={part} />
										))}
									</div>
								) : null}
								{unavailable.length > 0 ? (
									<div className="flex flex-wrap gap-1.5">
										{unavailable.map((part, index) => (
											<MediaUnavailable key={`unavailable-${index}`} media={part} />
										))}
									</div>
								) : null}
								{chips.length > 0 ? (
									<div className="flex flex-wrap gap-1.5">
										{chips.map((part, index) => (
											<MediaChip key={`chip-${index}`} media={part} />
										))}
									</div>
								) : null}
								{texts.length === 0 && media.length === 0 && replyLurk === undefined ? (
									<div className="flex items-center gap-1.5 text-xs text-muted-foreground">
										<StickyNote className="size-3.5" />
										{m.message_unsupported()}
									</div>
								) : null}
							</div>
						</MessageBubbleContent>
					</MessageBubble>
				) : null}
				{replyDecision === undefined ? null : (
					<ReplyDecisionDetails
						ambient={meta?.triggerClassification === "ambient"}
						decision={activityContent<InboundReplyDecision>(replyDecision)}
					/>
				)}
				{self ? (
					<MessageFooter className="min-h-4 px-0.5 text-[10px]">
						<span className={deliveryClass(meta?.deliveryStatus ?? "sent")}>
							{deliveryLabel(meta?.deliveryStatus ?? "sent")}
						</span>
					</MessageFooter>
				) : null}
			</MessageContent>
		</Message>
	);
}

function AssistantRow({
	message,
	meta,
	grouped,
	markdown,
	now,
	phase,
	active,
	onRequestMode,
	sessionId,
}: {
	message: UIMessage;
	meta: TsukaimaMeta | undefined;
	grouped: boolean;
	markdown: boolean;
	now: number;
	phase: PhaseActivityContent | undefined;
	active: boolean;
	onRequestMode?: ((mode: "steer" | "interrupt") => void) | undefined;
	sessionId?: string | undefined;
}) {
	const parsed = parseAssistant(message);
	const effectivePhase = phase ?? parsed.phase;
	const working = active && (effectivePhase?.settled === false || effectivePhase === undefined);
	const elapsed = active ? phaseElapsed(effectivePhase, now) : undefined;
	const hasAnswer = parsed.answerText.trim().length > 0 || parsed.answerMedia.length > 0;
	const processWorking = working || parsed.process.some((round) => round.active);
	const timeIso = message.createdAt?.toISOString();
	const showHeader = !grouped || active;
	const lazySegment =
		parsed.segmentRef ??
		(parsed.segment?.roundsLoaded === false && (parsed.segment.roundCount ?? 0) > 0
			? parsed.segment
			: undefined);
	const hasProcess = parsed.process.length > 0 || parsed.subagents.length > 0;
	return (
		<Message from="assistant" align="start" className="gap-2">
			<MessageAvatar placeholder={grouped} className="size-7 text-[11px] [&_svg]:size-3">
				E
			</MessageAvatar>
			<MessageContent className="gap-1">
				{showHeader ? (
					<MessageHeader className="gap-1 px-0.5">
						<span className="text-[12px] font-medium text-ink">{senderName(meta)}</span>
						{active && !hasProcess ? (
							<RunStatusLabel
								failure={effectivePhase?.failure}
								phase={effectivePhase?.phase}
								status={effectivePhase?.status}
								working={working}
								elapsedSeconds={elapsed}
							/>
						) : timeIso === undefined ? null : (
							<time className="font-mono" dateTime={timeIso} title={formatDateTime(timeIso)}>
								{formatTimestamp(timeIso)}
							</time>
						)}
						{effectivePhase?.failure === undefined ? null : (
							<span className="min-w-0 truncate text-terra">{effectivePhase.failure}</span>
						)}
					</MessageHeader>
				) : null}
				{parsed.segment === undefined ? null : <SegmentHeader segment={parsed.segment} />}
				{hasProcess ? (
					<ProcessDisclosure
						elapsedSeconds={elapsed}
						hasAnswer={hasAnswer}
						markdown={markdown}
						rounds={parsed.process}
						subagents={parsed.subagents}
						working={processWorking}
					/>
				) : lazySegment !== undefined && sessionId !== undefined ? (
					<LazyProcessDisclosure
						deliveredTexts={
							lazySegment.deliveredTexts !== undefined
								? new Set(lazySegment.deliveredTexts)
								: undefined
						}
						durationMs={lazySegment.durationMs}
						hasAnswer={hasAnswer}
						markdown={markdown}
						roundCount={lazySegment.roundCount ?? 0}
						segmentId={lazySegment.segmentId}
						sessionId={sessionId}
						stepCount={lazySegment.stepCount}
					/>
				) : null}
				{hasAnswer ? (
					<MessageBubble variant="ghost" className="max-w-full">
						<MessageBubbleContent className="max-w-[46rem]">
							<div className="space-y-1.5">
								{parsed.answerText.trim().length === 0 ? null : (
									<MessageText
										className={markdown ? "" : "inline"}
										markdown={markdown}
										streaming={working}
										text={parsed.answerText}
									/>
								)}
								{parsed.answerMedia.length > 0 ? (
									<div className="flex flex-wrap gap-1.5">
										{parsed.answerMedia.map((part, index) =>
											isInlineMedia(part) ? (
												<InlineMedia key={`answer-media-${index}`} media={part} />
											) : (
												<MediaChip key={`answer-media-${index}`} media={part} />
											),
										)}
									</div>
								) : null}
								{working && parsed.answerText.length > 0 ? (
									<span
										aria-hidden="true"
										className="ml-0.5 inline-block h-4 w-[2px] animate-pulse bg-current align-text-bottom"
									/>
								) : null}
							</div>
						</MessageBubbleContent>
					</MessageBubble>
				) : null}
				{working && onRequestMode !== undefined ? (
					<div className="flex gap-1.5">
						{(["steer", "interrupt"] as const).map((target) => (
							<button
								key={target}
								type="button"
								onClick={() => onRequestMode(target)}
								className="h-6 rounded-md border border-border-strong px-2 text-[12px] text-ink-soft outline-none hover:bg-line2 focus-visible:ring-2 focus-visible:ring-ring"
							>
								{target === "steer" ? m.run_card_steer_action() : m.run_card_interrupt_action()}
							</button>
						))}
					</div>
				) : null}
				{parsed.replyDecision === undefined ? null : (
					<ReplyDecisionDetails
						ambient={meta?.triggerClassification === "ambient"}
						decision={parsed.replyDecision}
					/>
				)}
			</MessageContent>
		</Message>
	);
}

export function UiMessageRow({
	message,
	grouped,
	markdown,
	now,
	onJumpToMessage,
	phase,
	active,
	onRequestMode,
	sessionId,
}: UiMessageRowProps) {
	const meta = tsukaimaMeta(message);
	if (message.role === "assistant") {
		return (
			<AssistantRow
				active={active}
				grouped={grouped}
				markdown={markdown}
				message={message}
				meta={meta}
				now={now}
				onRequestMode={onRequestMode}
				phase={phase}
				sessionId={sessionId}
			/>
		);
	}
	return (
		<UserRow
			grouped={grouped}
			markdown={markdown}
			message={message}
			meta={meta}
			onJumpToMessage={onJumpToMessage}
		/>
	);
}

/** Lightweight working header used while a run has no live assistant bubble yet. */
export function WorkingHeader({
	phase,
	now,
}: {
	phase: PhaseActivityContent | undefined;
	now: number;
}) {
	const elapsed = phaseElapsed(phase, now);
	return (
		<div className="flex w-full min-w-0 items-center gap-2 px-0.5 text-[11px] text-muted-foreground">
			<span className="text-[12px] font-medium text-ink">{m.message_sender_tsukaima()}</span>
			<RunStatusLabel
				failure={phase?.failure}
				phase={phase?.phase}
				status={phase?.status}
				working={phase === undefined || phase.settled === false}
				elapsedSeconds={elapsed}
			/>
		</div>
	);
}

/** True when this activity message is the standalone phase row the connection republishes. */
export function isPhaseActivityMessage(message: UIMessage, sessionId: string): boolean {
	if (message.id === `activity:${sessionId}:phase`) return true;
	return (
		message.parts.length === 1 &&
		message.parts[0]?.type === "activity" &&
		message.parts[0].activityType === TSUKAIMA_ACTIVITY.phase
	);
}

export function phaseOfMessage(message: UIMessage): PhaseActivityContent | undefined {
	for (const part of message.parts) {
		if (isActivity(part, TSUKAIMA_ACTIVITY.phase)) {
			return activityContent<PhaseActivityContent>(part);
		}
	}
	return undefined;
}

export function isLiveAssistantMessage(message: UIMessage): boolean {
	return message.role === "assistant" && message.id.startsWith("live:");
}
