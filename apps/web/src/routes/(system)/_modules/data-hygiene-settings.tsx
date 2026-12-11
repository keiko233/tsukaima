"use client";

import { useMutation } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import type {
	DataHygieneSettings,
	DataHygieneSettingsPatch,
	DataHygieneState,
	ModelCatalogEntry,
} from "@tsukaima/contracts";
import { Button, EditorialGroup, EditorialSelectItem } from "@tsukaima/ui";
import { Save } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import {
	modelOptionLabel,
	modelSelectionKey,
	parseModelSelectionKey,
} from "../../_modules/policy/conversation-policy-fields";
import { NumberSetting, SelectSetting, ToggleSetting } from "./data-hygiene-shared";

const DEFAULT_HYGIENE_MODEL = "__default_hygiene_model__";

function hygieneModelKey(model: DataHygieneSettings["model"] | undefined): string {
	return JSON.stringify([model?.providerId ?? null, model?.modelId ?? null]);
}

export function HygieneSettingsSection({
	availableModels,
	state,
}: {
	availableModels: readonly ModelCatalogEntry[];
	state: DataHygieneState;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const id = useId();
	const [draft, setDraft] = useState<DataHygieneSettings | null>(null);
	const current = draft ?? state.settings;
	const update = useMutation(
		orpc.admin.hygiene.updateSettings.mutationOptions({
			onError: (error) =>
				toast.error(m.hygiene_settings_save_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async () => {
				setDraft(null);
				toast.success(m.hygiene_settings_saved());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.hygiene.key() });
			},
		}),
	);
	const updateDraft = (patch: Partial<DataHygieneSettings>) =>
		setDraft({ ...current, ...patch });
	const patch = useMemo((): DataHygieneSettingsPatch => {
		if (draft === null) return {};
		const diff: DataHygieneSettingsPatch = {};
		if (draft.cooldownMinutes !== state.settings.cooldownMinutes) {
			diff.cooldownMinutes = draft.cooldownMinutes;
		}
		if (draft.dryRunDefault !== state.settings.dryRunDefault) {
			diff.dryRunDefault = draft.dryRunDefault;
		}
		if (draft.enabled !== state.settings.enabled) diff.enabled = draft.enabled;
		if (draft.maxItemsPerRun !== state.settings.maxItemsPerRun) {
			diff.maxItemsPerRun = draft.maxItemsPerRun;
		}
		if (draft.memoryStaleThreshold !== state.settings.memoryStaleThreshold) {
			diff.memoryStaleThreshold = draft.memoryStaleThreshold;
		}
		if (draft.preRunSnapshotEnabled !== state.settings.preRunSnapshotEnabled) {
			diff.preRunSnapshotEnabled = draft.preRunSnapshotEnabled;
		}
		if (draft.scheduleEnabled !== state.settings.scheduleEnabled) {
			diff.scheduleEnabled = draft.scheduleEnabled;
		}
		if (draft.scheduleIntervalMinutes !== state.settings.scheduleIntervalMinutes) {
			diff.scheduleIntervalMinutes = draft.scheduleIntervalMinutes;
		}
		if (draft.stickerMissingThreshold !== state.settings.stickerMissingThreshold) {
			diff.stickerMissingThreshold = draft.stickerMissingThreshold;
		}
		if (hygieneModelKey(draft.model) !== hygieneModelKey(state.settings.model)) {
			diff.model = draft.model ?? null;
		}
		return diff;
	}, [draft, state.settings]);
	const changed = Object.keys(patch).length > 0;
	const valid =
		Number.isInteger(current.cooldownMinutes) &&
		current.cooldownMinutes >= 1 &&
		current.cooldownMinutes <= 10_080 &&
		Number.isInteger(current.scheduleIntervalMinutes) &&
		current.scheduleIntervalMinutes >= 5 &&
		current.scheduleIntervalMinutes <= 43_200 &&
		Number.isInteger(current.memoryStaleThreshold) &&
		current.memoryStaleThreshold >= 1 &&
		current.memoryStaleThreshold <= 365 &&
		Number.isInteger(current.stickerMissingThreshold) &&
		current.stickerMissingThreshold >= 1 &&
		current.stickerMissingThreshold <= 100_000 &&
		Number.isInteger(current.maxItemsPerRun) &&
		current.maxItemsPerRun >= 1 &&
		current.maxItemsPerRun <= 1_000;
	const modelValue =
		current.model?.modelId === undefined
			? DEFAULT_HYGIENE_MODEL
			: modelSelectionKey({
					modelId: current.model.modelId,
					providerId: current.model.providerId ?? "",
				});
	const missingModel =
		current.model?.modelId !== undefined &&
		!availableModels.some(
			(model) =>
				model.id === current.model?.modelId && model.providerId === current.model?.providerId,
		);
	return (
		<div className="space-y-3">
		<EditorialGroup framed title={m.hygiene_settings_title()}>
			<ToggleSetting
				checked={current.enabled}
				id={`${id}-enabled`}
				label={m.hygiene_setting_enabled()}
				onChange={(enabled) => updateDraft({ enabled })}
			/>
			<ToggleSetting
				checked={current.scheduleEnabled}
				id={`${id}-schedule-enabled`}
				label={m.hygiene_setting_schedule_enabled()}
				onChange={(scheduleEnabled) => updateDraft({ scheduleEnabled })}
			/>
			<NumberSetting
				id={`${id}-schedule-interval`}
				label={m.hygiene_setting_schedule_interval()}
				max={43_200}
				min={5}
				value={current.scheduleIntervalMinutes}
				onChange={(scheduleIntervalMinutes) => updateDraft({ scheduleIntervalMinutes })}
			/>
			<NumberSetting
				id={`${id}-cooldown`}
				label={m.hygiene_setting_cooldown()}
				max={10_080}
				min={1}
				value={current.cooldownMinutes}
				onChange={(cooldownMinutes) => updateDraft({ cooldownMinutes })}
			/>
			<NumberSetting
				id={`${id}-memory-stale`}
				label={m.hygiene_setting_memory_stale()}
				max={365}
				min={1}
				value={current.memoryStaleThreshold}
				onChange={(memoryStaleThreshold) => updateDraft({ memoryStaleThreshold })}
			/>
			<NumberSetting
				id={`${id}-sticker-missing`}
				label={m.hygiene_setting_sticker_missing()}
				max={100_000}
				min={1}
				value={current.stickerMissingThreshold}
				onChange={(stickerMissingThreshold) => updateDraft({ stickerMissingThreshold })}
			/>
			<NumberSetting
				id={`${id}-max-items`}
				label={m.hygiene_setting_max_items()}
				max={1_000}
				min={1}
				value={current.maxItemsPerRun}
				onChange={(maxItemsPerRun) => updateDraft({ maxItemsPerRun })}
			/>
			<ToggleSetting
				checked={current.preRunSnapshotEnabled}
				id={`${id}-snapshot`}
				label={m.hygiene_setting_snapshot()}
				onChange={(preRunSnapshotEnabled) => updateDraft({ preRunSnapshotEnabled })}
			/>
			<ToggleSetting
				checked={current.dryRunDefault}
				id={`${id}-dry-run-default`}
				label={m.hygiene_setting_dry_run_default()}
				onChange={(dryRunDefault) => updateDraft({ dryRunDefault })}
			/>
			<SelectSetting
				id={`${id}-model`}
				label={m.hygiene_setting_model()}
				value={modelValue}
				onChange={(value) => {
					if (value === DEFAULT_HYGIENE_MODEL) {
						updateDraft({ model: undefined });
						return;
					}
					const parsed = parseModelSelectionKey(value);
					if (parsed !== undefined) updateDraft({ model: parsed });
				}}
			>
				<EditorialSelectItem value={DEFAULT_HYGIENE_MODEL}>
					{m.hygiene_setting_model_default()}
				</EditorialSelectItem>
				{availableModels.map((model) => (
					<EditorialSelectItem
						key={`${model.providerId}:${model.id}`}
						value={modelSelectionKey({ modelId: model.id, providerId: model.providerId })}
					>
						{modelOptionLabel(model)}
					</EditorialSelectItem>
				))}
				{missingModel && current.model?.modelId !== undefined ? (
					<EditorialSelectItem
						label={`${current.model.modelId} · ${m.hygiene_setting_model_unavailable()}`}
						value={modelValue}
					>
						{current.model.modelId} · {m.hygiene_setting_model_unavailable()}
					</EditorialSelectItem>
				) : null}
			</SelectSetting>
			{availableModels.length === 0 ? (
				<p className="px-4 py-3 text-xs text-amber">{m.hygiene_model_empty()}</p>
			) : null}
		</EditorialGroup>
		<div className="flex flex-wrap items-center gap-2">
				<Button
					disabled={!changed || !valid || update.isPending}
					leadingIcon={<Save />}
					loading={update.isPending}
					size="sm"
					onClick={() => update.mutate(patch)}
				>
					{m.hygiene_settings_save()}
				</Button>
				{draft === null ? null : (
					<Button
						disabled={update.isPending}
						size="sm"
						variant="ghost"
						onClick={() => setDraft(null)}
					>
						{m.hygiene_settings_discard()}
					</Button>
				)}
				{valid ? null : (
					<p role="alert" className="basis-full text-xs text-terra">
						{m.hygiene_settings_invalid()}
					</p>
				)}
		</div>
		</div>
	);
}
