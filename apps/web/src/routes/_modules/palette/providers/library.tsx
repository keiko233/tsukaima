"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { AlertCircle, Film, Image as ImageIcon, Music2, FileText } from "lucide-react";
import { useMemo } from "react";
import type { MediaItemSummary } from "@tsukaima/contracts";
import type { PaletteItem } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import {
	mediaDisplayTitle,
	mediaKindLabel,
} from "../../../(library)/_modules/media-helpers";
import { formatTimestamp } from "../../lib/format";
import type { PaletteGroupResult } from "./types";

function kindIcon(kind: MediaItemSummary["kind"]) {
	switch (kind) {
		case "video":
			return <Film aria-hidden="true" />;
		case "audio":
			return <Music2 aria-hidden="true" />;
		case "file":
			return <FileText aria-hidden="true" />;
		default:
			return <ImageIcon aria-hidden="true" />;
	}
}

export function buildLibraryPaletteItems(options: {
	readonly items: readonly MediaItemSummary[];
	readonly isError: boolean;
	readonly disconnected: boolean;
	readonly onOpen: (mediaId: string) => void;
	readonly onToggleFavorite: (item: MediaItemSummary) => void;
	readonly onRetry: () => void;
}): PaletteItem[] {
	if (options.isError) {
		return [
			{
				id: "library:error",
				group: "library",
				icon: <AlertCircle aria-hidden="true" />,
				title: m.shell_palette_group_failed(),
				detail: m.shell_palette_retry(),
				matched: true,
				keepOpen: true,
				run: options.onRetry,
			},
		];
	}

	return options.items.slice(0, 5).map((item) => ({
		id: `library:media:${item.id}`,
		group: "library",
		icon: kindIcon(item.kind),
		title: mediaDisplayTitle(item),
		detail: `${mediaKindLabel(item.kind)} · ${formatTimestamp(item.createdAt)}`,
		matched: true,
		actions: [
			{
				id: `library:media:${item.id}:open`,
				label: m.shell_palette_action_open(),
				run: () => options.onOpen(item.id),
			},
			{
				id: `library:media:${item.id}:favorite`,
				label: item.favorite
					? m.library_media_action_unfavorite()
					: m.library_media_action_favorite(),
				disabled: options.disconnected,
				run: () => options.onToggleFavorite(item),
			},
		],
		run: () => options.onOpen(item.id),
	}));
}

export function useLibraryPaletteProvider(
	debouncedQuery: string,
	enabled: boolean,
): PaletteGroupResult {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();
	const trimmed = debouncedQuery.trim();
	const active = enabled && trimmed.length > 0;

	const query = useQuery({
		...orpc.admin.media.list.queryOptions({
			input: { limit: 5, query: trimmed },
		}),
		enabled: active,
	});

	const setFavorite = useMutation(
		orpc.admin.media.setFavorite.mutationOptions({
			onError: (error) =>
				toast.error(m.library_media_favorite_failed(), { description: errorMessage(error) }),
			onSuccess: async (_data, vars) => {
				toast.success(
					vars.favorite
						? m.library_media_favorite_added()
						: m.library_media_favorite_removed(),
				);
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: orpc.admin.media.list.key() }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.media.facets.key() }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.media.get.key() }),
				]);
			},
		}),
	);

	const items = useMemo<PaletteItem[]>(() => {
		if (!active) return [];
		return buildLibraryPaletteItems({
			items: query.data?.items ?? [],
			isError: query.isError,
			disconnected,
			onOpen: (mediaId) =>
				void navigate({ params: { mediaId }, to: "/library/media/$mediaId" }),
			onToggleFavorite: (item) =>
				setFavorite.mutate({ favorite: !item.favorite, mediaId: item.id }),
			onRetry: () => void query.refetch(),
		});
	}, [active, disconnected, navigate, query, setFavorite]);

	return { items, loading: active && query.isFetching };
}
