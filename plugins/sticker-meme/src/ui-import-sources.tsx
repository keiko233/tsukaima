"use client";

import {
	Alert,
	Button,
	EmptyState,
	Field,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Input,
	PluginSection,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { RefreshCw, Upload } from "lucide-react";
import pLimit from "p-limit";
import { useCallback, useEffect, useState } from "react";
import {
	emitStickerDataChanged,
	type ItemRow,
	type PackRow,
	type PreviewRow,
	type QqRecentMediaRow,
	rpcName,
	type UrlImportRow,
} from "./ui-types.ts";

export function StickerUrlImportTab(props: {
	readonly onImported: () => Promise<void>;
	readonly packs: readonly PackRow[];
}) {
	const { onImported, packs } = props;
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [stickerUrl, setStickerUrl] = useState("");
	const [urlPackId, setUrlPackId] = useState("");
	const [urlName, setUrlName] = useState("");
	const [urlKeywords, setUrlKeywords] = useState("");
	const [urlEmotions, setUrlEmotions] = useState("");
	const [importingUrl, setImportingUrl] = useState(false);
	const [urlImportResult, setUrlImportResult] = useState<UrlImportRow | null>(null);
	const [urlImportError, setUrlImportError] = useState<string | null>(null);

	const importFromUrl = async () => {
		setUrlImportResult(null);
		setUrlImportError(null);
		setImportingUrl(true);
		try {
			const report = await rpc.call<UrlImportRow>(rpcName("items.importUrl"), {
				...(urlEmotions.trim().length > 0 ? { emotions: urlEmotions.trim() } : {}),
				...(urlKeywords.trim().length > 0 ? { keywords: urlKeywords.trim() } : {}),
				...(urlName.trim().length > 0 ? { name: urlName.trim() } : {}),
				...(urlPackId.trim().length > 0 ? { packId: urlPackId.trim() } : {}),
				url: stickerUrl.trim(),
			});
			setUrlImportResult(report);
			setStickerUrl("");
			setUrlName("");
			setUrlKeywords("");
			setUrlEmotions("");
			toast.success(
				report.duplicate
					? t.t("url_import_duplicate", { name: report.item.name })
					: t.t("url_import_success", { name: report.item.name, pack: report.pack.name }),
			);
			emitStickerDataChanged();
			await onImported();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			setUrlImportError(message);
			toast.error(t.t("url_import_failed"), message);
		} finally {
			setImportingUrl(false);
		}
	};

	return (
		<PluginSection description={t.t("url_import_hint")} title={t.t("url_import")}>
			<div className="space-y-3">
				<Field label={t.t("url_import_url")}>
					<Input
						aria-label={t.t("url_import_url")}
						placeholder={t.t("url_import_url_placeholder")}
						value={stickerUrl}
						onChange={setStickerUrl}
					/>
				</Field>
				<div className="grid gap-3 sm:grid-cols-2">
					<Field label={t.t("url_import_pack")}>
						<Select value={urlPackId} onValueChange={setUrlPackId}>
							<SelectTrigger aria-label={t.t("url_import_pack")}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: t.t("url_import_pack_default"), value: "" },
								...packs.map((pack) => ({ label: pack.name, value: pack.id })),
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</Field>
					<Field label={t.t("url_import_name")}>
						<Input aria-label={t.t("url_import_name")} value={urlName} onChange={setUrlName} />
					</Field>
					<Field label={t.t("url_import_keywords")}>
						<Input
							aria-label={t.t("url_import_keywords")}
							value={urlKeywords}
							onChange={setUrlKeywords}
						/>
					</Field>
					<Field label={t.t("url_import_emotions")}>
						<Input
							aria-label={t.t("url_import_emotions")}
							value={urlEmotions}
							onChange={setUrlEmotions}
						/>
					</Field>
				</div>
				<Button
					disabled={importingUrl || stickerUrl.trim().length === 0}
					leadingIcon={<Upload />}
					loading={importingUrl}
					size="sm"
					onClick={() => void importFromUrl()}
				>
					{importingUrl ? t.t("url_import_running") : t.t("url_import_run")}
				</Button>
				{urlImportError !== null ? <Alert tone="danger">{urlImportError}</Alert> : null}
				{urlImportResult !== null ? (
					<Alert tone="info">
						{urlImportResult.duplicate
							? t.t("url_import_duplicate", { name: urlImportResult.item.name })
							: t.t("url_import_success", {
									name: urlImportResult.item.name,
									pack: urlImportResult.pack.name,
								})}
					</Alert>
				) : null}
			</div>
		</PluginSection>
	);
}

export function StickerQqStealTab(props: {
	readonly onImported: () => Promise<void>;
	readonly packs: readonly PackRow[];
}) {
	const { onImported, packs } = props;
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [qqMedia, setQqMedia] = useState<readonly QqRecentMediaRow[]>([]);
	const [qqPreviews, setQqPreviews] = useState<Record<string, string>>({});
	const [loadingQqMedia, setLoadingQqMedia] = useState(false);
	const [qqStealPackId, setQqStealPackId] = useState("");
	const [stealingMediaId, setStealingMediaId] = useState<string | null>(null);

	const loadQqMedia = useCallback(async () => {
		setLoadingQqMedia(true);
		try {
			const result = await rpc.call<{ items: readonly QqRecentMediaRow[] }>(
				rpcName("qq.recentMedia"),
				{ limit: 24 },
			);
			const mediaList = result.items ?? [];
			setQqMedia(mediaList);
			const limit = pLimit(4);
			const loaded: Record<string, string> = {};
			await Promise.all(
				mediaList.slice(0, 24).map(async (entry) => {
					try {
						const preview = await limit(() =>
							rpc.call<PreviewRow>(rpcName("preview"), {
								mediaId: entry.mediaId,
								mimeType: entry.mimeType,
							}),
						);
						loaded[entry.mediaId] = preview.dataBase64;
					} catch {
						// Ignore individual preview errors.
					}
				}),
			);
			if (Object.keys(loaded).length > 0) {
				setQqPreviews((current) => ({ ...current, ...loaded }));
			}
		} catch (error) {
			toast.error(t.t("load_failed"), String(error));
		} finally {
			setLoadingQqMedia(false);
		}
	}, [rpc, t, toast]);

	useEffect(() => {
		void loadQqMedia();
	}, [loadQqMedia]);

	const stealFromQq = async (entry: QqRecentMediaRow) => {
		setStealingMediaId(entry.mediaId);
		try {
			const result = await rpc.call<{ duplicate: boolean; item: ItemRow; pack: PackRow }>(
				rpcName("qq.steal"),
				{
					conversationId: entry.conversationId,
					mediaId: entry.mediaId,
					mimeType: entry.mimeType,
					...(entry.previewText ? { name: entry.previewText } : {}),
					...(qqStealPackId.trim().length > 0 ? { packId: qqStealPackId.trim() } : {}),
					...(entry.sha256 ? { sha256: entry.sha256 } : {}),
				},
			);
			toast.success(t.t("qq_steal_success", { name: result.item.name, pack: result.pack.name }));
			emitStickerDataChanged();
			await Promise.all([onImported(), loadQqMedia()]);
		} catch (error) {
			toast.error(t.t("qq_steal_failed"), error instanceof Error ? error.message : String(error));
		} finally {
			setStealingMediaId(null);
		}
	};

	return (
		<PluginSection description={t.t("qq_steal_hint")} title={t.t("qq_steal")}>
			<div className="space-y-3">
				<div className="flex flex-wrap items-end justify-between gap-3">
					<Field label={t.t("url_import_pack")}>
						<Select value={qqStealPackId} onValueChange={setQqStealPackId}>
							<SelectTrigger aria-label={t.t("url_import_pack")} className={"min-w-52"}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: t.t("url_import_pack_default"), value: "" },
								...packs.map((pack) => ({ label: pack.name, value: pack.id })),
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</Field>
					<Button
						disabled={loadingQqMedia}
						leadingIcon={<RefreshCw />}
						loading={loadingQqMedia}
						size="sm"
						variant="secondary"
						onClick={() => void loadQqMedia()}
					>
						{t.t("qq_steal_refresh")}
					</Button>
				</div>
				{qqMedia.length === 0 ? (
					<EmptyState title={t.t("qq_steal_empty")} />
				) : (
					<div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
						{qqMedia.map((entry) => {
							const previewBase64 = qqPreviews[entry.mediaId];
							const isStealing = stealingMediaId === entry.mediaId;
							return (
								<div key={entry.mediaId} className="space-y-1.5 border border-border p-2">
									<div className="flex h-24 items-center justify-center overflow-hidden bg-sunk">
										{previewBase64 !== undefined ? (
											<img
												alt={entry.previewText ?? entry.partType}
												className="max-h-24 max-w-full object-contain"
												src={`data:${entry.mimeType};base64,${previewBase64}`}
											/>
										) : (
											<span className="text-xs text-muted-foreground">{entry.partType}</span>
										)}
									</div>
									<div className="truncate text-xs font-medium">
										{entry.previewText ?? entry.partType}
									</div>
									<div className="truncate text-xs text-muted-foreground">
										{entry.conversationTitle}
									</div>
									<Button
										className="w-full"
										disabled={entry.alreadyInLibrary || stealingMediaId !== null}
										loading={isStealing}
										size="xs"
										variant={entry.alreadyInLibrary ? "ghost" : "secondary"}
										onClick={() => void stealFromQq(entry)}
									>
										{entry.alreadyInLibrary
											? t.t("qq_steal_already")
											: isStealing
												? t.t("qq_steal_stealing")
												: t.t("qq_steal_action")}
									</Button>
								</div>
							);
						})}
					</div>
				)}
			</div>
		</PluginSection>
	);
}
