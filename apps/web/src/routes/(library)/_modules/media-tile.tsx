"use client";

import { Check, FileText, ImageOff, Music2, Play, Star } from "lucide-react";
import { useRef, useState, type MouseEvent } from "react";
import type { MediaItemSummary } from "@tsukaima/contracts";
import { Checkbox } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../_modules/lib/format";
import {
	formatDurationCompact,
	mediaContentUrl,
	mediaDisplayTitle,
	mediaSourceLabel,
} from "./media-helpers";

export function MediaTile({
	item,
	selected,
	selecting,
	compact = false,
	chatTitle,
	onOpen,
	onToggleSelect,
}: {
	readonly item: MediaItemSummary;
	readonly selected: boolean;
	readonly selecting: boolean;
	readonly compact?: boolean;
	readonly chatTitle?: string;
	readonly onOpen: () => void;
	readonly onToggleSelect: (shiftKey: boolean) => void;
}) {
	const [broken, setBroken] = useState(false);
	const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const longPressTriggeredRef = useRef(false);

	const title = mediaDisplayTitle(item);
	const duration = formatDurationCompact(item.durationMs);
	const sourceText = chatTitle ?? mediaSourceLabel(item.source);
	const timeText = formatTimestamp(item.createdAt);

	const clearLongPress = () => {
		if (longPressTimerRef.current !== null) {
			clearTimeout(longPressTimerRef.current);
			longPressTimerRef.current = null;
		}
	};

	const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
		if (longPressTriggeredRef.current) {
			longPressTriggeredRef.current = false;
			return;
		}
		if (event.shiftKey || selecting) {
			event.preventDefault();
			onToggleSelect(event.shiftKey);
			return;
		}
		onOpen();
	};

	return (
		<article
			className={cn(
				"group relative flex min-w-0 flex-col gap-1.5",
			)}
		>
			<div
				className={cn(
					"relative aspect-[4/3] w-full overflow-hidden rounded-lg border bg-sunk transition-colors duration-120",
					selected ? "border-accent-ink ring-2 ring-accent-ink" : "border-border",
				)}
			>
				<button
					type="button"
					onClick={handleClick}
					onKeyDown={(event) => {
						if (event.key === " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
							event.preventDefault();
							onToggleSelect(event.shiftKey);
						}
					}}
					onPointerDown={(event) => {
						if (event.pointerType !== "touch") return;
						longPressTriggeredRef.current = false;
						clearLongPress();
						longPressTimerRef.current = setTimeout(() => {
							longPressTriggeredRef.current = true;
							onToggleSelect(false);
						}, 450);
					}}
					onPointerUp={clearLongPress}
					onPointerCancel={clearLongPress}
					onPointerLeave={clearLongPress}
					aria-label={title}
					className="flex size-full items-center justify-center focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
				>
					{broken ? (
						<div className="flex flex-col items-center gap-1 text-muted-foreground">
							<ImageOff aria-hidden="true" className="size-6" />
							<span className="sr-only">{m.library_media_broken()}</span>
						</div>
					) : item.kind === "image" || item.kind === "sticker" ? (
						<img
							src={mediaContentUrl(item.id)}
							alt={title}
							loading="lazy"
							decoding="async"
							onError={() => setBroken(true)}
							className="size-full object-cover"
						/>
					) : item.kind === "video" ? (
						<video
							src={mediaContentUrl(item.id)}
							preload="metadata"
							muted
							playsInline
							onError={() => setBroken(true)}
							className="size-full object-cover"
						/>
					) : item.kind === "audio" ? (
						<Music2 aria-hidden="true" className="size-8 text-muted-foreground" />
					) : (
						<FileText aria-hidden="true" className="size-8 text-muted-foreground" />
					)}
				</button>

				<div
					className={cn(
						"absolute top-2 left-2 z-10 flex items-center justify-center rounded-md border border-border bg-card p-1 shadow-raised transition-opacity duration-120",
						selected || selecting
							? "opacity-100"
							: "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 touch:opacity-0",
					)}
				>
					{selected ? (
						<button
							type="button"
							aria-label={m.library_media_select_item({ name: title })}
							aria-pressed="true"
							onClick={(event) => {
								event.stopPropagation();
								onToggleSelect(event.shiftKey);
							}}
							className="flex size-4 items-center justify-center rounded-sm bg-accent-ink text-background focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
						>
							<Check aria-hidden="true" className="size-3" />
						</button>
					) : (
						<Checkbox
							checked={false}
							onCheckedChange={() => onToggleSelect(false)}
							aria-label={m.library_media_select_item({ name: title })}
						/>
					)}
				</div>

				{item.favorite ? (
					<span
						aria-label={m.library_media_favorite_badge()}
						className="pointer-events-none absolute top-2 right-2 inline-flex size-6 items-center justify-center rounded-full bg-card text-warning shadow-raised"
					>
						<Star aria-hidden="true" className="size-3.5 fill-current" />
					</span>
				) : null}

				{duration !== null ? (
					<span className="pointer-events-none absolute bottom-2 left-2 inline-flex items-center gap-1 rounded-sm bg-primary px-1.5 py-0.5 text-xs font-medium text-primary-foreground tabular-nums">
						{item.kind === "video" ? (
							<Play aria-hidden="true" className="size-3 fill-current" />
						) : (
							<Music2 aria-hidden="true" className="size-3" />
						)}
						<span>{duration}</span>
					</span>
				) : null}
			</div>

			{compact ? null : (
				<div className="flex min-w-0 flex-col px-0.5">
					<button
						type="button"
						onClick={onOpen}
						className="truncate text-left text-sm font-medium text-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
					>
						{title}
					</button>
					<span className="truncate text-xs text-muted-foreground">
						{sourceText} · {timeText}
					</span>
				</div>
			)}
		</article>
	);
}
