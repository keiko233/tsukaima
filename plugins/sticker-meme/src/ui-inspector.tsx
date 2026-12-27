"use client";

import {
	Button,
	Switch,
	Field,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Input,
	PreferenceRow,
	ProgressBar,
	Spinner,
	cn,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Save, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import {
	emitStickerDataChanged,
	type ItemRow,
	joinList,
	type JobProgressRow,
	type JobStage,
	type PackRow,
	rpcName,
	splitList,
} from "./ui-types.ts";

export function JobProgressCard(props: { readonly job: JobProgressRow }) {
	const t = usePluginI18n();
	const { job } = props;
	const stageKeys: Record<JobStage, string> = {
		classifying: "progress_stage_classifying",
		converting: "progress_stage_converting",
		done: "progress_stage_done",
		downloading: "progress_stage_downloading",
		error: "progress_stage_error",
		fetching: "progress_stage_fetching",
		saving: "progress_stage_saving",
	};
	const stageLabel = t.t(stageKeys[job.stage] ?? "progress_stage_fetching");
	const label =
		job.currentItem !== undefined && job.currentItem.length > 0
			? t.t("progress_item_status", { item: job.currentItem, stage: stageLabel })
			: stageLabel;
	const subtext =
		job.classified > 0 || job.skipped > 0
			? t.t("progress_counts", {
					classified: String(job.classified),
					skipped: String(job.skipped),
				})
			: undefined;

	return (
		<div className="space-y-1 border-t border-border pt-3">
			<ProgressBar
				current={job.current}
				label={label}
				{...(job.total === null ? {} : { total: job.total })}
			/>
			{subtext !== undefined ? (
				<div className="text-xs text-muted-foreground">{subtext}</div>
			) : null}
		</div>
	);
}

export function StickerMediaPreview(props: {
	readonly dataBase64: string | undefined;
	readonly failed?: boolean;
	readonly item: Pick<ItemRow, "mediaId" | "mimeType" | "name">;
	readonly size?: "sm" | "lg";
}) {
	const t = usePluginI18n();
	const { dataBase64, failed, item, size = "sm" } = props;

	if (dataBase64 !== undefined) {
		return (
			<img
				alt={item.name}
				className={cn("object-contain", size === "lg" ? "max-h-40 max-w-full" : "h-full w-full")}
				src={`data:${item.mimeType};base64,${dataBase64}`}
			/>
		);
	}
	if (item.mediaId.length === 0) {
		return (
			<span className="px-1 text-center text-xs text-muted-foreground">
				{t.t("status_missing")}
			</span>
		);
	}
	if (failed) {
		return (
			<span className="px-1 text-center text-xs text-muted-foreground">
				{t.t("preview_failed")}
			</span>
		);
	}
	return <Spinner size={14} label={t.t("loading_library")} />;
}

export function StickerInspector(props: {
	readonly item: ItemRow;
	readonly onChanged: () => Promise<void>;
	readonly onClose: () => void;
	readonly packs: readonly PackRow[];
	readonly preview: string | undefined;
	readonly previewFailed: boolean;
}) {
	const { item, onChanged, onClose, packs, preview, previewFailed } = props;
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [name, setName] = useState(item.name);
	const [description, setDescription] = useState(item.description);
	const [packId, setPackId] = useState(item.packId);
	const [keywords, setKeywords] = useState(joinList(item.keywords));
	const [emotions, setEmotions] = useState(joinList(item.emotions));
	const [enabled, setEnabled] = useState(item.enabled);
	const [saving, setSaving] = useState(false);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [deleting, setDeleting] = useState(false);

	useEffect(() => {
		setName(item.name);
		setDescription(item.description);
		setPackId(item.packId);
		setKeywords(joinList(item.keywords));
		setEmotions(joinList(item.emotions));
		setEnabled(item.enabled);
		setConfirmDelete(false);
	}, [item]);

	const packIds = new Set(packs.map((pack) => pack.id));
	const hasValidPack = packIds.has(packId);

	const save = async (): Promise<void> => {
		setSaving(true);
		try {
			await rpc.call(rpcName("items.update"), {
				description: description.trim(),
				emotions: splitList(emotions),
				enabled,
				id: item.id,
				keywords: splitList(keywords),
				name: name.trim(),
				...(packId !== item.packId && packId.length > 0 ? { packId } : {}),
			});
			toast.success(t.t("save_success"));
			emitStickerDataChanged();
			await onChanged();
		} catch (error) {
			toast.error(t.t("save_failed"), String(error));
		} finally {
			setSaving(false);
		}
	};

	const deleteSticker = async (): Promise<void> => {
		if (!confirmDelete) {
			setConfirmDelete(true);
			return;
		}
		setDeleting(true);
		try {
			await rpc.call(rpcName("items.delete"), { id: item.id });
			toast.success(t.t("item_delete_success"));
			emitStickerDataChanged();
			onClose();
			await onChanged();
		} catch (error) {
			toast.error(t.t("item_delete_failed"), String(error));
		} finally {
			setDeleting(false);
		}
	};

	return (
		<aside className="flex flex-col gap-4 border border-border bg-background p-4 lg:sticky lg:top-4">
			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0">
					<div className="truncate text-sm font-medium text-ink">{item.name}</div>
					<div className="mt-0.5 text-xs text-muted-foreground">
						{t.t("item_usage", { count: String(item.useCount) })} · {t.t("item_score")}{" "}
						{item.score.toFixed(2)}
					</div>
				</div>
				<Button aria-label={t.t("close")} size="xs" variant="ghost" onClick={onClose}>
					<X className="size-3.5" />
				</Button>
			</div>

			<div className="flex h-44 items-center justify-center border border-border bg-sunk p-3">
				<StickerMediaPreview dataBase64={preview} failed={previewFailed} item={item} size="lg" />
			</div>

			{item.semantic !== undefined ? (
				<div className="border-t border-border pt-2.5 text-xs text-muted-foreground">
					<span className="font-medium text-ink">{t.t("semantic_source")}:</span>{" "}
					{item.semantic.source} ({item.semantic.confidence.toFixed(2)})
					{item.semantic.labels.length > 0 ? (
						<div className="mt-1.5 flex flex-wrap gap-1">
							{item.semantic.labels.map((label) => (
								<span
									key={label}
									className="border border-border bg-sunk px-1.5 py-0.5 text-xs text-ink"
								>
									{label}
								</span>
							))}
						</div>
					) : null}
				</div>
			) : null}

			<div className="space-y-3 border-t border-border pt-3">
				<Field label={t.t("item_pack")}>
					<Select value={hasValidPack ? packId : ""} onValueChange={setPackId}>
						<SelectTrigger aria-label={t.t("item_pack")}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{([
							...(hasValidPack ? [] : [{ label: t.t("uncategorized_pack_name"), value: "" }]),
							...packs.map((pack) => ({ label: pack.name, value: pack.id })),
						]).map((option) => (
								<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</Field>
				<Field label={t.t("item_name")}>
					<Input aria-label={t.t("item_name")} value={name} onValueChange={setName} />
				</Field>
				<Field label={t.t("item_description")}>
					<Input aria-label={t.t("item_description")} value={description} onValueChange={setDescription} />
				</Field>
				<Field label={t.t("item_keywords")}>
					<Input aria-label={t.t("item_keywords")} value={keywords} onValueChange={setKeywords} />
				</Field>
				<Field label={t.t("item_emotions")}>
					<Input aria-label={t.t("item_emotions")} value={emotions} onValueChange={setEmotions} />
				</Field>
				<PreferenceRow label={t.t("item_enabled")}>
					<Switch
						aria-label={t.t("item_enabled")}
						checked={enabled}
						onCheckedChange={setEnabled}
					/>
				</PreferenceRow>
			</div>

			<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
				<Button
					disabled={saving || deleting}
					leadingIcon={<Save />}
					loading={saving}
					size="sm"
					onClick={() => void save()}
				>
					{t.t("item_save")}
				</Button>
				<Button
					disabled={saving || deleting}
					leadingIcon={<Trash2 />}
					loading={deleting}
					size="sm"
					variant={confirmDelete ? "danger" : "ghost"}
					onClick={() => void deleteSticker()}
				>
					{deleting
						? t.t("deleting")
						: confirmDelete
							? t.t("item_delete_confirm")
							: t.t("item_delete")}
				</Button>
			</div>
		</aside>
	);
}

export function PackHeaderEditor(props: {
	readonly onChanged: () => Promise<void>;
	readonly onDeleted: () => void;
	readonly pack: PackRow;
}) {
	const { onChanged, onDeleted, pack } = props;
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [name, setName] = useState(pack.name);
	const [tags, setTags] = useState(joinList(pack.tags));
	const [personas, setPersonas] = useState(joinList(pack.personaIds));
	const [enabled, setEnabled] = useState(pack.enabled);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [saving, setSaving] = useState(false);
	const [deleting, setDeleting] = useState(false);

	useEffect(() => {
		setName(pack.name);
		setTags(joinList(pack.tags));
		setPersonas(joinList(pack.personaIds));
		setEnabled(pack.enabled);
		setConfirmDelete(false);
	}, [pack]);

	const savePack = async (): Promise<void> => {
		setSaving(true);
		try {
			await rpc.call(rpcName("packs.save"), {
				enabled,
				id: pack.id,
				name: name.trim(),
				personaIds: splitList(personas),
				source: pack.source,
				tags: splitList(tags),
			});
			toast.success(t.t("save_success"));
			emitStickerDataChanged();
			await onChanged();
		} catch (error) {
			toast.error(t.t("save_failed"), String(error));
		} finally {
			setSaving(false);
		}
	};

	const deletePack = async (): Promise<void> => {
		if (!confirmDelete) {
			setConfirmDelete(true);
			return;
		}
		setDeleting(true);
		try {
			await rpc.call(rpcName("packs.delete"), { confirm: true, packId: pack.id });
			toast.success(t.t("delete_success"));
			emitStickerDataChanged();
			onDeleted();
			await onChanged();
		} catch (error) {
			toast.error(t.t("delete_failed"), String(error));
		} finally {
			setDeleting(false);
		}
	};

	return (
		<div className="space-y-3 border border-border bg-sunk p-4">
			<div className="grid gap-3 sm:grid-cols-3">
				<Field label={t.t("pack_name")}>
					<Input aria-label={t.t("pack_name")} value={name} onValueChange={setName} />
				</Field>
				<Field label={t.t("pack_tags")}>
					<Input aria-label={t.t("pack_tags")} value={tags} onValueChange={setTags} />
				</Field>
				<Field label={t.t("pack_personas")}>
					<Input aria-label={t.t("pack_personas")} value={personas} onValueChange={setPersonas} />
				</Field>
			</div>
			<PreferenceRow label={t.t("pack_enabled")}>
				<Switch
					aria-label={t.t("pack_enabled")}
					checked={enabled}
					onCheckedChange={setEnabled}
				/>
			</PreferenceRow>
			<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
				<Button
					disabled={saving || deleting}
					leadingIcon={<Save />}
					loading={saving}
					size="sm"
					onClick={() => void savePack()}
				>
					{t.t("save_pack")}
				</Button>
				<Button
					disabled={saving || deleting}
					leadingIcon={<Trash2 />}
					loading={deleting}
					size="sm"
					variant={confirmDelete ? "danger" : "ghost"}
					onClick={() => void deletePack()}
				>
					{deleting
						? t.t("deleting")
						: confirmDelete
							? t.t("pack_delete_confirm")
							: t.t("delete_pack")}
				</Button>
			</div>
		</div>
	);
}
