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
	ChevronDown,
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
	RunRound,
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
import { LiveTurnPartsView } from "./live-run-message";
import { MessageText } from "./message-text";
import { RunStatusLabel, statusTone, statusToneClass } from "./run-status";
import { ThinkingBlock } from "./run-step-items";
import { SubagentCard } from "./subagent-card";
import { type ToolCallStatus, ToolCallRow } from "./tool-call-row";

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
	if (status === "failed") return "text-destructive";
	if (status === "uncertain") return "text-warning";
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
	switch (mode) {
		case "steer":
			return "border-primary/20 bg-primary/10 text-primary";
		case "follow-up":
			return "border-border bg-muted text-muted-foreground";
		case "interrupt":
			return "border-destructive/20 bg-destructive/10 text-destructive";
	}
}

function DeliveryModeBadge({ mode }: { mode: MessageDeliveryMode }) {
	return (
		<span
			title={m.delivery_mode()}
			className={cn(
				"inline-flex shrink-0 items-center rounded-full border px-1.5 text-[10px] leading-4 font-medium",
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
		<div className="flex min-w-0 items-center gap-2 rounded-r-md border-l-2 border-primary/45 bg-background/45 px-2 py-1 text-left">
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

interface ProcessTool {
	argumentsText: string;
	id: string;
	isError: boolean;
	name: string;
	output: string;
	state: ToolCallStatus;
}

export interface ProcessRound {
	active: boolean;
	durationMs?: number;
	failure?: string;
	model?: RunRound["model"];
	roundIndex: number;
	stopReason?: RunRound["stopReason"];
	texts: string[];
	thinking: string;
	tools: ProcessTool[];
}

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

function processToolCount(rounds: readonly ProcessRound[]): number {
	let count = 0;
	for (const round of rounds) count += round.tools.length;
	return count;
}

function processSeconds(rounds: readonly ProcessRound[], elapsed: number | undefined): number {
	if (elapsed !== undefined) return elapsed;
	let ms = 0;
	for (const round of rounds) ms += round.durationMs ?? 0;
	return Math.round(ms / 1_000);
}

function processStopLabel(stopReason: RunRound["stopReason"]): string | undefined {
	if (stopReason === "aborted") return m.run_round_stop_aborted();
	if (stopReason === "error") return m.run_round_stop_error();
	return undefined;
}

function ProcessRoundBody({
	round,
	markdown,
	working = false,
}: {
	round: ProcessRound;
	markdown: boolean;
	working?: boolean;
}) {
	const stop = processStopLabel(round.stopReason);
	const roundWorking = round.active || working;
	const showHeader =
		round.roundIndex > 0 ||
		round.model !== undefined ||
		round.durationMs !== undefined ||
		stop !== undefined;
	const meta = [
		round.model?.modelId ?? round.model?.providerId,
		round.durationMs === undefined ? undefined : `${(round.durationMs / 1_000).toFixed(1)}s`,
	]
		.filter((value): value is string => value !== undefined && value.length > 0)
		.join(" · ");
	return (
		<div className="flex w-full min-w-0 flex-col items-start gap-1">
			{showHeader ? (
				<div className="flex flex-wrap items-center gap-1.5 text-[10px] leading-4 text-muted-foreground/70">
					<span className="font-medium text-foreground/70">
						{m.run_round_label({ n: round.roundIndex + 1 })}
					</span>
					{meta.length === 0 ? null : <span>· {meta}</span>}
					{stop === undefined ? null : (
						<span
							className={cn(
								"rounded px-1.5 py-0 text-[9.5px] font-medium",
								round.stopReason === "error"
									? "bg-destructive/10 text-destructive"
									: "bg-warning/15 text-warning",
							)}
						>
							{stop}
						</span>
					)}
				</div>
			) : null}
			{round.thinking.trim().length === 0 ? null : (
				<ThinkingBlock defaultOpen={roundWorking} text={round.thinking} working={roundWorking} />
			)}
			{round.tools.map((tool) => (
				<ToolCallRow
					key={tool.id}
					argumentsText={tool.argumentsText}
					isError={tool.isError}
					output={tool.output}
					state={tool.state}
					toolName={tool.name}
				/>
			))}
			{round.texts.map((text, index) => (
				<div key={`text-${index}`} className="flex w-full min-w-0 flex-col items-start gap-0.5">
					<span className="text-[11px] leading-5 text-muted-foreground">{m.run_step_text()}</span>
					<MessageText
						className="max-w-full text-left text-[11px] leading-5 text-muted-foreground/80"
						markdown={markdown}
						streaming={roundWorking}
						text={text}
					/>
				</div>
			))}
			{round.failure === undefined ? null : (
				<p className="max-w-full text-left text-[11px] leading-5 text-destructive">
					{round.failure}
				</p>
			)}
		</div>
	);
}

/** Collapsible turn-activity disclosure: `N rounds · M tools · Xs`, expanded into the timeline. */
export function ProcessDisclosure({
	rounds,
	markdown,
	working,
	elapsedSeconds,
	hasAnswer = false,
}: {
	rounds: readonly ProcessRound[];
	markdown: boolean;
	working: boolean;
	elapsedSeconds?: number | undefined;
	hasAnswer?: boolean;
}) {
	const [open, setOpen] = useState(working);
	const roundCount = rounds.length;
	const toolCount = processToolCount(rounds);
	const expanded = working || open;
	if (roundCount === 0 && toolCount === 0) return null;
	const seconds = processSeconds(rounds, elapsedSeconds);
	return (
		<div className="flex w-full min-w-0 flex-col items-start">
			<button
				type="button"
				aria-expanded={expanded}
				onClick={() => setOpen((value) => !value)}
				className="inline-flex max-w-full items-center gap-1.5 rounded px-1.5 py-0.5 text-[11px] text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
			>
				<span className="font-medium">
					{m.run_activity_summary({
						rounds: String(roundCount),
						seconds: String(seconds),
						tools: String(toolCount),
					})}
				</span>
				<span className="text-muted-foreground/60">
					{expanded ? m.run_activity_hide() : m.run_activity_show()}
				</span>
				<ChevronDown
					aria-hidden="true"
					className={cn("size-3 transition-transform", expanded && "rotate-180")}
				/>
			</button>
			{expanded ? (
				<div className="mt-1.5 flex w-full min-w-0 flex-col items-start gap-2">
					{rounds.map((round, index) => (
						<ProcessRoundBody
							key={`round-${round.roundIndex}`}
							markdown={markdown}
							round={round}
							working={working && !hasAnswer && index === rounds.length - 1}
						/>
					))}
				</div>
			) : null}
		</div>
	);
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
		<div className="flex w-full min-w-0 flex-wrap items-center gap-1.5 text-[11px] leading-5 text-muted-foreground">
			<span className="font-medium text-foreground/80">{m.run_segment_title()}</span>
			<span className="rounded bg-muted px-1.5 text-[10px] text-muted-foreground">
				{segmentTriggerLabel(segment.triggerKind)}
			</span>
			<span className={cn("rounded px-1.5 text-[10px] font-medium", statusToneClass(tone))}>
				{segmentStatusLabel(segment.status)}
			</span>
			{seconds === undefined ? null : (
				<span className="tabular-nums text-muted-foreground/60">{seconds}s</span>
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
			<MessageAvatar placeholder={grouped} className="size-6 text-[10px] [&_svg]:size-3">
				{senderName(meta).slice(0, 1).toUpperCase()}
			</MessageAvatar>
			<MessageContent className="gap-1">
				{grouped ? null : (
					<MessageHeader className="gap-1 px-0.5">
						<span className="text-[11px] font-medium text-foreground/85">{senderName(meta)}</span>
						{timeIso === undefined ? null : (
							<>
								<span aria-hidden="true" className="text-muted-foreground/40">
									·
								</span>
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
}: {
	message: UIMessage;
	meta: TsukaimaMeta | undefined;
	grouped: boolean;
	markdown: boolean;
	now: number;
	phase: PhaseActivityContent | undefined;
	active: boolean;
}) {
	const parsed = parseAssistant(message);
	const effectivePhase = phase ?? parsed.phase;
	const working = active && (effectivePhase?.settled === false || effectivePhase === undefined);
	const elapsed = active ? phaseElapsed(effectivePhase, now) : undefined;
	const hasAnswer = parsed.answerText.trim().length > 0 || parsed.answerMedia.length > 0;
	const processWorking = working || parsed.process.some((round) => round.active);
	const timeIso = message.createdAt?.toISOString();
	const showHeader = !grouped || active;
	return (
		<Message from="assistant" align="start" className="gap-2">
			<MessageAvatar
				placeholder={grouped}
				className="size-6 border border-primary/20 bg-primary/10 text-[10px] text-primary [&_svg]:size-3"
			>
				E
			</MessageAvatar>
			<MessageContent className="gap-1">
				{showHeader ? (
					<MessageHeader className="gap-1 px-0.5">
						<span className="font-medium text-foreground/85">{senderName(meta)}</span>
						{active ? (
							<>
								<span aria-hidden="true" className="text-muted-foreground/40">
									·
								</span>
								<RunStatusLabel
									failure={effectivePhase?.failure}
									phase={effectivePhase?.phase}
									status={effectivePhase?.status}
									working={working}
									elapsedSeconds={elapsed}
								/>
							</>
						) : timeIso === undefined ? null : (
							<>
								<span aria-hidden="true" className="text-muted-foreground/40">
									·
								</span>
								<time dateTime={timeIso} title={formatDateTime(timeIso)}>
									{formatTimestamp(timeIso)}
								</time>
							</>
						)}
						{effectivePhase?.failure === undefined ? null : (
							<span className="min-w-0 truncate text-destructive">{effectivePhase.failure}</span>
						)}
					</MessageHeader>
				) : null}
				{parsed.segment === undefined ? null : <SegmentHeader segment={parsed.segment} />}
				{parsed.process.length > 0 ? (
					<ProcessDisclosure
						elapsedSeconds={elapsed}
						hasAnswer={hasAnswer}
						markdown={markdown}
						rounds={parsed.process}
						working={processWorking}
					/>
				) : null}
				{parsed.subagents.length === 0 ? null : (
					<div className="flex w-full max-w-[46rem] min-w-0 flex-col items-start gap-1.5">
						{parsed.subagents.map((subagent, index) => (
							<SubagentCard content={subagent} key={`subagent-${subagent.id}-${index}`}>
								{subagent.parts.length > 0 ? (
									<LiveTurnPartsView
										markdown
										parts={subagent.parts}
										working={processWorking && subagent.status === "running"}
									/>
								) : null}
							</SubagentCard>
						))}
					</div>
				)}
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
				phase={phase}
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
			<span className="font-medium text-foreground/85">{m.message_sender_tsukaima()}</span>
			<span aria-hidden="true" className="text-muted-foreground/40">
				·
			</span>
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
