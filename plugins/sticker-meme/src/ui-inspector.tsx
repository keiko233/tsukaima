"use client";

import {
	Button,
	Chip,
	ConfirmDialog,
	Field,
	IconButton,
	Input,
	KeyValue,
	PreferenceRow,
	ProgressBar,
	SaveBar,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Spinner,
	Switch,
	Textarea,
	cn,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
	useUnsavedChanges,
} from "@tsukaima/sdk/ui";
import { Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
	emitStickerDataChanged,
	type ItemRow,
	type JobProgressRow,
	type JobStage,
	type PackRow,
	rpcName,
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

function sameList(a: readonly string[], b: readonly string[]): boolean {
	return a.length === b.length && a.every((entry, idx) => entry === b[idx]);
}

function formatLastUsed(
	iso: string | null,
	locale: string,
	now: Date = new Date(),
): string | null {
	if (!iso) return null;
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const intlLocale = locale === "zh-cn" ? "zh-CN" : "en";
	const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
	const dateStart = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
	const dayDiff = Math.round((todayStart - dateStart) / 86_400_000);
	if (dayDiff === 0) {
		return new Intl.DateTimeFormat(intlLocale, {
			hour: "2-digit",
			hourCycle: "h23",
			minute: "2-digit",
		}).format(date);
	}
	if (dayDiff === 1) {
		return intlLocale === "zh-CN" ? "昨天" : "Yesterday";
	}
	if (dayDiff > 1 && dayDiff < 7) {
		return new Intl.DateTimeFormat(intlLocale, { weekday: "short" }).format(date);
	}
	return new Intl.DateTimeFormat(intlLocale, { day: "numeric", month: "short" }).format(date);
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
	const [keywords, setKeywords] = useState<string[]>([...item.keywords]);
	const [emotions, setEmotions] = useState<string[]>([...item.emotions]);
	const [newTag, setNewTag] = useState("");
	const [enabled, setEnabled] = useState(item.enabled);
	const [toggling, setToggling] = useState(false);
	const [saving, setSaving] = useState(false);
	const [deleteOpen, setDeleteOpen] = useState(false);

	useEffect(() => {
		setName(item.name);
		setDescription(item.description);
		setPackId(item.packId);
		setKeywords([...item.keywords]);
		setEmotions([...item.emotions]);
		setNewTag("");
		setEnabled(item.enabled);
		setDeleteOpen(false);
	}, [item]);

	const dirtyCount = useMemo(() => {
		let count = 0;
		if (name.trim() !== item.name) count += 1;
		if (description.trim() !== item.description) count += 1;
		if (packId !== item.packId) count += 1;
		if (!sameList(keywords, item.keywords)) count += 1;
		if (!sameList(emotions, item.emotions)) count += 1;
		return count;
	}, [description, emotions, item, keywords, name, packId]);

	const packIds = new Set(packs.map((pack) => pack.id));
	const hasValidPack = packIds.has(packId);
	const currentPack = packs.find((pack) => pack.id === item.packId);

	const discardDraft = () => {
		setName(item.name);
		setDescription(item.description);
		setPackId(item.packId);
		setKeywords([...item.keywords]);
		setEmotions([...item.emotions]);
		setNewTag("");
	};

	const save = async (): Promise<boolean> => {
		setSaving(true);
		try {
			await rpc.call(rpcName("items.update"), {
				description: description.trim(),
				emotions,
				id: item.id,
				keywords,
				name: name.trim(),
				...(packId !== item.packId && packId.length > 0 ? { packId } : {}),
			});
			toast.success(t.t("save_success"));
			emitStickerDataChanged();
			await onChanged();
			return true;
		} catch (error) {
			toast.error(t.t("save_failed"), String(error));
			return false;
		} finally {
			setSaving(false);
		}
	};

	useUnsavedChanges({
		dirty: dirtyCount > 0,
		name: t.t("save_draft_name"),
		count: dirtyCount,
		save,
		discard: discardDraft,
	});

	// Switch applies immediately per SAVE-02 and P-LB-08.
	const handleToggleEnabled = async (next: boolean): Promise<void> => {
		const previous = enabled;
		setEnabled(next);
		setToggling(true);
		try {
			await rpc.call(rpcName("items.update"), { enabled: next, id: item.id });
			emitStickerDataChanged();
			await onChanged();
			toast.undo?.(t.t("save_success"), async () => {
				await rpc.call(rpcName("items.update"), { enabled: previous, id: item.id });
				emitStickerDataChanged();
				await onChanged();
			});
		} catch (error) {
			setEnabled(previous);
			toast.error(t.t("save_failed"), String(error));
		} finally {
			setToggling(false);
		}
	};

	const addTag = () => {
		const trimmed = newTag.trim();
		if (!trimmed) return;
		if (!keywords.includes(trimmed) && !emotions.includes(trimmed)) {
			setKeywords((prev) => [...prev, trimmed]);
		}
		setNewTag("");
	};

	const deleteSticker = async (): Promise<void> => {
		try {
			await rpc.call(rpcName("items.delete"), { id: item.id });
			toast.success(t.t("item_delete_success"));
			emitStickerDataChanged();
			onClose();
			await onChanged();
		} catch (error) {
			toast.error(t.t("item_delete_failed"), String(error));
			throw error;
		}
	};

	const lastUsed = formatLastUsed(item.lastUsedAt, t.locale);
	const usedSummary = lastUsed
		? item.useCount === 1
			? t.t("field_used_summary_last_one", { time: lastUsed })
			: t.t("field_used_summary_last", { count: String(item.useCount), time: lastUsed })
		: item.useCount === 1
			? t.t("field_used_summary_one")
			: t.t("field_used_summary", { count: String(item.useCount) });

	return (
		<aside className="flex min-h-0 w-full flex-col border-t border-border bg-sidebar lg:w-inspector lg:shrink-0 lg:border-t-0 lg:border-l">
			<header className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border ps-4 pe-2">
				<h3 className="min-w-0 flex-1 truncate text-base font-semibold text-ink">{item.name}</h3>
				<IconButton
					label={t.t("close")}
					size="sm"
					icon={<X aria-hidden="true" />}
					onClick={onClose}
				/>
			</header>

			<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
				<div className="flex h-44 items-center justify-center rounded-lg border border-border bg-sunk p-3">
					<StickerMediaPreview dataBase64={preview} failed={previewFailed} item={item} size="lg" />
				</div>

				<PreferenceRow label={t.t("allow_use")} className="border-b-0 px-0 py-0">
					<Switch
						aria-label={t.t("allow_use")}
						checked={enabled}
						loading={toggling}
						onCheckedChange={(next) => void handleToggleEnabled(next)}
					/>
				</PreferenceRow>

				<Field label={t.t("item_name")}>
					<Input aria-label={t.t("item_name")} value={name} onValueChange={setName} />
				</Field>

				<div className="flex flex-col gap-2">
					<span className="text-sm font-medium text-ink">{t.t("when_to_use")}</span>
					<div className="flex flex-wrap items-center gap-1.5 touch:gap-2">
						{emotions.map((emotion) => (
							<Chip
								key={`emo:${emotion}`}
								selected
								removeLabel={t.t("remove_tag", { tag: emotion })}
								onRemove={() => setEmotions((prev) => prev.filter((entry) => entry !== emotion))}
							>
								{emotion}
							</Chip>
						))}
						{keywords.map((keyword) => (
							<Chip
								key={`kw:${keyword}`}
								removeLabel={t.t("remove_tag", { tag: keyword })}
								onRemove={() => setKeywords((prev) => prev.filter((entry) => entry !== keyword))}
							>
								{keyword}
							</Chip>
						))}
					</div>
					<div className="flex items-center gap-1.5">
						<Input
							size="sm"
							aria-label={t.t("add_tag_placeholder")}
							placeholder={t.t("add_tag_placeholder")}
							value={newTag}
							onValueChange={setNewTag}
							onKeyDown={(event) => {
								if (event.key === "Enter") {
									event.preventDefault();
									addTag();
								}
							}}
							className="flex-1"
						/>
						<Button
							size="sm"
							variant="secondary"
							leadingIcon={<Plus aria-hidden="true" />}
							disabled={newTag.trim().length === 0}
							onClick={addTag}
						>
							{t.t("add_tag")}
						</Button>
					</div>
				</div>

				<Field label={t.t("item_description")} hint={t.t("description_hint")}>
					<Textarea
						aria-label={t.t("item_description")}
						rows={3}
						value={description}
						onValueChange={setDescription}
					/>
				</Field>

				<Field label={t.t("field_belongs_to")}>
					<Select value={hasValidPack ? packId : ""} onValueChange={setPackId}>
						<SelectTrigger aria-label={t.t("field_belongs_to")}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{[
								...(hasValidPack ? [] : [{ label: t.t("uncategorized_pack_name"), value: "" }]),
								...packs.map((pack) => ({ label: pack.name, value: pack.id })),
							].map((option) => (
								<SelectItem key={option.value} value={option.value} label={option.label}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</Field>

				<div className="border-t border-border pt-2">
					<KeyValue
						items={[
							{ id: "score", label: t.t("item_score"), value: item.score.toFixed(2) },
							{
								id: "pack",
								label: t.t("field_belongs_to"),
								value: currentPack?.name ?? t.t("uncategorized_pack_name"),
							},
							{ id: "used", label: t.t("item_usage", { count: String(item.useCount) }), value: usedSummary },
							...(item.sourceConversationId
								? [{ id: "origin", label: t.t("field_origin"), value: item.sourceConversationId, mono: true }]
								: []),
						]}
					/>
				</div>

				<div className="pt-1">
					<Button
						variant="danger"
						size="sm"
						leadingIcon={<Trash2 aria-hidden="true" />}
						onClick={() => setDeleteOpen(true)}
					>
						{t.t("item_delete")}
					</Button>
				</div>
			</div>

			<SaveBar
				dirtyCount={dirtyCount}
				saving={saving}
				message={t.t("unsaved_changes", { count: String(dirtyCount) })}
				labels={{
					discard: t.t("discard"),
					save: t.t("item_save"),
				}}
				onSave={() => void save()}
				onDiscard={discardDraft}
			/>

			<ConfirmDialog
				open={deleteOpen}
				onOpenChange={setDeleteOpen}
				title={t.t("item_delete_title", { name: item.name })}
				description={t.t("item_delete_body")}
				confirmLabel={t.t("item_delete")}
				confirmIcon={<Trash2 aria-hidden="true" />}
				onConfirm={deleteSticker}
			/>
		</aside>
	);
}
