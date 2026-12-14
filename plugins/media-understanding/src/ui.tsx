"use client";

import {
	Alert,
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
	EmptyState,
	PluginPage,
	PluginSection,
	StatGrid,
	definePluginUi,
	usePluginI18n,
	usePluginPanel,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Film } from "lucide-react";
import { useEffect, useState } from "react";
import { MEDIA_MODALITIES, type MediaModality } from "./config.ts";
import { i18n } from "./i18n.ts";
import { MEDIA_UNDERSTANDING_PLUGIN_ID } from "./manifest.ts";
import type { MediaModelOption, MediaUnderstandingSnapshot } from "./rpc.ts";

const SNAPSHOT_RPC = `${MEDIA_UNDERSTANDING_PLUGIN_ID}.snapshot`;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function modelLabel(model: MediaModelOption): string {
	const name = model.name ?? model.id;
	return model.providerId === model.id ? name : `${name} (${model.providerId})`;
}

function ModalityRow({
	modality,
	label,
	models,
	selected,
	emptyLabel,
	autoLabel,
	onSelect,
}: {
	readonly autoLabel: string;
	readonly emptyLabel: string;
	readonly label: string;
	readonly modality: MediaModality;
	readonly models: readonly MediaModelOption[];
	readonly onSelect: (value: string) => void;
	readonly selected: string | undefined;
}) {
	const value = selected ?? "__auto__";
	return (
		<div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/60 py-2 last:border-b-0">
			<span className="text-sm">{label}</span>
			<div className="min-w-64">
				{models.length === 0 ? (
					<span className="text-[11px] text-muted-foreground">{emptyLabel}</span>
				) : (
					<EditorialSelect value={value} onValueChange={onSelect}>
						<EditorialSelectTrigger aria-label={label}>
							<EditorialSelectValue />
						</EditorialSelectTrigger>
						<EditorialSelectContent>
							<EditorialSelectItem value="__auto__">{autoLabel}</EditorialSelectItem>
							{models.map((model) => (
								<EditorialSelectItem
									key={`${modality}:${model.providerId}/${model.id}`}
									value={`${model.providerId}/${model.id}`}
								>
									{modelLabel(model)}
								</EditorialSelectItem>
							))}
						</EditorialSelectContent>
					</EditorialSelect>
				)}
			</div>
		</div>
	);
}

function MediaUnderstandingPanel() {
	const t = usePluginI18n();
	const panel = usePluginPanel();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [snapshot, setSnapshot] = useState<MediaUnderstandingSnapshot | null>(null);
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		let cancelled = false;
		void rpc
			.call<MediaUnderstandingSnapshot>(SNAPSHOT_RPC)
			.then((next) => {
				if (!cancelled) setSnapshot(next);
			})
			.catch((error: unknown) => {
				if (!cancelled) toast.error(t.t("action_failed"), errorMessage(error));
			});
		return () => {
			cancelled = true;
		};
	}, []);

	const config = panel.config.value;
	const modalities =
		typeof config.modalities === "object" && config.modalities !== null
			? (config.modalities as Record<string, Record<string, unknown> | undefined>)
			: {};
	const selectedFor = (modality: MediaModality): string | undefined => {
		const modelId = modalities[modality]?.modelId;
		const providerId = modalities[modality]?.providerId;
		if (typeof modelId !== "string" || modelId.length === 0) return undefined;
		return typeof providerId === "string" && providerId.length > 0
			? `${providerId}/${modelId}`
			: modelId;
	};

	const selectModel = async (modality: MediaModality, value: string): Promise<void> => {
		const next = { ...modalities[modality] };
		if (value === "__auto__") {
			delete next.modelId;
			delete next.providerId;
		} else {
			const separator = value.indexOf("/");
			next.providerId = value.slice(0, separator);
			next.modelId = value.slice(separator + 1);
		}
		setSaving(true);
		try {
			await panel.config.save({ modalities: { ...modalities, [modality]: next } });
			setSnapshot(await rpc.call<MediaUnderstandingSnapshot>(SNAPSHOT_RPC));
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		} finally {
			setSaving(false);
		}
	};

	const active = snapshot?.activeModalities ?? [];
	const enabled = snapshot?.enabled ?? true;

	return (
		<PluginPage description={t.t("plugin_description")} title={t.t("panel_media")}>
			{enabled ? null : <Alert tone="warning">{t.t("config_enabled_hint")}</Alert>}
			<StatGrid
				items={[
					{ label: t.t("enabled"), value: enabled ? 1 : 0 },
					{ label: t.t("active_modalities"), value: active.length },
					{
						label: t.t("cache_results"),
						value: snapshot?.cacheResults === false ? 0 : 1,
					},
					{ label: t.t("max_video_frames"), value: snapshot?.maxVideoFrames ?? 0 },
				]}
			/>
			<PluginSection title={t.t("models")}>
				{snapshot === null ? (
					<EmptyState
						icon={<Film className="size-6" />}
						description={t.t("plugin_description")}
						title={t.t("panel_media")}
					/>
				) : (
					<div>
						{MEDIA_MODALITIES.map((modality) => (
							<ModalityRow
								autoLabel={t.t("auto_model")}
								emptyLabel={t.t("no_models")}
								key={modality}
								label={t.t(`modality_${modality}`)}
								modality={modality}
								models={snapshot.models[modality]}
								selected={selectedFor(modality)}
								onSelect={(value) => void selectModel(modality, value)}
							/>
						))}
					</div>
				)}
			</PluginSection>
			<p className="text-[11px] text-muted-foreground">
				{saving ? t.t("action_failed") : t.t("config_modalities_hint")}
			</p>
		</PluginPage>
	);
}

export default definePluginUi({
	description: (t) => t("plugin_description"),
	displayName: (t) => t("plugin_name"),
	i18n,
	icon: "image",
	layout: "narrow",
	sidebar: { mode: "none" },
	surface: "extension",
	panels: [
		{
			component: MediaUnderstandingPanel,
			icon: "activity",
			id: "media-understanding",
			title: (t) => t("panel_media"),
		},
	],
});
