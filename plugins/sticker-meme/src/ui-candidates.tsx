"use client";

import {
	Button,
	ConfirmDialog,
	EmptyState,
	ErrorState,
	Spinner,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { RefreshCw } from "lucide-react";
import pLimit from "p-limit";
import { useCallback, useEffect, useRef, useState } from "react";
import { StickerMediaPreview } from "./ui-inspector.tsx";
import { emitStickerDataChanged, type ItemRow, type PreviewRow, rpcName } from "./ui-types.ts";

function CandidateCard(props: {
	readonly candidate: ItemRow;
	readonly onChanged: () => Promise<void>;
	readonly preview: string | undefined;
	readonly previewFailed: boolean;
}) {
	const { candidate, onChanged, preview, previewFailed } = props;
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [busy, setBusy] = useState(false);
	const [rejectOpen, setRejectOpen] = useState(false);
	const [deleteOpen, setDeleteOpen] = useState(false);

	const review = async (action: "approve" | "delete" | "reject"): Promise<void> => {
		setBusy(true);
		try {
			await rpc.call(rpcName("candidates.review"), { action, id: candidate.id });
			toast.success(t.t("review_success"));
			emitStickerDataChanged();
			await onChanged();
		} catch (error) {
			toast.error(t.t("review_failed"), String(error));
			throw error;
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3">
			<div className="flex h-32 items-center justify-center overflow-hidden rounded-lg bg-sunk p-2">
				<StickerMediaPreview
					dataBase64={preview}
					failed={previewFailed}
					item={candidate}
					size="sm"
				/>
			</div>
			<div className="min-w-0 flex-1 space-y-1">
				<div className="truncate text-sm font-medium text-ink">{candidate.name}</div>
				{candidate.description.length > 0 ? (
					<div className="line-clamp-2 text-xs text-muted-foreground">
						{candidate.description}
					</div>
				) : null}
				{candidate.sourceConversationId !== null ? (
					<div className="truncate font-mono text-xs text-muted-foreground">
						{t.t("candidate_source")}: {candidate.sourceConversationId}
					</div>
				) : null}
			</div>
			<div className="flex flex-wrap gap-1.5 border-t border-border pt-2.5">
				<Button
					disabled={busy}
					size="sm"
					variant="primary"
					onClick={() => void review("approve")}
				>
					{t.t("approve")}
				</Button>
				<Button
					disabled={busy}
					size="sm"
					variant="secondary"
					onClick={() => setRejectOpen(true)}
				>
					{t.t("reject")}
				</Button>
				<Button
					disabled={busy}
					size="sm"
					variant="ghost"
					onClick={() => setDeleteOpen(true)}
				>
					{t.t("delete")}
				</Button>
			</div>

			<ConfirmDialog
				open={rejectOpen}
				onOpenChange={setRejectOpen}
				title={t.t("reject_confirm_title", { name: candidate.name })}
				description={t.t("reject_confirm_body")}
				confirmLabel={t.t("reject")}
				onConfirm={() => review("reject")}
			/>

			<ConfirmDialog
				open={deleteOpen}
				onOpenChange={setDeleteOpen}
				title={t.t("candidate_delete_title", { name: candidate.name })}
				description={t.t("candidate_delete_body")}
				confirmLabel={t.t("delete")}
				onConfirm={() => review("delete")}
			/>
		</div>
	);
}

export function StickerCandidatesPanel() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [candidates, setCandidates] = useState<readonly ItemRow[]>([]);
	const [previews, setPreviews] = useState<Record<string, string>>({});
	const [previewErrors, setPreviewErrors] = useState<Record<string, boolean>>({});
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const loadingPreviewsRef = useRef(new Set<string>());

	const refresh = useCallback(async () => {
		setLoading(true);
		setLoadError(null);
		try {
			const result = await rpc.call<{ items: readonly ItemRow[] }>(rpcName("candidates.list"));
			setCandidates(result.items ?? []);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			setLoadError(msg);
			toast.error(t.t("load_failed"), msg);
		} finally {
			setLoading(false);
		}
	}, [rpc, t, toast]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	useEffect(() => {
		const pending = candidates.filter(
			(item) =>
				item.mediaId.length > 0 &&
				previews[item.id] === undefined &&
				!loadingPreviewsRef.current.has(item.id),
		);
		if (pending.length === 0) return;
		const limit = pLimit(4);
		void (async () => {
			const loaded: Record<string, string> = {};
			const failed: Record<string, boolean> = {};
			await Promise.all(
				pending.map(async (item) => {
					loadingPreviewsRef.current.add(item.id);
					try {
						const preview = await limit(() =>
							rpc.call<PreviewRow>(rpcName("preview"), { itemId: item.id }),
						);
						loaded[item.id] = preview.dataBase64;
						failed[item.id] = false;
					} catch {
						failed[item.id] = true;
					} finally {
						loadingPreviewsRef.current.delete(item.id);
					}
				}),
			);
			if (Object.keys(loaded).length > 0) {
				setPreviews((current) => ({ ...current, ...loaded }));
			}
			if (Object.keys(failed).length > 0) {
				setPreviewErrors((current) => ({ ...current, ...failed }));
			}
		})();
	}, [candidates, previews, rpc]);

	return (
		<div className="flex flex-col gap-4 px-4 py-5 sm:px-6">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className="text-sm text-muted-foreground">{t.t("candidates_description")}</p>
				<Button
					disabled={loading}
					leadingIcon={<RefreshCw aria-hidden="true" />}
					loading={loading}
					size="sm"
					variant="secondary"
					onClick={() => void refresh()}
				>
					{t.t("refresh")}
				</Button>
			</div>

			{loadError !== null && candidates.length === 0 ? (
				<ErrorState
					variant="block"
					title={t.t("load_failed")}
					description={loadError}
					labels={{ retry: t.t("retry") }}
					onRetry={() => void refresh()}
				/>
			) : loading && candidates.length === 0 ? (
				<div className="flex items-center justify-center py-12">
					<Spinner size={16} showLabel label={t.t("loading_library")} />
				</div>
			) : candidates.length === 0 ? (
				<EmptyState title={t.t("candidates_empty")} />
			) : (
				<div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
					{candidates.map((candidate) => (
						<CandidateCard
							key={candidate.id}
							candidate={candidate}
							preview={previews[candidate.id]}
							previewFailed={previewErrors[candidate.id] === true}
							onChanged={refresh}
						/>
					))}
				</div>
			)}
		</div>
	);
}
