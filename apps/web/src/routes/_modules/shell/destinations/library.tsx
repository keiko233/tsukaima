"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import {
	Brain,
	Clock,
	Images,
	MonitorSmartphone,
	Smile,
	Star,
	Upload,
} from "lucide-react";
import { useRef, type ChangeEvent } from "react";
import { IconButton, ListRow, Meter, SectionLabel, SidebarHeader } from "@tsukaima/ui";
import { client, orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatBytes } from "../../../(library)/_modules/media-helpers";
import type { Destination } from "./types";

const ACTIVE_MEMORY_COUNT_LIMIT = 500;
const PENDING_MEMORY_COUNT_LIMIT = 99;

function formatActiveCount(count: number): string {
	return count >= ACTIVE_MEMORY_COUNT_LIMIT ? `${ACTIVE_MEMORY_COUNT_LIMIT}+` : String(count);
}

function formatPendingCount(count: number): string {
	return count > PENDING_MEMORY_COUNT_LIMIT ? `${PENDING_MEMORY_COUNT_LIMIT}+` : String(count);
}

function LibrarySidebar({ onNavigate }: { onNavigate: () => void }) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();
	const fileInputRef = useRef<HTMLInputElement | null>(null);

	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const search = useRouterState({
		select: (state) =>
			state.location.search as {
				readonly favorite?: boolean | string;
				readonly origin?: string;
				readonly status?: string;
			},
	});

	const facetsQuery = useQuery(orpc.admin.media.facets.queryOptions());
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const stickerPluginEnabled =
		pluginsQuery.data?.some((plugin) => plugin.id === "sticker-meme" && plugin.enabled === 1) ??
		false;

	const stickerPacksQuery = useQuery({
		queryKey: ["library", "sidebar", "sticker-packs"],
		enabled: stickerPluginEnabled,
		queryFn: () =>
			client.admin.plugins.rpc({
				method: "sticker-meme.packs.list",
				pluginId: "sticker-meme",
			}) as Promise<{ readonly packs?: readonly { readonly itemCount?: number }[] }>,
	});

	const activeMemoriesQuery = useQuery(
		orpc.admin.memory.list.queryOptions({
			input: { limit: ACTIVE_MEMORY_COUNT_LIMIT, status: "active" },
		}),
	);
	const pendingMemoriesQuery = useQuery(
		orpc.admin.memory.list.queryOptions({
			input: { limit: PENDING_MEMORY_COUNT_LIMIT + 1, status: "pending" },
		}),
	);

	const uploadMutation = useMutation(
		orpc.admin.media.upload.mutationOptions({
			onError: (error) =>
				toast.error(m.library_upload_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.library_upload_success());
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: orpc.admin.media.list.key() }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.media.facets.key() }),
				]);
			},
		}),
	);

	const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		event.target.value = "";
		if (!file || disconnected) return;
		uploadMutation.mutate({ file });
	};

	const facets = facetsQuery.isError ? undefined : facetsQuery.data;
	const stickerCount =
		stickerPluginEnabled && !stickerPacksQuery.isError && stickerPacksQuery.data
			? (stickerPacksQuery.data.packs ?? []).reduce(
					(sum, pack) => sum + (pack.itemCount ?? 0),
					0,
				)
			: undefined;
	const activeMemoryCount = activeMemoriesQuery.isError ? undefined : activeMemoriesQuery.data?.length;
	const pendingMemoryCount = pendingMemoriesQuery.isError
		? undefined
		: pendingMemoriesQuery.data?.length;

	const isMedia = pathname === "/library/media" || pathname.startsWith("/library/media/");
	const isFavorite = search.favorite === true || search.favorite === "true" || search.favorite === "1";
	const isScreenshot = search.origin === "device_screenshot";
	const isStickers =
		pathname.startsWith("/library/stickers") || pathname.startsWith("/plugins/sticker-meme");
	const isMemories = pathname.startsWith("/library/memories") || pathname.startsWith("/memories");
	const isPendingMemories = search.status === "pending";

	return (
		<nav aria-label={m.shell_nav_library()} className="flex min-h-0 flex-1 flex-col">
			<SidebarHeader
				title={m.library_title()}
				actions={
					<>
						<input
							ref={fileInputRef}
							type="file"
							accept="image/*,audio/*,video/*"
							className="sr-only"
							tabIndex={-1}
							aria-hidden="true"
							onChange={handleFileChange}
						/>
						<IconButton
							label={
								uploadMutation.isPending
									? m.library_sidebar_uploading()
									: m.library_sidebar_upload()
							}
							size="sm"
							icon={<Upload aria-hidden="true" />}
							loading={uploadMutation.isPending}
							disabled={disconnected || uploadMutation.isPending}
							onClick={() => fileInputRef.current?.click()}
						/>
					</>
				}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
				<SectionLabel>{m.library_sidebar_media()}</SectionLabel>
				<ul className="flex flex-col gap-0.5">
					<ListRow
						variant="nav"
						selected={isMedia && !isFavorite && !isScreenshot}
						leading={<Images aria-hidden="true" />}
						title={m.library_sidebar_all_media()}
						{...(facets !== undefined ? { meta: String(facets.totalCount) } : {})}
						render={<Link to="/library/media" search={{}} onClick={onNavigate} />}
					/>
					<ListRow
						variant="nav"
						selected={isMedia && isFavorite}
						leading={<Star aria-hidden="true" />}
						title={m.library_sidebar_favorites()}
						{...(facets !== undefined ? { meta: String(facets.favoriteCount) } : {})}
						render={<Link to="/library/media" search={{ favorite: true }} onClick={onNavigate} />}
					/>
					<ListRow
						variant="nav"
						selected={isStickers}
						leading={<Smile aria-hidden="true" />}
						title={m.library_sidebar_stickers()}
						{...(stickerCount !== undefined ? { meta: String(stickerCount) } : {})}
						render={<Link to="/library/stickers" onClick={onNavigate} />}
					/>
					<ListRow
						variant="nav"
						selected={isMedia && isScreenshot}
						leading={<MonitorSmartphone aria-hidden="true" />}
						title={m.library_sidebar_screenshots()}
						{...(facets !== undefined
							? { meta: String(facets.byOrigin.device_screenshot) }
							: {})}
						render={
							<Link
								to="/library/media"
								search={{ origin: "device_screenshot" }}
								onClick={onNavigate}
							/>
						}
					/>
				</ul>

				<SectionLabel>{m.library_sidebar_memories()}</SectionLabel>
				<ul className="flex flex-col gap-0.5">
					<ListRow
						variant="nav"
						selected={isMemories && !isPendingMemories}
						leading={<Brain aria-hidden="true" />}
						title={m.library_sidebar_all_memories()}
						{...(activeMemoryCount !== undefined
							? { meta: formatActiveCount(activeMemoryCount) }
							: {})}
						render={<Link to="/library/memories" search={{}} onClick={onNavigate} />}
					/>
					<ListRow
						variant="nav"
						selected={isMemories && isPendingMemories}
						leading={<Clock aria-hidden="true" />}
						title={m.library_sidebar_pending_memories()}
						{...(pendingMemoryCount !== undefined && pendingMemoryCount > 0
							? { meta: formatPendingCount(pendingMemoryCount) }
							: {})}
						render={
							<Link
								to="/library/memories"
								search={{ status: "pending" }}
								onClick={onNavigate}
							/>
						}
					/>
				</ul>
			</div>

			{facets !== undefined ? (
				<div className="shrink-0 border-t border-border px-4 py-3">
					<Meter
						label={m.library_sidebar_storage({ size: formatBytes(facets.totalBytes) })}
						size={4}
					/>
				</div>
			) : null}
		</nav>
	);
}

export const libraryDestination: Destination = {
	id: "library",
	icon: Images,
	label: () => m.shell_nav_library(),
	to: { to: "/library" },
	match: (pathname) =>
		pathname === "/library" ||
		pathname.startsWith("/library/") ||
		pathname === "/memories" ||
		pathname.startsWith("/memories/") ||
		pathname === "/plugins/sticker-meme" ||
		pathname.startsWith("/plugins/sticker-meme/"),
	isDetail: (pathname) => pathname !== "/library" && pathname !== "/library/",
	Sidebar: LibrarySidebar,
};
