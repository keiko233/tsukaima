"use client";

import type { UIMessage } from "@tanstack/ai/client";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, StickyNote } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Avatar, Button, EmptyState, ErrorState, Spinner } from "@tsukaima/ui";
import { MessageScroller } from "@tsukaima/ui/components/agents/message";
import { TSUKAIMA_ACTIVITY } from "@/lib/tanstack-ai/tsukaima-messages";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../../_modules/lib/format";
import { buildDisplayRows, sameSender, type DisplayRow } from "./transcript-parse";
import { TranscriptLedger } from "./transcript-ledger";
import { TranscriptMessageRow } from "./message-row";

const LOAD_OLDER_THRESHOLD = 320;

function dayKey(date: Date | undefined): string | null {
	if (!date || Number.isNaN(date.getTime())) return null;
	return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function isRunningSegmentMessage(message: UIMessage): boolean {
	if (message.role !== "assistant") return false;
	return message.parts.some(
		(part) =>
			part.type === "activity" &&
			part.activityType === TSUKAIMA_ACTIVITY.segmentStatus &&
			(part.content as { status?: string } | undefined)?.status === "running",
	);
}

/**
 * Compute day-divider positions once across the timeline so each day label (e.g. Today) appears
 * at most once, even around unsequenced legacy rows or rows missing a timestamp (W1).
 */
export function computeTranscriptDayDividers(rows: readonly DisplayRow[]): Set<number> {
	const dividerIndices = new Set<number>();
	const seenDays = new Set<string>();
	for (let index = 0; index < rows.length; index += 1) {
		const currentDay = dayKey(rows[index]?.message.createdAt);
		if (currentDay === null || seenDays.has(currentDay)) continue;
		seenDays.add(currentDay);
		dividerIndices.add(index);
	}
	return dividerIndices;
}

function dayDividerLabel(date: Date): string {
	const now = new Date();
	const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
	const target = new Date(date.getFullYear(), date.getMonth(), date.getDate());
	const diffDays = Math.round((today.getTime() - target.getTime()) / 86_400_000);
	if (diffDays === 0) return m.chats_day_today();
	if (diffDays === 1) return m.chats_day_yesterday();
	return formatTimestamp(date.toISOString());
}

export interface TranscriptProps {
	readonly sessionId: string;
	readonly markdown: boolean;
	readonly onRequestMode?: ((mode: "steer" | "interrupt") => void) | undefined;
	readonly openLatestLedger?: boolean | undefined;
	readonly showDensityInOpenLedger?: boolean | undefined;
	readonly renderDiffOutput?: ((diff: string) => React.ReactNode) | undefined;
	readonly messages: ReadonlyArray<UIMessage>;
	readonly sessionGenerating: boolean;
	readonly isLoading: boolean;
	readonly hasOlder: boolean;
	readonly loadingOlder: boolean;
	readonly olderError?: string | null | undefined;
	readonly onLoadOlder: () => void;
	readonly now: number;
}

export function Transcript({
	sessionId,
	markdown,
	onRequestMode,
	openLatestLedger = false,
	showDensityInOpenLedger = false,
	renderDiffOutput,
	messages,
	sessionGenerating,
	isLoading,
	hasOlder,
	loadingOlder,
	olderError,
	onLoadOlder,
	now,
}: TranscriptProps) {
	const viewportRef = useRef<HTMLElement>(null);
	const loadOlderRef = useRef(onLoadOlder);
	const loadingOlderRef = useRef(loadingOlder);
	const [following, setFollowing] = useState(true);

	useEffect(() => {
		loadOlderRef.current = onLoadOlder;
	}, [onLoadOlder]);
	useEffect(() => {
		loadingOlderRef.current = loadingOlder;
	}, [loadingOlder]);

	const { rows: baseRows, phase } = useMemo(
		() => buildDisplayRows(messages, sessionId, sessionGenerating, isLoading),
		[isLoading, messages, sessionGenerating, sessionId],
	);
	const rows = useMemo(() => {
		const runActive = sessionGenerating || isLoading;
		if (!runActive || baseRows.some((row) => row.active && row.message.role === "assistant")) {
			return baseRows;
		}
		// Keep a persisted running segment marked active when no `live:` overlay exists (C14),
		// ignoring any stale historical running segment superseded by a newer idle user turn.
		let runningIndex = -1;
		for (let i = baseRows.length - 1; i >= 0; i -= 1) {
			const candidate = baseRows[i];
			if (candidate === undefined) continue;
			if (isRunningSegmentMessage(candidate.message)) {
				runningIndex = i;
				break;
			}
			const meta = candidate.message.metadata as
				| { tsukaima?: { deliveryMode?: string | null; direction?: string } }
				| undefined;
			if (meta?.tsukaima?.direction === "inbound" && meta.tsukaima.deliveryMode === null) {
				break;
			}
		}
		if (runningIndex < 0) return baseRows;
		return baseRows.map((row, index) => (index === runningIndex ? { ...row, active: true } : row));
	}, [baseRows, isLoading, sessionGenerating]);
	const dayDividerIndices = useMemo(() => computeTranscriptDayDividers(rows), [rows]);
	const hasLiveAssistant = useMemo(
		() => rows.some((row) => row.active && row.message.role === "assistant"),
		[rows],
	);
	const showWorkingRow = (sessionGenerating || isLoading) && !hasLiveAssistant;
	const totalCount = rows.length + (showWorkingRow ? 1 : 0);

	const virtualizer = useVirtualizer({
		anchorTo: "end",
		count: totalCount,
		estimateSize: (index) => {
			const row = rows[index];
			if (row === undefined) return 56;
			return row.message.role === "assistant" ? 120 : 76;
		},
		followOnAppend: "auto",
		gap: 16,
		getItemKey: (index) => rows[index]?.key ?? `working:${sessionId}`,
		getScrollElement: () => viewportRef.current,
		overscan: 8,
		paddingEnd: 24,
		paddingStart: 20,
	});

	const requestOlder = () => {
		const viewport = viewportRef.current;
		if (viewport === null || viewport.scrollTop > LOAD_OLDER_THRESHOLD) return;
		if (!hasOlder || loadingOlderRef.current) return;
		loadingOlderRef.current = true;
		loadOlderRef.current();
	};

	useEffect(() => {
		if (!hasOlder || loadingOlder || olderError) return;
		const viewport = viewportRef.current;
		if (viewport === null) return;
		if (viewport.scrollHeight <= viewport.clientHeight + LOAD_OLDER_THRESHOLD) {
			loadingOlderRef.current = true;
			loadOlderRef.current();
		}
	}, [hasOlder, loadingOlder, olderError, totalCount]);

	const jumpToMessage = (targetId: string) => {
		const index = rows.findIndex((row) => {
			const meta = row.message.metadata as
				| { tsukaima?: { messageId?: string; platformMessageId?: string } }
				| undefined;
			return (
				row.message.id === targetId ||
				meta?.tsukaima?.messageId === targetId ||
				meta?.tsukaima?.platformMessageId === targetId
			);
		});
		if (index >= 0) virtualizer.scrollToIndex(index, { align: "center" });
	};

	const scrollToLatest = () => {
		const viewport = viewportRef.current;
		if (!viewport) return;
		viewport.scrollTo({ top: viewport.scrollHeight, behavior: "smooth" });
		setFollowing(true);
	};

	const empty = rows.length === 0 && !showWorkingRow;
	let latestAssistantIndex = -1;
	if (openLatestLedger) {
		for (let i = rows.length - 1; i >= 0; i -= 1) {
			if (rows[i]?.message.role === "assistant") {
				latestAssistantIndex = i;
				break;
			}
		}
	}

	return (
		<div className="relative h-full min-h-0 min-w-0">
			<MessageScroller
				label={m.tab_chats()}
				followOutput
				smooth
				onFollowChange={setFollowing}
				className="h-full min-h-0"
				viewportClassName="h-full overflow-x-hidden"
				contentClassName="mx-auto w-full max-w-transcript px-6 max-md:px-4"
				viewportRef={viewportRef}
				viewportProps={{ onScroll: requestOlder }}
			>
				{olderError ? (
					<div className="pt-3">
						<ErrorState
							variant="row"
							title={m.chats_older_failed()}
							description={olderError}
							onRetry={onLoadOlder}
						/>
					</div>
				) : null}
				{empty ? (
					<EmptyState
						icon={<StickyNote aria-hidden="true" />}
						title={m.messages_empty()}
					/>
				) : (
					<div className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
						{virtualizer.getVirtualItems().map((virtualItem) => {
							const row = rows[virtualItem.index];
							const previous = rows[virtualItem.index - 1];
							const showDayDivider = dayDividerIndices.has(virtualItem.index);
							const grouped =
								!showDayDivider &&
								row !== undefined &&
								previous !== undefined &&
								previous.message.role === row.message.role &&
								sameSender(previous.message, row.message);

							return (
								<div
									key={virtualItem.key}
									data-index={virtualItem.index}
									ref={virtualizer.measureElement}
									className="absolute top-0 left-0 w-full"
									style={{ transform: `translateY(${virtualItem.start}px)` }}
								>
									{showDayDivider && row?.message.createdAt ? (
										<div className="mb-4 text-center text-xs text-muted-foreground">
											{dayDividerLabel(row.message.createdAt)}
										</div>
									) : null}
									{row === undefined ? (
										<div className="flex items-start gap-3">
											<Avatar
												assistant
												name={m.message_sender_tsukaima()}
												size={32}
												decorative
											/>
											<div className="min-w-0 flex-1 space-y-1.5">
												<span className="text-sm font-semibold text-ink">
													{m.message_sender_tsukaima()}
												</span>
												<TranscriptLedger
													sessionId={sessionId}
													rounds={[]}
													working
													defaultOpen={openLatestLedger}
													showDensityControl={showDensityInOpenLedger}
													renderDiffOutput={renderDiffOutput}
													phase={phase?.phase}
													elapsedSeconds={
														phase
															? Math.max(0, Math.floor((now - phase.startedAtMs) / 1_000))
															: undefined
													}
												/>
											</div>
										</div>
									) : (
										<TranscriptMessageRow
											active={row.active}
											grouped={grouped}
											markdown={markdown}
											message={row.message}
											now={now}
											defaultLedgerOpen={
												openLatestLedger &&
												!showWorkingRow &&
												virtualItem.index === latestAssistantIndex
											}
											showDensityControl={
												showDensityInOpenLedger &&
												!showWorkingRow &&
												virtualItem.index === latestAssistantIndex
											}
											renderDiffOutput={renderDiffOutput}
											onJumpToMessage={jumpToMessage}
											onRequestMode={onRequestMode}
											phase={row.active ? phase : undefined}
											sessionId={sessionId}
										/>
									)}
								</div>
							);
						})}
					</div>
				)}
			</MessageScroller>
			{loadingOlder ? (
				<div
					role="status"
					className="pointer-events-none absolute inset-x-0 top-3 z-10 flex justify-center"
				>
					<span className="inline-flex items-center gap-1.5 rounded-full border border-border bg-card px-3 py-1 text-xs text-muted-foreground shadow-raised">
						<Spinner size={14} label={m.loading()} />
						<span>{m.loading()}</span>
					</span>
				</div>
			) : null}
			{!following && !empty ? (
				<div className="absolute inset-x-0 bottom-3 z-10 flex justify-center">
					<Button
						size="sm"
						variant="secondary"
						leadingIcon={<ArrowDown aria-hidden="true" />}
						onClick={scrollToLatest}
						className="shadow-floating"
					>
						{m.chats_jump_latest()}
					</Button>
				</div>
			) : null}
		</div>
	);
}
