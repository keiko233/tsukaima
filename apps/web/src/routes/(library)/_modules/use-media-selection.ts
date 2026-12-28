"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import type { MediaItemSummary } from "@tsukaima/contracts";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";

export function useMediaSelection(items: readonly MediaItemSummary[]) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();
	const [selectedIds, setSelectedIds] = useState<string[]>([]);
	const [selectMode, setSelectMode] = useState(false);
	const lastSelectedIndexRef = useRef<number | null>(null);

	const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
	const selectedItems = useMemo(
		() => items.filter((item) => selectedSet.has(item.id)),
		[items, selectedSet],
	);

	const toggleSelect = useCallback(
		(mediaId: string, index: number, shiftKey: boolean) => {
			setSelectedIds((current) => {
				if (shiftKey && lastSelectedIndexRef.current !== null) {
					const start = Math.min(lastSelectedIndexRef.current, index);
					const end = Math.max(lastSelectedIndexRef.current, index);
					const next = new Set(current);
					for (let i = start; i <= end; i += 1) {
						const row = items[i];
						if (row !== undefined) next.add(row.id);
					}
					return Array.from(next);
				}
				lastSelectedIndexRef.current = index;
				return current.includes(mediaId)
					? current.filter((id) => id !== mediaId)
					: [...current, mediaId];
			});
		},
		[items],
	);

	const clearSelection = useCallback(() => {
		setSelectedIds([]);
		setSelectMode(false);
		lastSelectedIndexRef.current = null;
	}, []);

	const setFavoriteMutation = useMutation(orpc.admin.media.setFavorite.mutationOptions());

	const toggleBulkFavorite = useCallback(async () => {
		if (disconnected || selectedItems.length === 0) return;
		const allFav = selectedItems.every((item) => item.favorite);
		const targetFav = !allFav;
		const previous = selectedItems.map((item) => ({ id: item.id, favorite: item.favorite }));
		const invalidate = async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: orpc.admin.media.list.key() }),
				queryClient.invalidateQueries({ queryKey: orpc.admin.media.facets.key() }),
				queryClient.invalidateQueries({ queryKey: orpc.admin.media.get.key() }),
			]);
		};
		try {
			await Promise.all(
				selectedItems.map((item) =>
					setFavoriteMutation.mutateAsync({ favorite: targetFav, mediaId: item.id }),
				),
			);
			await invalidate();
			toast.show({
				title: targetFav
					? m.library_media_favorite_added()
					: m.library_media_favorite_removed(),
				undo: async () => {
					await Promise.all(
						previous.map((entry) =>
							setFavoriteMutation.mutateAsync({
								favorite: entry.favorite,
								mediaId: entry.id,
							}),
						),
					);
					await invalidate();
				},
			});
		} catch (error) {
			toast.error(m.library_media_favorite_failed(), { description: errorMessage(error) });
		}
	}, [disconnected, queryClient, selectedItems, setFavoriteMutation, toast]);

	return {
		selectedIds,
		selectedSet,
		selectedItems,
		selectMode,
		setSelectMode,
		toggleSelect,
		clearSelection,
		toggleBulkFavorite,
		allSelectedFav: selectedItems.length > 0 && selectedItems.every((item) => item.favorite),
	};
}
