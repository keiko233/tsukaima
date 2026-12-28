"use client";

import {
	Button,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Switch,
	EmptyState,
	Input,
	PluginPage,
	PluginSection,
	PreferenceRow,
	SaveBar,
	SegmentedControl,
	Spinner,
	Textarea,
	definePluginUi,
	usePluginConfig,
	usePluginI18n,
	usePluginPanel,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { IMAGE_GENERATION_MODES, type ImageGenerationMode } from "./config.ts";
import { i18n } from "./i18n.ts";
import { IMAGE_GENERATION_PLUGIN_ID, IMAGE_GENERATION_RPC_LIST_MODELS } from "./manifest.ts";

const LIST_MODELS_RPC = `${IMAGE_GENERATION_PLUGIN_ID}.${IMAGE_GENERATION_RPC_LIST_MODELS}`;
const AUTO_VALUE = "__auto__";

interface ModelRow {
	readonly id: string;
	readonly name?: string;
	readonly providerId: string;
	readonly capabilities: readonly string[];
}

interface FormState {
	readonly defaultAspectRatio: string;
	readonly defaultSize: string;
	readonly editModelId: string;
	readonly editProviderId: string;
	readonly enabled: boolean;
	readonly maxCount: string;
	readonly mode: ImageGenerationMode;
	readonly modelId: string;
	readonly promptConstraints: string;
	readonly providerId: string;
	readonly toolDescription: string;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function readText(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function readMode(value: unknown): ImageGenerationMode {
	return IMAGE_GENERATION_MODES.includes(value as ImageGenerationMode)
		? (value as ImageGenerationMode)
		: "auto";
}

function formFromConfig(config: Record<string, unknown>): FormState {
	const maxCount = config.maxCount;
	return {
		defaultAspectRatio: readText(config.defaultAspectRatio),
		defaultSize: readText(config.defaultSize),
		editModelId: readText(config.editModelId),
		editProviderId: readText(config.editProviderId),
		enabled: config.enabled !== false,
		maxCount: typeof maxCount === "number" && Number.isFinite(maxCount) ? String(maxCount) : "4",
		mode: readMode(config.mode),
		modelId: readText(config.modelId),
		promptConstraints: readText(config.promptConstraints),
		providerId: readText(config.providerId),
		toolDescription: readText(config.toolDescription),
	};
}

function parseModels(value: unknown): readonly ModelRow[] {
	if (typeof value !== "object" || value === null || !("models" in value)) return [];
	const models = (value as { models?: unknown }).models;
	if (!Array.isArray(models)) return [];
	const rows: ModelRow[] = [];
	for (const entry of models) {
		if (typeof entry !== "object" || entry === null) continue;
		const row = entry as Record<string, unknown>;
		if (typeof row.id !== "string" || typeof row.providerId !== "string") continue;
		rows.push({
			capabilities: Array.isArray(row.capabilities)
				? row.capabilities.filter((item): item is string => typeof item === "string")
				: [],
			id: row.id,
			...(typeof row.name === "string" ? { name: row.name } : {}),
			providerId: row.providerId,
		});
	}
	return rows;
}

function countFormDiffs(form: FormState, baseline: FormState): number {
	let count = 0;
	for (const key of Object.keys(form) as (keyof FormState)[]) {
		if (key === "enabled") continue;
		if (form[key] !== baseline[key]) count += 1;
	}
	return count;
}

function ImageGenerationPanel() {
	const t = usePluginI18n();
	const panel = usePluginPanel();
	const config = usePluginConfig();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const formId = useId();
	const configSnapshot = JSON.stringify(config.value);
	const [form, setForm] = useState<FormState>(() => formFromConfig(config.value));
	const [baseline, setBaseline] = useState<FormState>(() => formFromConfig(config.value));
	const [models, setModels] = useState<readonly ModelRow[]>([]);
	const [loadingModels, setLoadingModels] = useState(true);
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		const next = formFromConfig(config.value);
		setForm(next);
		setBaseline(next);
	}, [configSnapshot]);

	const loadModels = useCallback(async () => {
		setLoadingModels(true);
		try {
			setModels(parseModels(await rpc.call(LIST_MODELS_RPC)));
		} catch (error) {
			toast.error(t.t("loading_models"), errorMessage(error));
			setModels([]);
		} finally {
			setLoadingModels(false);
		}
	}, [rpc, t, toast]);

	useEffect(() => {
		void loadModels();
	}, [loadModels, form.mode]);

	const providers = useMemo(
		() => [...new Set(models.map((model) => model.providerId))].toSorted(),
		[models],
	);
	const modelsForProvider = useMemo(
		() =>
			form.providerId === ""
				? models
				: models.filter((model) => model.providerId === form.providerId),
		[form.providerId, models],
	);

	const set = <Key extends keyof FormState>(key: Key, value: FormState[Key]): void => {
		setForm((current) => ({ ...current, [key]: value }));
	};

	const save = async (): Promise<boolean> => {
		setSaving(true);
		try {
			const parsedMax = Number.parseInt(form.maxCount, 10);
			await config.save({
				defaultAspectRatio: form.defaultAspectRatio.trim() || null,
				defaultSize: form.defaultSize.trim() || null,
				editModelId: form.editModelId.trim() || null,
				editProviderId: form.editProviderId.trim() || null,
				enabled: form.enabled,
				maxCount: Number.isFinite(parsedMax)
					? Math.min(4, Math.max(1, parsedMax))
					: 4,
				mode: form.mode,
				modelId: form.modelId.trim() || null,
				promptConstraints: form.promptConstraints.trim() || null,
				providerId: form.providerId.trim() || null,
				toolDescription: form.toolDescription.trim() || null,
			});
			setBaseline(form);
			toast.success(t.t("saved"));
			await panel.refresh();
			await loadModels();
			return true;
		} catch (error) {
			toast.error(t.t("save_failed"), errorMessage(error));
			return false;
		} finally {
			setSaving(false);
		}
	};

	const toggleEnabled = async (checked: boolean): Promise<void> => {
		const previous = form.enabled;
		set("enabled", checked);
		setSaving(true);
		try {
			await config.save({ enabled: checked });
			setBaseline((current) => ({ ...current, enabled: checked }));
			await panel.refresh();
		} catch (error) {
			set("enabled", previous);
			toast.error(t.t("save_failed"), errorMessage(error));
		} finally {
			setSaving(false);
		}
	};

	const dirtyCount = countFormDiffs(form, baseline);

	const modeOptions = [
		{ label: t.t("mode_auto"), value: "auto" },
		{ label: t.t("mode_api"), value: "api" },
		{ label: t.t("mode_acp"), value: "acp" },
	];

	return (
		<PluginPage description={t.t("plugin_description")} title={t.t("panel_image_generation")}>
			<PluginSection title={t.t("settings")}>
				<PreferenceRow label={t.t("enabled")} hint={t.t("enabled_hint")} htmlFor={`${formId}-enabled`}>
					<Switch
						id={`${formId}-enabled`}
						checked={form.enabled}
						disabled={saving}
						onCheckedChange={(checked) => void toggleEnabled(checked)}
					/>
				</PreferenceRow>
				<PreferenceRow label={t.t("mode")} hint={t.t("mode_hint")}>
					<SegmentedControl
						aria-label={t.t("mode")}
						options={modeOptions}
						value={form.mode}
						onValueChange={(value) => set("mode", readMode(value))}
					/>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("provider")}
					hint={t.t("provider_hint")}
					htmlFor={`${formId}-provider`}
				>
					<Select
						value={form.providerId === "" ? AUTO_VALUE : form.providerId}
						onValueChange={(value) => {
							set("providerId", value === AUTO_VALUE ? "" : value);
							set("modelId", "");
						}}
					>
						<SelectTrigger aria-label={t.t("provider")} id={`${formId}-provider`}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value={AUTO_VALUE}>{t.t("provider_auto")}</SelectItem>
							{providers.map((providerId) => (
								<SelectItem key={providerId} value={providerId}>
									{providerId}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</PreferenceRow>
				<PreferenceRow label={t.t("model")} hint={t.t("model_hint")} htmlFor={`${formId}-model`}>
					<Select
						value={form.modelId === "" ? AUTO_VALUE : form.modelId}
						onValueChange={(value) => set("modelId", value === AUTO_VALUE ? "" : value)}
					>
						<SelectTrigger aria-label={t.t("model")} id={`${formId}-model`}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value={AUTO_VALUE}>{t.t("model_auto")}</SelectItem>
							{modelsForProvider.map((model) => (
								<SelectItem key={`${model.providerId}:${model.id}`} value={model.id}>
									{model.name === undefined ? model.id : `${model.name} (${model.id})`}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("edit_provider")}
					hint={t.t("edit_provider_hint")}
					htmlFor={`${formId}-edit-provider`}
				>
					<Select
						value={form.editProviderId === "" ? AUTO_VALUE : form.editProviderId}
						onValueChange={(value) => set("editProviderId", value === AUTO_VALUE ? "" : value)}
					>
						<SelectTrigger
							aria-label={t.t("edit_provider")}
							id={`${formId}-edit-provider`}
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value={AUTO_VALUE}>{t.t("provider_auto")}</SelectItem>
							{providers.map((providerId) => (
								<SelectItem key={providerId} value={providerId}>
									{providerId}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("edit_model")}
					hint={t.t("edit_model_hint")}
					htmlFor={`${formId}-edit-model`}
				>
					<Select
						value={form.editModelId === "" ? AUTO_VALUE : form.editModelId}
						onValueChange={(value) => set("editModelId", value === AUTO_VALUE ? "" : value)}
					>
						<SelectTrigger aria-label={t.t("edit_model")} id={`${formId}-edit-model`}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value={AUTO_VALUE}>{t.t("model_auto")}</SelectItem>
							{models.map((model) => (
								<SelectItem key={`${model.providerId}:${model.id}`} value={model.id}>
									{`${model.providerId} · ${model.id}`}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("tool_description")}
					hint={t.t("tool_description_hint")}
					htmlFor={`${formId}-description`}
				>
					<Textarea
						id={`${formId}-description`}
						rows={3}
						value={form.toolDescription}
						onValueChange={(value) => set("toolDescription", value)}
					/>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("prompt_constraints")}
					hint={t.t("prompt_constraints_hint")}
					htmlFor={`${formId}-constraints`}
				>
					<Textarea
						id={`${formId}-constraints`}
						rows={3}
						value={form.promptConstraints}
						onValueChange={(value) => set("promptConstraints", value)}
					/>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("default_aspect_ratio")}
					hint={t.t("default_aspect_ratio_hint")}
					htmlFor={`${formId}-aspect`}
				>
					<Input id={`${formId}-aspect`} value={form.defaultAspectRatio} onValueChange={(value) => set("defaultAspectRatio", value)} />
				</PreferenceRow>
				<PreferenceRow
					label={t.t("default_size")}
					hint={t.t("default_size_hint")}
					htmlFor={`${formId}-size`}
				>
					<Input id={`${formId}-size`} value={form.defaultSize} onValueChange={(value) => set("defaultSize", value)} />
				</PreferenceRow>
				<PreferenceRow
					label={t.t("max_count")}
					hint={t.t("max_count_hint")}
					htmlFor={`${formId}-max-count`}
				>
					<Input id={`${formId}-max-count`} value={form.maxCount} onValueChange={(value) => set("maxCount", value)} />
				</PreferenceRow>
				<SaveBar
					dirtyCount={dirtyCount}
					name={t.t("panel_image_generation")}
					saving={saving}
					saveLabel={t.t("save")}
					onDiscard={() => setForm(baseline)}
					onSave={save}
				/>
			</PluginSection>

			<PluginSection
				title={t.t("available_models")}
				actions={
					<Button disabled={loadingModels} leadingIcon={loadingModels ? <Spinner size={14} label={t.t("loading_models")} /> : <RefreshCw />} size="sm" variant="secondary" onClick={() => void loadModels()}>
						{t.t("refresh_models")}
					</Button>
				}
			>
				<div className="p-4">
					<div className="mb-2 text-xs text-muted-foreground">
						{t.t("models_count", { count: models.length })}
					</div>
					{loadingModels ? (
						<div className="text-xs text-muted-foreground">{t.t("loading_models")}</div>
					) : models.length === 0 ? (
						<EmptyState title={t.t("no_models")} />
					) : (
						<ul className="space-y-1 text-xs">
							{models.map((model) => (
								<li
									key={`${model.providerId}:${model.id}`}
									className="flex flex-wrap items-baseline gap-x-2 border-b border-border py-1.5 last:border-b-0"
								>
									<span className="font-mono">{model.providerId}</span>
									<span className="min-w-0 break-all">{model.id}</span>
									<span className="text-muted-foreground">{model.capabilities.join(", ")}</span>
								</li>
							))}
						</ul>
					)}
				</div>
			</PluginSection>

			<PluginSection title={panel.plugin.name}>
				<div className="p-4 text-xs text-muted-foreground">
					{t.t("plugin_identity", { id: panel.plugin.id, version: panel.plugin.version })}
				</div>
			</PluginSection>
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
			component: ImageGenerationPanel,
			icon: "image",
			id: "image-generation",
			rendersConfig: true,
			title: (t) => t("panel_image_generation"),
		},
	],
});
