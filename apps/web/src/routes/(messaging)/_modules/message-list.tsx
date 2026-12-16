"use client";

import type { UIMessage } from "@tanstack/ai/client";
import { useVirtualizer } from "@tanstack/react-virtual";
import { StickyNote } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { MessageScroller } from "@tsukaima/ui/components/agents/message";
import { m } from "@/paraglide/messages";
import {
	isPhaseActivityMessage,
	isLiveAssistantMessage,
	phaseOfMessage,
	sameSender,
	UiMessageRow,
	WorkingHeader,
} from "./ui-message-view";

const LOAD_OLDER_THRESHOLD = 320;

export interface DisplayRow {
	key: string;
	message: UIMessage;
	phase?: ReturnType<typeof phaseOfMessage>;
	active: boolean;
}

/**
 * Fold the standalone phase row into the live assistant bubble.
 *
 * The connection republishes `activity:${sessionId}:phase` on every phase change. Rendering it as
 * its own row would show two bubbles for one active run; instead its content becomes the status
 * header of the live assistant message, and only a run with no assistant bubble yet falls back to
 * a lightweight working header.
 */
export function buildDisplayRows(
	messages: ReadonlyArray<UIMessage>,
	sessionId: string,
	sessionGenerating: boolean,
	isLoading: boolean,
): { rows: DisplayRow[]; phase: ReturnType<typeof phaseOfMessage> } {
	const phaseMessage = messages.find((message) => isPhaseActivityMessage(message, sessionId));
	const phase = phaseMessage === undefined ? undefined : phaseOfMessage(phaseMessage);
	const visible = messages.filter((message) => message !== phaseMessage);
	const active = sessionGenerating || isLoading;
	let activeAssistantId: string | undefined;
	if (active) {
		// Only a live overlay row belongs to the in-flight run. A settled persisted answer must
		// never be re-labelled as working just because another run is generating.
		for (let index = visible.length - 1; index >= 0; index -= 1) {
			const message = visible[index];
			if (message !== undefined && isLiveAssistantMessage(message)) {
				activeAssistantId = message.id;
				break;
			}
		}
	}
	const rows: DisplayRow[] = visible.map((message) => ({
		active: active && message.id === activeAssistantId,
		key: `message:${message.id}`,
		message,
	}));
	return { phase, rows };
}

export function MessageList({
	messages,
	sessionGenerating,
	isLoading,
	hasOlder,
	loadingOlder,
	onLoadOlder,
	markdown = false,
	now,
	onRequestMode,
	sessionId,
}: {
	messages: ReadonlyArray<UIMessage>;
	/** The shared session has an active run (any client, including IM turns). */
	sessionGenerating: boolean;
	/** This client's own request is streaming. */
	isLoading: boolean;
	/** Whether a cursor page older than the first row still exists. */
	hasOlder: boolean;
	/** The older page request is in flight. */
	loadingOlder: boolean;
	/** Request the page before the current oldest message. */
	onLoadOlder: () => void;
	markdown?: boolean;
	/** Wall clock used for the live run's elapsed label. */
	now: number;
	/** Lets the running turn ask the composer to steer or interrupt. */
	onRequestMode?: ((mode: "steer" | "interrupt") => void) | undefined;
	/** Session the messages belong to. */
	sessionId: string;
}) {
	const viewportRef = useRef<HTMLElement>(null);
	const loadOlderRef = useRef(onLoadOlder);
	const loadingOlderRef = useRef(loadingOlder);
	useEffect(() => {
		loadOlderRef.current = onLoadOlder;
	}, [onLoadOlder]);
	useEffect(() => {
		loadingOlderRef.current = loadingOlder;
	}, [loadingOlder]);

	const { rows, phase } = useMemo(
		() => buildDisplayRows(messages, sessionId, sessionGenerating, isLoading),
		[isLoading, messages, sessionGenerating, sessionId],
	);
	const liveAssistant = useMemo(
		() => messages.findLast((message) => isLiveAssistantMessage(message)),
		[messages],
	);
	const showWorkingHeader = (sessionGenerating || isLoading) && liveAssistant === undefined;
	const totalCount = rows.length + (showWorkingHeader ? 1 : 0);

	const virtualizer = useVirtualizer({
		anchorTo: "end",
		count: totalCount,
		estimateSize: (index) => {
			const row = rows[index];
			if (row === undefined) return 48;
			return row.message.role === "assistant" ? 120 : 76;
		},
		followOnAppend: "auto",
		gap: 10,
		getItemKey: (index) => rows[index]?.key ?? `working-header:${sessionId}`,
		getScrollElement: () => viewportRef.current,
		overscan: 8,
		paddingEnd: 14,
		paddingStart: 12,
	});

	const requestOlder = () => {
		const viewport = viewportRef.current;
		if (viewport === null || viewport.scrollTop > LOAD_OLDER_THRESHOLD) return;
		if (!hasOlder || loadingOlderRef.current) return;
		loadingOlderRef.current = true;
		loadOlderRef.current();
	};

	// A short transcript can leave the viewport with no scroll range, so `onScroll` alone would
	// never request the next page. Keep filling until the list is scrollable or history ends.
	useEffect(() => {
		if (!hasOlder || loadingOlder) return;
		const viewport = viewportRef.current;
		if (viewport === null) return;
		if (viewport.scrollHeight <= viewport.clientHeight + LOAD_OLDER_THRESHOLD) {
			loadingOlderRef.current = true;
			loadOlderRef.current();
		}
	}, [hasOlder, loadingOlder, totalCount]);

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

	const empty = rows.length === 0 && !showWorkingHeader;
	return (
		<div className="relative h-full min-h-0">
			<MessageScroller
				label={m.tab_chats()}
				followOutput
				smooth
				className="h-full min-h-0"
				viewportClassName="h-full"
				contentClassName="mx-auto w-full max-w-4xl px-3 sm:px-5"
				viewportRef={viewportRef}
				viewportProps={{ onScroll: requestOlder }}
			>
				{empty ? (
					<div className="mx-auto flex max-w-sm flex-col items-center px-6 py-16 text-center">
						<div className="grid size-9 place-items-center rounded-xl bg-muted text-muted-foreground">
							<StickyNote className="size-4" />
						</div>
						<p className="mt-2.5 text-[12.5px] font-medium">{m.messages_empty()}</p>
					</div>
				) : (
					<div className="relative w-full" style={{ height: `${virtualizer.getTotalSize()}px` }}>
						{virtualizer.getVirtualItems().map((virtualItem) => {
							const row = rows[virtualItem.index];
							const previous = rows[virtualItem.index - 1];
							return (
								<div
									key={virtualItem.key}
									data-index={virtualItem.index}
									ref={virtualizer.measureElement}
									className="absolute top-0 left-0 w-full"
									style={{ transform: `translateY(${virtualItem.start}px)` }}
								>
									{row === undefined ? (
										<WorkingHeader now={now} phase={phase} />
									) : (
										<UiMessageRow
											active={row.active}
											grouped={
												previous !== undefined &&
												previous.message.role === row.message.role &&
												sameSender(previous.message, row.message)
											}
											markdown={markdown}
											message={row.message}
											now={now}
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
					className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center"
				>
					<span className="rounded-full border border-border bg-card/90 px-2.5 py-0.5 text-[10px] text-muted-foreground shadow-sm backdrop-blur">
						{m.loading()}
					</span>
				</div>
			) : null}
		</div>
	);
}
