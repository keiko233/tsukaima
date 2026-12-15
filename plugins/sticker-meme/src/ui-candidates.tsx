"use client";

import {
	Button,
	EmptyState,
	PluginPage,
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

	const review = async (action: "approve" | "delete" | "reject"): Promise<void> => {
		setBusy(true);
		try {
			await rpc.call(rpcName("candidates.review"), { action, id: candidate.id });
			toast.success(t.t("review_success"));
			emitStickerDataChanged();
			await onChanged();
		} catch (error) {
			toast.error(t.t("review_failed"), String(error));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="flex flex-col gap-3 border border-border bg-background p-3">
			<div className="flex h-32 items-center justify-center border border-border/70 bg-muted/25 p-2">
				<StickerMediaPreview
					dataBase64={preview}
					failed={previewFailed}
					item={candidate}
					size="lg"
				/>
			</div>
			<div className="min-w-0 flex-1 space-y-1">
				<div className="truncate text-[13px] font-medium text-foreground">{candidate.name}</div>
				{candidate.description.length > 0 ? (
					<div className="line-clamp-2 text-[11px] text-muted-foreground">
						{candidate.description}
					</div>
				) : null}
				{candidate.sourceConversationId !== null ? (
					<div className="truncate font-mono text-[10px] text-muted-foreground">
						{t.t("candidate_source")}: {candidate.sourceConversationId}
					</div>
				) : null}
			</div>
			<div className="flex flex-wrap gap-1.5 border-t border-border/70 pt-2.5">
				<Button disabled={busy} size="xs" variant="primary" onClick={() => void review("approve")}>
					{t.t("approve")}
				</Button>
				<Button disabled={busy} size="xs" variant="secondary" onClick={() => void review("reject")}>
					{t.t("reject")}
				</Button>
				<Button disabled={busy} size="xs" variant="ghost" onClick={() => void review("delete")}>
					{t.t("delete")}
				</Button>
			</div>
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
	const loadingPreviewsRef = useRef(new Set<string>());

	const refresh = useCallback(async () => {
		setLoading(true);
		try {
			const result = await rpc.call<{ items: readonly ItemRow[] }>(rpcName("candidates.list"));
			setCandidates(result.items ?? []);
		} catch (error) {
			toast.error(t.t("load_failed"), String(error));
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
		<PluginPage
			actions={
				<Button
					disabled={loading}
					leadingIcon={<RefreshCw />}
					loading={loading}
					size="sm"
					variant="secondary"
					onClick={() => void refresh()}
				>
					{t.t("refresh")}
				</Button>
			}
			description={t.t("candidates_description")}
			title={t.t("candidates")}
		>
			{loading && candidates.length === 0 ? (
				<div className="flex items-center border-t border-border py-3">
					<Spinner label={t.t("loading_library")} />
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
		</PluginPage>
	);
}
