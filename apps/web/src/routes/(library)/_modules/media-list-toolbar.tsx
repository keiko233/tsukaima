"use client";

import {
	Film,
	Image as ImageIcon,
	Music2,
	FileText,
} from "lucide-react";
import { useMemo } from "react";
import type { MediaLibraryKind, MediaOriginKind } from "@tsukaima/contracts";
import {
	Chip,
	SegmentedControl,
	Select,
	SelectContent,
	SelectItem,
	SelectSearch,
	SelectTrigger,
	SelectValue,
	Toolbar,
	ToolbarDivider,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { MEDIA_ORIGINS, mediaOriginLabel, type MediaSearch } from "./media-helpers";

const KIND_CHIPS: readonly {
	readonly icon?: typeof ImageIcon;
	readonly kind?: MediaLibraryKind;
	readonly label: () => string;
}[] = [
	{ label: () => m.library_media_filter_all() },
	{ icon: ImageIcon, kind: "image", label: () => m.library_media_filter_image() },
	{ icon: Film, kind: "video", label: () => m.library_media_filter_video() },
	{ icon: Music2, kind: "audio", label: () => m.library_media_filter_audio() },
	{ icon: FileText, kind: "file", label: () => m.library_media_filter_file() },
];

export function MediaCompactHeaderFilters({
	search,
	onUpdateSearch,
	onOpenStickers,
	onOpenMemories,
}: {
	readonly search: MediaSearch;
	readonly onUpdateSearch: (patch: Partial<MediaSearch>) => void;
	readonly onOpenStickers: () => void;
	readonly onOpenMemories: () => void;
}) {
	return (
		<div className="flex flex-col gap-2 border-b border-border px-4 py-2.5">
			<SegmentedControl<"media" | "memories">
				value="media"
				fullWidth
				aria-label={m.library_title()}
				onValueChange={(next) => {
					if (next === "memories") onOpenMemories();
				}}
				options={[
					{ value: "media", label: m.library_media_compact_segment_media() },
					{ value: "memories", label: m.library_media_compact_segment_memories() },
				]}
			/>
			<div
				role="group"
				aria-label={m.library_media_filter_label()}
				className="flex items-center gap-2 overflow-x-auto pb-0.5"
			>
				<Chip
					selected={search.kind === undefined && search.origin === undefined}
					onSelectedChange={() => onUpdateSearch({ kind: undefined, origin: undefined })}
				>
					{m.library_media_filter_all()}
				</Chip>
				<Chip
					selected={search.kind === "image" && search.origin === undefined}
					onSelectedChange={() => onUpdateSearch({ kind: "image", origin: undefined })}
				>
					{m.library_media_filter_image()}
				</Chip>
				<Chip
					selected={search.kind === "video" && search.origin === undefined}
					onSelectedChange={() => onUpdateSearch({ kind: "video", origin: undefined })}
				>
					{m.library_media_filter_video()}
				</Chip>
				<Chip
					selected={search.kind === "audio" && search.origin === undefined}
					onSelectedChange={() => onUpdateSearch({ kind: "audio", origin: undefined })}
				>
					{m.library_media_filter_audio()}
				</Chip>
				<Chip selected={false} onSelectedChange={onOpenStickers}>
					{m.library_media_filter_sticker()}
				</Chip>
				<Chip
					selected={search.origin === "device_screenshot"}
					onSelectedChange={() =>
						onUpdateSearch({ kind: undefined, origin: "device_screenshot" })
					}
				>
					{m.library_media_filter_screenshot()}
				</Chip>
			</div>
		</div>
	);
}

export function MediaDesktopToolbar({
	search,
	chatOptions,
	chatSearch,
	chatTitleBySessionId,
	models,
	onChatSearchChange,
	onUpdateSearch,
}: {
	readonly search: MediaSearch;
	readonly chatOptions: readonly { readonly id: string; readonly label: string }[];
	readonly chatSearch: string;
	readonly chatTitleBySessionId: ReadonlyMap<string, string>;
	readonly models: readonly { readonly model: string; readonly count: number }[];
	readonly onChatSearchChange: (value: string) => void;
	readonly onUpdateSearch: (patch: Partial<MediaSearch>) => void;
}) {
	const showModelSelect = models.length > 0 || search.model !== undefined;
	const showChatSearch = useMemo(
		() => chatOptions.length > 12 || chatSearch.length > 0,
		[chatOptions.length, chatSearch.length],
	);

	return (
		<Toolbar
			label={m.library_media_filter_label()}
			leading={
				<>
					<div
						role="group"
						aria-label={m.library_media_col_kind()}
						className="flex items-center gap-1.5"
					>
						{KIND_CHIPS.map(({ icon: Icon, kind, label }) => (
							<Chip
								key={kind ?? "all"}
								selected={search.kind === kind}
								icon={Icon ? <Icon aria-hidden="true" /> : undefined}
								onSelectedChange={() => onUpdateSearch({ kind })}
							>
								{label()}
							</Chip>
						))}
					</div>

					<ToolbarDivider />

					<Select
						value={search.origin ?? "all"}
						onValueChange={(value) =>
							onUpdateSearch({
								origin: value === "all" ? undefined : (value as MediaOriginKind),
							})
						}
					>
						<SelectTrigger variant="chip" size="sm" aria-label={m.library_media_filter_origin()}>
							<SelectValue>
								{search.origin
									? m.library_media_select_value({
											label: m.library_media_filter_origin(),
											value: mediaOriginLabel(search.origin),
										})
									: m.library_media_filter_origin()}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="all" label={m.library_media_filter_origin_all()}>
								{m.library_media_filter_origin_all()}
							</SelectItem>
							{MEDIA_ORIGINS.map((origin) => (
								<SelectItem key={origin} value={origin} label={mediaOriginLabel(origin)}>
									{mediaOriginLabel(origin)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>

					<Select
						value={search.conversationId ?? "all"}
						onValueChange={(value) =>
							onUpdateSearch({ conversationId: value === "all" ? undefined : value })
						}
					>
						<SelectTrigger variant="chip" size="sm" aria-label={m.library_media_filter_chat()}>
							<SelectValue>
								{search.conversationId
									? m.library_media_select_value({
											label: m.library_media_filter_chat(),
											value:
												chatTitleBySessionId.get(search.conversationId) ?? search.conversationId,
										})
									: m.library_media_filter_chat()}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							{showChatSearch ? (
								<SelectSearch
									value={chatSearch}
									onChange={(event) => onChatSearchChange(event.target.value)}
									placeholder={m.library_media_send_chat_search()}
								/>
							) : null}
							<SelectItem value="all" label={m.library_media_filter_chat_all()}>
								{m.library_media_filter_chat_all()}
							</SelectItem>
							{chatOptions.map((option) => (
								<SelectItem key={option.id} value={option.id} label={option.label}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>

					{showModelSelect ? (
						<Select
							value={search.model ?? "all"}
							onValueChange={(value) =>
								onUpdateSearch({ model: value === "all" ? undefined : value })
							}
						>
							<SelectTrigger variant="chip" size="sm" aria-label={m.library_media_filter_model()}>
								<SelectValue>
									{search.model
										? m.library_media_select_value({
												label: m.library_media_filter_model(),
												value: search.model,
											})
										: m.library_media_filter_model()}
								</SelectValue>
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="all" label={m.library_media_filter_model_all()}>
									{m.library_media_filter_model_all()}
								</SelectItem>
								{models.map((entry) => (
									<SelectItem key={entry.model} value={entry.model} label={entry.model}>
										{entry.model}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					) : null}
				</>
			}
			trailing={<span>{m.library_media_sort_newest()}</span>}
		/>
	);
}
