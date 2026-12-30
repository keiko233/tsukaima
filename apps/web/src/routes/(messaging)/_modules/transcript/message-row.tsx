"use client";

import type { ActivityPart, TextPart, UIMessage } from "@tanstack/ai/client";
import { Bell, StickyNote } from "lucide-react";
import type {
	InboundReplyDecision,
	MessageDeliveryMode,
	MessageReplyPreview,
} from "@tsukaima/contracts";
import { Avatar, Button, Disclosure, DisclosurePanel, DisclosureTrigger } from "@tsukaima/ui";
import { Message, MessageContent, MessageHeader } from "@tsukaima/ui/components/agents/message";
import { TSUKAIMA_ACTIVITY, type PhaseActivityContent } from "@/lib/tanstack-ai/tsukaima-messages";
import { m } from "@/paraglide/messages";
import { formatDateTime, formatTimestamp } from "../../../_modules/lib/format";
import { MessageText } from "../message-text";
import { parseAssistant, tsukaimaMeta } from "./transcript-parse";
import {
	DeliveryModeTag,
	DeliveryProblem,
	InlineMedia,
	isInlineMedia,
	isUnavailableMedia,
	MediaChip,
	MediaUnavailable,
	ReplyDecisionRow,
	ReplyPreview,
} from "./message-parts";
import { LazyTranscriptLedger, TranscriptLedger } from "./transcript-ledger";

function activityContent<T>(part: ActivityPart): T {
	return (part.content ?? {}) as T;
}

function isActivity(part: UIMessage["parts"][number], activityType: string): part is ActivityPart {
	return part.type === "activity" && part.activityType === activityType;
}

function senderDisplayName(meta: ReturnType<typeof tsukaimaMeta>): string {
	if (meta === undefined || meta.senderKind === "assistant") return m.message_sender_tsukaima();
	if (meta.senderExternalId === "webui-admin") return m.message_sender_webui();
	if (meta.senderDisplayName.trim().length === 0) return m.message_sender_unknown();
	return meta.senderDisplayName;
}

function phaseElapsed(phase: PhaseActivityContent | undefined, now: number): number | undefined {
	if (phase === undefined) return undefined;
	return Math.max(0, Math.floor((now - phase.startedAtMs) / 1_000));
}

function SystemNoticeRow({
	text,
	timeIso,
}: {
	readonly text: string;
	readonly timeIso: string | undefined;
}) {
	const firstLine =
		text
			.split("\n")
			.find((line) => line.trim().length > 0)
			?.trim() ?? "";
	return (
		<article data-slot="message" aria-label={m.chats_system_notice()} className="py-1">
			<Disclosure>
				<DisclosureTrigger
					className="rounded-lg px-2 py-1.5 text-xs text-muted-foreground hover:bg-hover hover:text-ink"
					contentClassName="flex items-center gap-2"
				>
					<Bell aria-hidden="true" className="size-3.5 shrink-0" />
					<span className="shrink-0 font-medium text-ink-soft">{m.chats_system_notice()}</span>
					<span className="min-w-0 flex-1 truncate">{firstLine}</span>
					{timeIso ? (
						<time
							dateTime={timeIso}
							title={formatDateTime(timeIso)}
							className="shrink-0 tabular-nums"
						>
							{formatTimestamp(timeIso)}
						</time>
					) : null}
				</DisclosureTrigger>
				<DisclosurePanel className="mt-1 w-full min-w-0 rounded-lg bg-sunk px-3 py-2 text-sm text-ink-soft [overflow-wrap:anywhere]">
					<MessageText markdown text={text} />
				</DisclosurePanel>
			</Disclosure>
		</article>
	);
}

export function TranscriptMessageRow({
	message,
	grouped,
	markdown,
	now,
	phase,
	active,
	defaultLedgerOpen = false,
	showDensityControl = false,
	renderDiffOutput,
	onJumpToMessage,
	onRequestMode,
	sessionId,
}: {
	readonly message: UIMessage;
	readonly grouped: boolean;
	readonly markdown: boolean;
	readonly now: number;
	readonly phase?: PhaseActivityContent | undefined;
	readonly active: boolean;
	readonly defaultLedgerOpen?: boolean | undefined;
	readonly showDensityControl?: boolean | undefined;
	readonly renderDiffOutput?: ((diff: string) => React.ReactNode) | undefined;
	readonly onJumpToMessage?: ((messageId: string) => void) | undefined;
	readonly onRequestMode?: ((mode: "steer" | "interrupt") => void) | undefined;
	readonly sessionId?: string | undefined;
}) {
	const meta = tsukaimaMeta(message);
	const timeIso = message.createdAt?.toISOString();

	// P-CH-10: System direction messages collapse to a single event row.
	if (meta?.direction === "system") {
		const texts = message.parts
			.filter((part): part is TextPart => part.type === "text")
			.map((part) => part.content)
			.join("");
		return <SystemNoticeRow text={texts} timeIso={timeIso} />;
	}

	if (message.role === "assistant") {
		const parsed = parseAssistant(message);
		const effectivePhase = parsed.phase ?? phase;
		const working = active && (effectivePhase?.settled === false || effectivePhase === undefined);
		const elapsed = active ? phaseElapsed(effectivePhase, now) : undefined;
		const hasAnswer = parsed.answerText.trim().length > 0 || parsed.answerMedia.length > 0;
		const processWorking = working || parsed.process.some((round) => round.active);
		const hasProcess = parsed.process.length > 0 || parsed.subagents.length > 0;
		const segmentStatus = parsed.segment?.status;
		const failureDetail = effectivePhase?.failure ?? parsed.segment?.failureDetail;
		const hasTerminalOutcome =
			segmentStatus === "failed" ||
			segmentStatus === "interrupted" ||
			segmentStatus === "steered" ||
			segmentStatus === "suppressed" ||
			Boolean(failureDetail);
		const lazySegment =
			parsed.segmentRef ??
			(parsed.segment?.roundsLoaded === false && (parsed.segment.roundCount ?? 0) > 0
				? parsed.segment
				: undefined);
		const stayedOut =
			parsed.replyLurk !== undefined || parsed.replyDecision?.gate?.decision === "SKIP";
		const name = senderDisplayName(meta);

		return (
			<Message from="assistant" align="start" className="gap-3">
				<div className={grouped ? "w-8 shrink-0" : "shrink-0"}>
					{grouped ? null : <Avatar assistant name={name} size={32} decorative />}
				</div>
				<MessageContent className="min-w-0 flex-1 gap-1.5">
					{grouped && !active ? null : (
						<MessageHeader className="gap-2 px-0">
							<span className="min-w-0 wrap-anywhere text-sm font-semibold text-ink">{name}</span>
							{timeIso ? (
								<time
									dateTime={timeIso}
									title={formatDateTime(timeIso)}
									className="text-xs text-muted-foreground tabular-nums"
								>
									{formatTimestamp(timeIso)}
								</time>
							) : null}
							<DeliveryProblem status={parsed.deliveryStatus ?? meta?.deliveryStatus} />
						</MessageHeader>
					)}
					{lazySegment !== undefined && !hasProcess && !working && sessionId !== undefined ? (
						<LazyTranscriptLedger
							sessionId={sessionId}
							segmentId={lazySegment.segmentId}
							defaultOpen={defaultLedgerOpen}
							showDensityControl={showDensityControl}
							renderDiffOutput={renderDiffOutput}
							deliveredTexts={
								lazySegment.deliveredTexts !== undefined
									? new Set(lazySegment.deliveredTexts)
									: undefined
							}
							durationMs={lazySegment.durationMs}
							hasThinking={lazySegment.hasThinking}
							roundCount={lazySegment.roundCount ?? 0}
							stepCount={lazySegment.stepCount}
							segmentStatus={lazySegment.status}
							failureDetail={lazySegment.failureDetail}
						/>
					) : hasProcess || working || hasTerminalOutcome ? (
						<TranscriptLedger
							sessionId={sessionId}
							rounds={parsed.process}
							subagents={parsed.subagents}
							working={processWorking}
							defaultOpen={defaultLedgerOpen}
							showDensityControl={showDensityControl}
							renderDiffOutput={renderDiffOutput}
							phase={effectivePhase?.phase}
							elapsedSeconds={elapsed}
							durationMs={parsed.segment?.durationMs}
							segmentStatus={segmentStatus}
							failureDetail={failureDetail}
							stepCount={parsed.segment?.stepCount}
						/>
					) : null}
					{hasAnswer ? (
						<div className="w-full max-w-full min-w-0 space-y-2 text-base text-ink [overflow-wrap:anywhere]">
							{parsed.answerText.trim().length > 0 ? (
								<MessageText markdown={markdown} streaming={working} text={parsed.answerText} />
							) : null}
							{parsed.answerMedia.length > 0 ? (
								<div className="flex flex-wrap gap-2">
									{parsed.answerMedia.map((part, index) =>
										isInlineMedia(part) ? (
											<InlineMedia key={`answer-media-${index}`} media={part} />
										) : (
											<MediaChip key={`answer-media-${index}`} media={part} />
										),
									)}
								</div>
							) : null}
						</div>
					) : null}
					{working && onRequestMode !== undefined ? (
						<div className="flex gap-1.5 touch:gap-2 pt-0.5">
							<Button size="sm" variant="secondary" onClick={() => onRequestMode("steer")}>
								{m.run_card_steer_action()}
							</Button>
							<Button size="sm" variant="secondary" onClick={() => onRequestMode("interrupt")}>
								{m.run_card_interrupt_action()}
							</Button>
						</div>
					) : null}
					<ReplyDecisionRow
						decision={parsed.replyDecision}
						lurkReason={parsed.replyLurk}
						stayedOut={stayedOut}
					/>
				</MessageContent>
			</Message>
		);
	}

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
		.map((part) => {
			const content = activityContent<Record<string, unknown> & { mediaKind?: string }>(part);
			return { ...content, mediaKind: content.mediaKind ?? "file" };
		});
	const inline = media.filter(isInlineMedia);
	const unavailable = media.filter(isUnavailableMedia);
	const chips = media.filter((part) => !isInlineMedia(part) && !isUnavailableMedia(part));
	const mode =
		deliveryMode === undefined
			? null
			: (activityContent<{ mode?: MessageDeliveryMode }>(deliveryMode).mode ?? null);
	const decision =
		replyDecision === undefined ? undefined : activityContent<InboundReplyDecision>(replyDecision);
	const lurkReason =
		replyLurk === undefined
			? undefined
			: (activityContent<{ reason?: string }>(replyLurk).reason ?? "");
	const stayedOut = replyLurk !== undefined || decision?.gate?.decision === "SKIP";
	const name = senderDisplayName(meta);
	const isScheduler =
		meta?.kind === "scheduler" ||
		meta?.senderExternalId === "tsukaima-system" ||
		meta?.senderExternalId === "tsukaima-scheduler";
	const useMarkdown = isScheduler;

	return (
		<Message from="user" align="start" className="gap-3">
			<div className={grouped ? "w-8 shrink-0" : "shrink-0"}>
				{grouped ? null : <Avatar name={name} size={32} decorative />}
			</div>
			<MessageContent className="min-w-0 flex-1 gap-1.5">
				{grouped ? null : (
					<MessageHeader className="gap-2 px-0">
						<span className="min-w-0 wrap-anywhere text-sm font-semibold text-ink">{name}</span>
						{timeIso ? (
							<time
								dateTime={timeIso}
								title={formatDateTime(timeIso)}
								className="text-xs text-muted-foreground tabular-nums"
							>
								{formatTimestamp(timeIso)}
							</time>
						) : null}
						{mode !== null ? <DeliveryModeTag mode={mode} /> : null}
						<DeliveryProblem status={meta?.deliveryStatus} />
					</MessageHeader>
				)}
				<ReplyPreview
					fallbackId={meta?.replyToMessageId ?? null}
					onJumpToMessage={onJumpToMessage}
					reply={replyTo === undefined ? undefined : activityContent<MessageReplyPreview>(replyTo)}
				/>
				{texts.length > 0 ? (
					<div className="w-full max-w-full min-w-0 text-base text-ink [overflow-wrap:anywhere]">
						<MessageText markdown={useMarkdown} text={texts.map((part) => part.content).join("")} />
					</div>
				) : null}
				{inline.length > 0 ? (
					<div className="flex flex-wrap gap-2">
						{inline.map((part, index) => (
							<InlineMedia key={`media-${index}`} media={part} />
						))}
					</div>
				) : null}
				{unavailable.length > 0 ? (
					<div className="flex flex-wrap gap-2">
						{unavailable.map((part, index) => (
							<MediaUnavailable key={`unavailable-${index}`} media={part} />
						))}
					</div>
				) : null}
				{chips.length > 0 ? (
					<div className="flex flex-wrap gap-2">
						{chips.map((part, index) => (
							<MediaChip key={`chip-${index}`} media={part} />
						))}
					</div>
				) : null}
				{texts.length === 0 && media.length === 0 && replyLurk === undefined ? (
					<p className="inline-flex max-w-full min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
						<StickyNote aria-hidden="true" className="size-3.5 shrink-0" />
						<span className="min-w-0 wrap-anywhere">{m.message_unsupported()}</span>
					</p>
				) : null}
				<ReplyDecisionRow decision={decision} lurkReason={lurkReason} stayedOut={stayedOut} />
			</MessageContent>
		</Message>
	);
}
