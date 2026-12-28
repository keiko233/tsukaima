"use client";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { MediaLibraryKind, MediaOriginKind } from "@tsukaima/contracts";
import { client, orpc } from "@/lib/api";
import { MEDIA_PAGE_SIZE, mediaContentUrl, type MediaSearch } from "./media-helpers";

export interface MediaListQueryParams {
	readonly conversationId?: string;
	readonly favorite?: boolean;
	readonly kind?: MediaLibraryKind;
	readonly model?: string;
	readonly origin?: MediaOriginKind;
	readonly query?: string;
}

export function toMediaListParams(search: MediaSearch): MediaListQueryParams {
	return {
		...(search.conversationId === undefined ? {} : { conversationId: search.conversationId }),
		...(search.favorite === true ? { favorite: true } : {}),
		...(search.kind === undefined ? {} : { kind: search.kind }),
		...(search.model === undefined ? {} : { model: search.model }),
		...(search.origin === undefined ? {} : { origin: search.origin }),
		...(search.q === undefined || search.q.length === 0 ? {} : { query: search.q }),
	};
}

export function useMediaFacetsQuery() {
	return useQuery(orpc.admin.media.facets.queryOptions());
}

export function useMediaListInfiniteQuery(search: MediaSearch) {
	const params = toMediaListParams(search);
	return useInfiniteQuery({
		queryKey: [...orpc.admin.media.list.key(), "infinite", params],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) =>
			client.admin.media.list({
				...params,
				limit: MEDIA_PAGE_SIZE,
				...(pageParam === undefined ? {} : { cursor: pageParam }),
			}),
		getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
	});
}

export function useMediaDetailQuery(mediaId: string) {
	return useQuery(orpc.admin.media.get.queryOptions({ input: { mediaId } }));
}

export function downloadMediaItem(mediaId: string, filename?: string): void {
	const anchor = document.createElement("a");
	anchor.href = mediaContentUrl(mediaId);
	anchor.download = filename ?? mediaId;
	anchor.rel = "noopener";
	document.body.appendChild(anchor);
	anchor.click();
	anchor.remove();
}

export function downloadMediaBatch(mediaIds: readonly string[]): void {
	for (const id of mediaIds) {
		downloadMediaItem(id);
	}
}
