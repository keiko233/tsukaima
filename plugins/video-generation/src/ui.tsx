"use client";

import {
	Button,
	EmptyState,
	Input,
	PluginPage,
	PluginSection,
	PreferenceRow,
	SaveBar,
	SegmentedControl,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Spinner,
	StatusIcon,
	Switch,
	Textarea,
	definePluginUi,
	usePluginConfig,
	usePluginI18n,
	usePluginPanel,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { i18n } from "./i18n.ts";
import {
	VIDEO_GENERATION_PLUGIN_ID,
	VIDEO_GENERATION_RPC_CANCEL_TASK,
	VIDEO_GENERATION_RPC_LIST_MODELS,
	VIDEO_GENERATION_RPC_LIST_TASKS,
} from "./manifest.ts";
import {
	countFormDiffs,
	formFromConfig,
	parseModels,
	parseTasks,
	readMode,
	taskStatusKey,
	type FormState,
	type ModelRow,
	type TaskRow,
} from "./ui-helpers.ts";

const LIST_MODELS_RPC = `${VIDEO_GENERATION_PLUGIN_ID}.${VIDEO_GENERATION_RPC_LIST_MODELS}`;
const LIST_TASKS_RPC = `${VIDEO_GENERATION_PLUGIN_ID}.${VIDEO_GENERATION_RPC_LIST_TASKS}`;
const CANCEL_TASK_RPC = `${VIDEO_GENERATION_PLUGIN_ID}.${VIDEO_GENERATION_RPC_CANCEL_TASK}`;
const AUTO_VALUE = "__auto__";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function VideoGenerationPanel() {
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
	const [tasks, setTasks] = useState<readonly TaskRow[]>([]);
	const [loadingModels, setLoadingModels] = useState(true);
	const [loadingTasks, setLoadingTasks] = useState(true);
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

	const loadTasks = useCallback(async () => {
		setLoadingTasks(true);
		try {
			setTasks(parseTasks(await rpc.call(LIST_TASKS_RPC, { limit: 20 })));
		} catch (error) {
			toast.error(t.t("loading_tasks"), errorMessage(error));
			setTasks([]);
		} finally {
			setLoadingTasks(false);
		}
	}, [rpc, t, toast]);

	useEffect(() => {
		void loadModels();
	}, [loadModels, form.mode]);

	useEffect(() => {
		void loadTasks();
	}, [loadTasks]);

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
			const duration = Number.parseInt(form.defaultDurationSeconds, 10);
			const pollAfter = Number.parseInt(form.pollAfterMs, 10);
			const maxWait = Number.parseInt(form.maxWaitMs, 10);
			await config.save({
				defaultAspectRatio: form.defaultAspectRatio.trim() || null,
				defaultDurationSeconds: Number.isFinite(duration) && duration >= 1 ? duration : null,
				defaultResolution: form.defaultResolution.trim() || null,
				enabled: form.enabled,
				generateToolDescription: form.generateToolDescription.trim() || null,
				maxWaitMs: Number.isFinite(maxWait) ? Math.max(10_000, maxWait) : 600_000,
				mode: form.mode,
				modelId: form.modelId.trim() || null,
				pollAfterMs: Number.isFinite(pollAfter) ? Math.max(500, pollAfter) : 3_000,
				promptConstraints: form.promptConstraints.trim() || null,
				providerId: form.providerId.trim() || null,
				statusToolDescription: form.statusToolDescription.trim() || null,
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

	const cancelTask = async (taskId: string): Promise<void> => {
		try {
			await rpc.call(CANCEL_TASK_RPC, { taskId });
			toast.success(t.t("cancelled"));
		} catch (error) {
			toast.error(t.t("cancel_failed"), errorMessage(error));
		}
		await loadTasks();
	};

	const modeOptions = [
		{ label: t.t("mode_auto"), value: "auto" },
		{ label: t.t("mode_api"), value: "api" },
		{ label: t.t("mode_acp"), value: "acp" },
	];
	const dirtyCount = countFormDiffs(form, baseline);

	return (
		<PluginPage description={t.t("plugin_description")} title={t.t("panel_video_generation")}>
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
					label={t.t("generate_tool_description")}
					hint={t.t("generate_tool_description_hint")}
					htmlFor={`${formId}-generate-description`}
				>
					<Textarea
						id={`${formId}-generate-description`}
						rows={3}
						value={form.generateToolDescription}
						onValueChange={(value) => set("generateToolDescription", value)}
					/>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("status_tool_description")}
					hint={t.t("status_tool_description_hint")}
					htmlFor={`${formId}-status-description`}
				>
					<Textarea
						id={`${formId}-status-description`}
						rows={2}
						value={form.statusToolDescription}
						onValueChange={(value) => set("statusToolDescription", value)}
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
					label={t.t("default_resolution")}
					hint={t.t("default_resolution_hint")}
					htmlFor={`${formId}-resolution`}
				>
					<Input id={`${formId}-resolution`} value={form.defaultResolution} onValueChange={(value) => set("defaultResolution", value)} />
				</PreferenceRow>
				<PreferenceRow
					label={t.t("default_duration_seconds")}
					hint={t.t("default_duration_seconds_hint")}
					htmlFor={`${formId}-duration`}
				>
					<Input id={`${formId}-duration`} value={form.defaultDurationSeconds} onValueChange={(value) => set("defaultDurationSeconds", value)} />
				</PreferenceRow>
				<PreferenceRow
					label={t.t("poll_after_ms")}
					hint={t.t("poll_after_ms_hint")}
					htmlFor={`${formId}-poll`}
				>
					<Input id={`${formId}-poll`} value={form.pollAfterMs} onValueChange={(value) => set("pollAfterMs", value)} />
				</PreferenceRow>
				<PreferenceRow
					label={t.t("max_wait_ms")}
					hint={t.t("max_wait_ms_hint")}
					htmlFor={`${formId}-max-wait`}
				>
					<Input id={`${formId}-max-wait`} value={form.maxWaitMs} onValueChange={(value) => set("maxWaitMs", value)} />
				</PreferenceRow>
				<SaveBar
					dirtyCount={dirtyCount}
					name={t.t("panel_video_generation")}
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

			<PluginSection
				title={t.t("recent_tasks")}
				actions={
					<Button disabled={loadingTasks} leadingIcon={loadingTasks ? <Spinner size={14} label={t.t("loading_tasks")} /> : <RefreshCw />} size="sm" variant="secondary" onClick={() => void loadTasks()}>
						{t.t("refresh_tasks")}
					</Button>
				}
			>
				<div className="p-4">
					{loadingTasks ? (
						<div className="text-xs text-muted-foreground">{t.t("loading_tasks")}</div>
					) : tasks.length === 0 ? (
						<EmptyState title={t.t("no_tasks")} />
					) : (
						<ul className="space-y-1 text-xs">
							{tasks.map((task) => (
								<li
									key={task.taskId}
									className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border py-1.5 last:border-b-0"
								>
									<StatusIcon state={taskStatusKey(task.status)} size={14} label={task.status} />
									<span className="min-w-0 break-all font-mono">{task.taskId}</span>
									<span className="text-muted-foreground">
										{task.providerId ?? "—"} · {task.modelId ?? "—"}
									</span>
									<span className="text-muted-foreground">
										{t.t("status")}: {task.status} · {t.t("attempts")}: {task.attempts}
									</span>
									{task.status === "pending" || task.status === "running" ? (
										<Button leadingIcon={<X />} size="sm" variant="ghost" onClick={() => void cancelTask(task.taskId)}>
											{t.t("cancel")}
										</Button>
									) : null}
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
	icon: "film",
	panels: [
		{
			component: VideoGenerationPanel,
			icon: "film",
			id: "video-generation",
			rendersConfig: true,
			title: (t) => t("panel_video_generation"),
		},
	],
});
