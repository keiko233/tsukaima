"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button, ConfirmDialog, Dialog, DialogContent } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import {
	formatBytes,
	partitionDeleteResults,
	type PartitionedDeleteResults,
} from "./media-helpers";

/**
 * Two-step delete flow per P-LB-04:
 * 1. Confirm permanent removal of selected ids.
 * 2. Inspect reported results:
 *    - If all deleted, show toast with count and freed bytes.
 *    - If any are referenced only by messages, open a second confirm dialog with allowMessageReferences: true.
 *    - If any are referenced by stickers/avatars/memories/plugins, failed, or not found, list them clearly.
 */
export function MediaDeleteFlow({
	mediaIds,
	open,
	onOpenChange,
	onDeleted,
}: {
	readonly mediaIds: readonly string[];
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly onDeleted?: (deletedIds: readonly string[]) => void;
}) {
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();
	const [messageRefIds, setMessageRefIds] = useState<readonly string[]>([]);
	const [summary, setSummary] = useState<PartitionedDeleteResults | null>(null);
	const [accumulatedDeleted, setAccumulatedDeleted] = useState(0);
	const [accumulatedBytes, setAccumulatedBytes] = useState(0);
	// ConfirmDialog always calls onOpenChange(false) after onConfirm resolves; skip closing when advancing to step 2 or summary.
	const advancingRef = useRef(false);

	useEffect(() => {
		if (!open) {
			setMessageRefIds([]);
			setSummary(null);
			setAccumulatedDeleted(0);
			setAccumulatedBytes(0);
			advancingRef.current = false;
		}
	}, [open]);

	const deleteMutation = useMutation(orpc.admin.media.delete.mutationOptions());

	const invalidateMedia = async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.media.list.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.media.facets.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.media.get.key() }),
		]);
	};

	const handleResponse = async (
		result: Awaited<ReturnType<typeof deleteMutation.mutateAsync>>,
		prevDeleted: number,
		prevBytes: number,
	) => {
		const partitioned = partitionDeleteResults(result);
		const totalDeleted = prevDeleted + partitioned.deletedCount;
		const totalBytes = prevBytes + partitioned.freedBytes;
		const deletedIds = result.results
			.filter((entry) => entry.status === "deleted")
			.map((entry) => entry.mediaId);

		if (totalDeleted > 0) {
			await invalidateMedia();
			onDeleted?.(deletedIds);
		}

		setAccumulatedDeleted(totalDeleted);
		setAccumulatedBytes(totalBytes);

		if (partitioned.messageRefs.length > 0) {
			advancingRef.current = true;
			setMessageRefIds(partitioned.messageRefs.map((entry) => entry.mediaId));
			setSummary(
				partitioned.otherRefs.length > 0 ||
					partitioned.failed.length > 0 ||
					partitioned.notFound.length > 0
					? partitioned
					: null,
			);
			return;
		}

		setMessageRefIds([]);
		const hasKeptOrErrors =
			partitioned.otherRefs.length > 0 ||
			partitioned.failed.length > 0 ||
			partitioned.notFound.length > 0;

		if (totalDeleted > 0 && !hasKeptOrErrors) {
			toast.success(
				m.library_media_delete_success({
					count: totalDeleted,
					size: formatBytes(totalBytes),
				}),
			);
			onOpenChange(false);
			return;
		}

		if (totalDeleted > 0) {
			toast.success(
				m.library_media_delete_success({
					count: totalDeleted,
					size: formatBytes(totalBytes),
				}),
			);
		}
		if (hasKeptOrErrors) {
			advancingRef.current = true;
			setSummary(partitioned);
		} else {
			onOpenChange(false);
		}
	};

	const runInitialDelete = async () => {
		if (disconnected) throw new Error(m.shell_connection_lost_title());
		try {
			const result = await deleteMutation.mutateAsync({ mediaIds: [...mediaIds] });
			await handleResponse(result, 0, 0);
		} catch (error) {
			toast.error(m.library_media_delete_failed(), { description: errorMessage(error) });
			throw error;
		}
	};

	const runForceMessageDelete = async () => {
		if (disconnected) throw new Error(m.shell_connection_lost_title());
		try {
			const result = await deleteMutation.mutateAsync({
				allowMessageReferences: true,
				mediaIds: [...messageRefIds],
			});
			await handleResponse(result, accumulatedDeleted, accumulatedBytes);
		} catch (error) {
			toast.error(m.library_media_delete_failed(), { description: errorMessage(error) });
			throw error;
		}
	};

	const showingFirst = open && messageRefIds.length === 0 && summary === null;
	const showingSecond = open && messageRefIds.length > 0;
	const showingSummary = open && messageRefIds.length === 0 && summary !== null;

	return (
		<>
			<ConfirmDialog
				open={showingFirst}
				onOpenChange={(next) => {
					if (!next) {
						if (advancingRef.current) {
							advancingRef.current = false;
							return;
						}
						onOpenChange(false);
					}
				}}
				title={
					mediaIds.length === 1
						? m.library_media_delete_title_one()
						: m.library_media_delete_title({ count: mediaIds.length })
				}
				description={m.library_media_delete_body()}
				confirmLabel={
					mediaIds.length === 1
						? m.library_media_delete_confirm_one()
						: m.library_media_delete_confirm({ count: mediaIds.length })
				}
				confirmIcon={<Trash2 aria-hidden="true" />}
				loading={deleteMutation.isPending}
				onConfirm={runInitialDelete}
			/>

			<ConfirmDialog
				open={showingSecond}
				onOpenChange={(next) => {
					if (!next) {
						if (advancingRef.current) {
							advancingRef.current = false;
							return;
						}
						if (summary !== null) {
							setMessageRefIds([]);
						} else {
							onOpenChange(false);
						}
					}
				}}
				title={
					messageRefIds.length === 1
						? m.library_media_delete_ref_title_one()
						: m.library_media_delete_ref_title({ count: messageRefIds.length })
				}
				description={m.library_media_delete_ref_body()}
				confirmLabel={m.library_media_delete_ref_confirm()}
				confirmIcon={<Trash2 aria-hidden="true" />}
				loading={deleteMutation.isPending}
				onConfirm={runForceMessageDelete}
			/>

			<Dialog
				open={showingSummary}
				onOpenChange={(next) => {
					if (!next) onOpenChange(false);
				}}
			>
				<DialogContent
					title={m.library_media_delete_result_title()}
					footer={
						<Button variant="primary" onClick={() => onOpenChange(false)}>
							{m.library_media_delete_close()}
						</Button>
					}
				>
					{summary !== null ? (
						<div className="flex flex-col gap-4 text-sm">
							{summary.otherRefs.length > 0 ? (
								<div className="flex flex-col gap-1.5">
									<p className="font-medium text-ink">
										{m.library_media_delete_kept_other({ count: summary.otherRefs.length })}
									</p>
									<ul className="flex flex-col gap-1 font-mono text-xs text-muted-foreground">
										{summary.otherRefs.map((entry) => (
											<li key={entry.mediaId} className="truncate">
												{entry.mediaId}
											</li>
										))}
									</ul>
								</div>
							) : null}
							{summary.failed.length > 0 ? (
								<div className="flex flex-col gap-1.5">
									<p className="font-medium text-destructive">
										{m.library_media_delete_failed_items({ count: summary.failed.length })}
									</p>
									<ul className="flex flex-col gap-1 text-xs text-muted-foreground">
										{summary.failed.map((entry) => (
											<li key={entry.mediaId} className="flex flex-wrap gap-1.5">
												<span className="font-mono text-ink">{entry.mediaId}</span>
												{entry.reason ? <span>— {entry.reason}</span> : null}
											</li>
										))}
									</ul>
								</div>
							) : null}
							{summary.notFound.length > 0 ? (
								<div className="flex flex-col gap-1.5">
									<p className="font-medium text-ink">
										{m.library_media_delete_not_found_items({ count: summary.notFound.length })}
									</p>
									<ul className="flex flex-col gap-1 font-mono text-xs text-muted-foreground">
										{summary.notFound.map((entry) => (
											<li key={entry.mediaId} className="truncate">
												{entry.mediaId}
											</li>
										))}
									</ul>
								</div>
							) : null}
						</div>
					) : null}
				</DialogContent>
			</Dialog>
		</>
	);
}
