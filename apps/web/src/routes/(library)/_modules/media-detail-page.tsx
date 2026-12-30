"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
	ChevronLeft,
	ChevronRight,
	Download,
	FileText,
	ImageOff,
	Music2,
	Star,
	Trash2,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { MediaItemSummary } from "@tsukaima/contracts";
import {
	Button,
	EmptyState,
	ErrorState,
	IconButton,
	PageHeader,
	Skeleton,
	type PageHeaderAction,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { Inspector, useInspectorToggle } from "../../_modules/shell/inspector-frame";
import { downloadMediaItem, useMediaDetailQuery } from "./media-data";
import { MediaDeleteFlow } from "./media-delete-dialog";
import { MediaDetailInspectorBody } from "./media-detail-inspector";
import { formatBytes, MEDIA_PAGE_SIZE, mediaContentUrl, mediaDisplayTitle } from "./media-helpers";
import { MediaSendDialog } from "./media-send-dialog";

export function MediaDetailPage({ mediaId }: { readonly mediaId: string }) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();
	const compact = useMediaQuery("(max-width: 767px)");
	const inspectorToggle = useInspectorToggle();
	const [deleteOpen, setDeleteOpen] = useState(false);
	const [sendOpen, setSendOpen] = useState(false);
	const [broken, setBroken] = useState(false);

	useEffect(() => {
		setBroken(false);
	}, [mediaId]);

	const detailQuery = useMediaDetailQuery(mediaId);
	const chatsQuery = useQuery(orpc.admin.chats.list.queryOptions({ input: { status: "active" } }));

	const cachedIds = useMemo(() => {
		const queries = queryClient.getQueriesData<{
			readonly pages?: readonly { readonly items: readonly MediaItemSummary[] }[];
		}>({ queryKey: [...orpc.admin.media.list.key(), "infinite"] });
		const seen = new Set<string>();
		const ordered: string[] = [];
		for (const [, data] of queries) {
			for (const page of data?.pages ?? []) {
				for (const item of page.items) {
					if (!seen.has(item.id)) {
						seen.add(item.id);
						ordered.push(item.id);
					}
				}
			}
		}
		return ordered;
	}, [queryClient, mediaId]);

	const fallbackListQuery = useQuery({
		...orpc.admin.media.list.queryOptions({ input: { limit: MEDIA_PAGE_SIZE } }),
		enabled: !cachedIds.includes(mediaId),
	});

	const loadedIds = useMemo(() => {
		if (cachedIds.includes(mediaId)) return cachedIds;
		const fallbackIds = fallbackListQuery.data?.items.map((item) => item.id) ?? [];
		return fallbackIds.length > 0 ? fallbackIds : cachedIds;
	}, [cachedIds, fallbackListQuery.data, mediaId]);

	const currentIndex = loadedIds.indexOf(mediaId);
	const prevId = currentIndex > 0 ? loadedIds[currentIndex - 1] : undefined;
	const nextId =
		currentIndex >= 0 && currentIndex < loadedIds.length - 1
			? loadedIds[currentIndex + 1]
			: undefined;

	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.ctrlKey || event.metaKey || event.altKey) return;
			const target = event.target as HTMLElement | null;
			if (
				target &&
				(target.tagName === "INPUT" ||
					target.tagName === "TEXTAREA" ||
					target.isContentEditable)
			) {
				return;
			}
			// ui-drift-allow F-DR-06: querying open overlay roles for keyboard guard, not declaring roles
			if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]') !== null) {
				return;
			}
			if (event.key === "ArrowLeft" && prevId) {
				event.preventDefault();
				void navigate({ params: { mediaId: prevId }, to: "/library/media/$mediaId" });
			} else if (event.key === "ArrowRight" && nextId) {
				event.preventDefault();
				void navigate({ params: { mediaId: nextId }, to: "/library/media/$mediaId" });
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [navigate, nextId, prevId]);

	const chatTitleBySessionId = useMemo(() => {
		const map = new Map<string, string>();
		for (const chat of chatsQuery.data ?? []) {
			for (const session of chat.sessions) map.set(session.id, chat.title);
		}
		return map;
	}, [chatsQuery.data]);

	const setFavoriteMutation = useMutation(orpc.admin.media.setFavorite.mutationOptions());

	const invalidateMedia = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.media.get.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.media.list.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.media.facets.key() }),
		]);

	const toggleFavorite = async () => {
		const detail = detailQuery.data;
		if (!detail || disconnected) return;
		const nextFav = !detail.favorite;
		try {
			await setFavoriteMutation.mutateAsync({ favorite: nextFav, mediaId: detail.id });
			await invalidateMedia();
			toast.show({
				title: nextFav ? m.library_media_favorite_added() : m.library_media_favorite_removed(),
				undo: async () => {
					await setFavoriteMutation.mutateAsync({ favorite: detail.favorite, mediaId: detail.id });
					await invalidateMedia();
				},
			});
		} catch (error) {
			toast.error(m.library_media_favorite_failed(), { description: errorMessage(error) });
		}
	};

	const copyPrompt = async (prompt: string) => {
		try {
			await navigator.clipboard.writeText(prompt);
			toast.success(m.library_media_detail_copied());
		} catch {
			// Ignore clipboard failures in restricted contexts.
		}
	};

	const goBack = () => void navigate({ to: "/library/media" });

	if (detailQuery.isPending) {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
				<PageHeader
					title={m.library_title()}
					back={{ label: m.library_media_detail_back(), onBack: goBack }}
				/>
				<div className="flex-1 p-6">
					<Skeleton variant="form" count={4} label={m.library_media_loading()} />
				</div>
			</div>
		);
	}

	if (detailQuery.isError) {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
				<PageHeader
					title={m.library_title()}
					back={{ label: m.library_media_detail_back(), onBack: goBack }}
				/>
				<div className="flex-1 p-6">
					<ErrorState
						variant="block"
						title={m.library_media_error_title()}
						description={errorMessage(detailQuery.error)}
						onRetry={() => void detailQuery.refetch()}
					/>
				</div>
			</div>
		);
	}

	const detail = detailQuery.data;
	if (detail === null) {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
				<PageHeader
					title={m.library_media_detail_not_found_title()}
					back={{ label: m.library_media_detail_back(), onBack: goBack }}
				/>
				<div className="flex-1 p-6">
					<EmptyState
						icon={<ImageOff aria-hidden="true" />}
						title={m.library_media_detail_not_found_title()}
						description={m.library_media_detail_not_found_body()}
						action={
							<Button render={<Link to="/library/media" />} variant="secondary">
								{m.library_media_detail_back()}
							</Button>
						}
					/>
				</div>
			</div>
		);
	}

	const title = mediaDisplayTitle(detail);
	const metaParts: string[] = [formatDateTime(detail.createdAt)];
	if (currentIndex >= 0 && loadedIds.length > 0) {
		metaParts.push(
			m.library_media_detail_position({ index: currentIndex + 1, total: loadedIds.length }),
		);
	}

	const actions: PageHeaderAction[] = [
		{
			id: "favorite",
			label: detail.favorite
				? m.library_media_action_unfavorite()
				: m.library_media_action_favorite(),
			icon: <Star aria-hidden="true" className={detail.favorite ? "fill-current" : undefined} />,
			pressed: detail.favorite,
			disabled: disconnected || setFavoriteMutation.isPending,
			onSelect: () => void toggleFavorite(),
		},
		inspectorToggle,
		{
			id: "delete",
			label: m.library_media_action_delete(),
			icon: <Trash2 aria-hidden="true" />,
			destructive: true,
			overflow: true,
			disabled: disconnected,
			onSelect: () => setDeleteOpen(true),
		},
	];

	const goPrev = () => {
		if (prevId) {
			void navigate({ params: { mediaId: prevId }, to: "/library/media/$mediaId" });
		}
	};

	const goNext = () => {
		if (nextId) {
			void navigate({ params: { mediaId: nextId }, to: "/library/media/$mediaId" });
		}
	};

	return (
		<div className="flex h-full min-h-0 flex-1 bg-background">
			<div className="flex min-w-0 flex-1 flex-col">
				<PageHeader
					title={title}
					meta={metaParts}
					back={{ label: m.library_media_detail_back(), onBack: goBack }}
					{...(compact
						? {}
						: {
								extra: (
									<div className="flex items-center gap-1 touch:gap-2">
										<IconButton
											label={m.library_media_detail_prev()}
											icon={<ChevronLeft aria-hidden="true" />}
											disabled={prevId === undefined}
											onClick={goPrev}
										/>
										<IconButton
											label={m.library_media_detail_next()}
											icon={<ChevronRight aria-hidden="true" />}
											disabled={nextId === undefined}
											onClick={goNext}
										/>
									</div>
								),
							})}
					actions={actions}
				/>

				<div className="relative flex min-h-0 flex-1 items-center justify-center overflow-x-hidden overflow-y-auto p-4 sm:p-6">
					{compact && (prevId !== undefined || nextId !== undefined) ? (
						<>
							<IconButton
								label={m.library_media_detail_prev()}
								icon={<ChevronLeft aria-hidden="true" />}
								disabled={prevId === undefined}
								onClick={goPrev}
								className="absolute start-2 top-1/2 z-10 -translate-y-1/2 rounded-full border border-border bg-card shadow-raised"
							/>
							<IconButton
								label={m.library_media_detail_next()}
								icon={<ChevronRight aria-hidden="true" />}
								disabled={nextId === undefined}
								onClick={goNext}
								className="absolute end-2 top-1/2 z-10 -translate-y-1/2 rounded-full border border-border bg-card shadow-raised"
							/>
						</>
					) : null}
					<div className="flex w-full max-w-wide flex-col items-center justify-center gap-4">
						{broken ? (
							<EmptyState icon={<ImageOff aria-hidden="true" />} title={m.library_media_broken()} />
						) : detail.kind === "image" || detail.kind === "sticker" ? (
							<img
								src={mediaContentUrl(detail.id)}
								alt={title}
								onError={() => setBroken(true)}
								className="max-h-[calc(100dvh-12rem)] w-auto max-w-full rounded-lg border border-border bg-sunk object-contain"
							/>
						) : detail.kind === "video" ? (
							<video
								src={mediaContentUrl(detail.id)}
								controls
								preload="metadata"
								onError={() => setBroken(true)}
								className="max-h-[calc(100dvh-12rem)] w-full rounded-lg border border-border bg-sunk"
							/>
						) : detail.kind === "audio" ? (
							<div className="flex w-full max-w-md flex-col items-center gap-4 rounded-xl border border-border bg-card p-6">
								<Music2 aria-hidden="true" className="size-10 text-muted-foreground" />
								<audio src={mediaContentUrl(detail.id)} controls className="w-full" />
							</div>
						) : (
							<div className="flex w-full max-w-md flex-col items-center gap-3 rounded-xl border border-border bg-card p-6 text-center">
								<FileText aria-hidden="true" className="size-10 text-muted-foreground" />
								<p className="font-mono text-xs text-muted-foreground">{detail.mimeType}</p>
								<p className="text-sm text-ink-soft tabular-nums">{formatBytes(detail.sizeBytes)}</p>
								<Button
									variant="secondary"
									leadingIcon={<Download aria-hidden="true" />}
									onClick={() => downloadMediaItem(detail.id)}
								>
									{m.library_media_action_download()}
								</Button>
							</div>
						)}
					</div>
				</div>
			</div>

			<Inspector destinationId="library" title={m.library_media_detail_inspector_title()}>
				<MediaDetailInspectorBody
					detail={detail}
					chatTitleBySessionId={chatTitleBySessionId}
					disconnected={disconnected}
					onCopyPrompt={(prompt) => void copyPrompt(prompt)}
					onSend={() => setSendOpen(true)}
				/>
			</Inspector>

			<MediaDeleteFlow
				mediaIds={[detail.id]}
				open={deleteOpen}
				onOpenChange={setDeleteOpen}
				onDeleted={() => void navigate({ replace: true, to: "/library/media" })}
			/>

			<MediaSendDialog items={[detail]} open={sendOpen} onOpenChange={setSendOpen} />
		</div>
	);
}
