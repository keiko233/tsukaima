"use client";

import { FileText, Film, Music2 } from "lucide-react";
import { useMemo } from "react";
import type { MediaItemSummary } from "@tsukaima/contracts";
import { Table, type TableColumn } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../_modules/lib/format";
import {
	formatBytes,
	mediaContentUrl,
	mediaDisplayTitle,
	mediaKindLabel,
	mediaSourceLabel,
} from "./media-helpers";

export function MediaListTable({
	items,
	chatTitleBySessionId,
	onOpen,
}: {
	readonly items: readonly MediaItemSummary[];
	readonly chatTitleBySessionId: ReadonlyMap<string, string>;
	readonly onOpen: (mediaId: string) => void;
}) {
	const columns = useMemo<readonly TableColumn<MediaItemSummary>[]>(
		() => [
			{
				id: "preview",
				header: m.library_media_col_preview(),
				width: "72px",
				cell: (row) => (
					<div className="flex size-10 items-center justify-center overflow-hidden rounded-md border border-border bg-sunk">
						{row.kind === "image" || row.kind === "sticker" ? (
							<img
								src={mediaContentUrl(row.id)}
								alt=""
								loading="lazy"
								className="size-full object-cover"
							/>
						) : row.kind === "video" ? (
							<Film aria-hidden="true" className="size-4 text-muted-foreground" />
						) : row.kind === "audio" ? (
							<Music2 aria-hidden="true" className="size-4 text-muted-foreground" />
						) : (
							<FileText aria-hidden="true" className="size-4 text-muted-foreground" />
						)}
					</div>
				),
			},
			{
				id: "name",
				header: m.library_media_col_name(),
				cell: (row) => (
					<span className="line-clamp-1 font-medium text-ink">{mediaDisplayTitle(row)}</span>
				),
			},
			{
				id: "kind",
				header: m.library_media_col_kind(),
				cell: (row) => <span className="whitespace-nowrap">{mediaKindLabel(row.kind)}</span>,
			},
			{
				id: "size",
				header: m.library_media_col_size(),
				align: "end",
				cell: (row) => (
					<span className="whitespace-nowrap tabular-nums">{formatBytes(row.sizeBytes)}</span>
				),
			},
			{
				id: "chat",
				header: m.library_media_col_chat(),
				cell: (row) =>
					(row.latestOrigin?.conversationId
						? chatTitleBySessionId.get(row.latestOrigin.conversationId)
						: undefined) ?? mediaSourceLabel(row.source),
			},
			{
				id: "time",
				header: m.library_media_col_time(),
				align: "end",
				cell: (row) => <span className="tabular-nums">{formatTimestamp(row.createdAt)}</span>,
			},
		],
		[chatTitleBySessionId],
	);

	return (
		<Table
			label={m.library_title()}
			columns={columns}
			rows={items}
			rowKey={(row) => row.id}
			onRowActivate={(row) => onOpen(row.id)}
		/>
	);
}
