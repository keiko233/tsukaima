"use client";

import {
	Button,
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
	EditorialSwitch,
	EmptyState,
	Input,
	PluginPage,
	PluginSection,
	PreferenceRow,
	SegmentedControl,
	Spinner,
	StatusIcon,
	type StatusKey,
	definePluginUi,
	usePluginConfig,
	usePluginI18n,
	usePluginPanel,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { RefreshCw, Save, X } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { VIDEO_GENERATION_MODES, type VideoGenerationMode } from "./config.ts";
import { i18n } from "./i18n.ts";
import {
	VIDEO_GENERATION_PLUGIN_ID,
	VIDEO_GENERATION_RPC_CANCEL_TASK,
	VIDEO_GENERATION_RPC_LIST_MODELS,
	VIDEO_GENERATION_RPC_LIST_TASKS,
} from "./manifest.ts";

const LIST_MODELS_RPC = `${VIDEO_GENERATION_PLUGIN_ID}.${VIDEO_GENERATION_RPC_LIST_MODELS}`;
const LIST_TASKS_RPC = `${VIDEO_GENERATION_PLUGIN_ID}.${VIDEO_GENERATION_RPC_LIST_TASKS}`;
const CANCEL_TASK_RPC = `${VIDEO_GENERATION_PLUGIN_ID}.${VIDEO_GENERATION_RPC_CANCEL_TASK}`;
const AUTO_VALUE = "__auto__";

interface ModelRow {
	readonly id: string;
	readonly name?: string;
	readonly providerId: string;
	readonly capabilities: readonly string[];
}

interface TaskRow {
	readonly attempts: number;
	readonly jobId: string | null;
	readonly modelId: string | null;
	readonly providerId: string | null;
	readonly status: string;
	readonly taskId: string;
}

interface FormState {
	readonly defaultAspectRatio: string;
	readonly defaultDurationSeconds: string;
	readonly defaultResolution: string;
	readonly enabled: boolean;
	readonly generateToolDescription: string;
	readonly maxWaitMs: string;
	readonly mode: VideoGenerationMode;
	readonly modelId: string;
	readonly pollAfterMs: string;
	readonly promptConstraints: string;
	readonly providerId: string;
	readonly statusToolDescription: string;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function readText(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function readNumberText(value: unknown, fallback: string): string {
	return typeof value === "number" && Number.isFinite(value) ? String(value) : fallback;
}

function readMode(value: unknown): VideoGenerationMode {
	return VIDEO_GENERATION_MODES.includes(value as VideoGenerationMode)
		? (value as VideoGenerationMode)
		: "auto";
}

function formFromConfig(config: Record<string, unknown>): FormState {
	return {
		defaultAspectRatio: readText(config.defaultAspectRatio),
		defaultDurationSeconds: readNumberText(config.defaultDurationSeconds, ""),
		defaultResolution: readText(config.defaultResolution),
		enabled: config.enabled !== false,
		generateToolDescription: readText(config.generateToolDescription),
		maxWaitMs: readNumberText(config.maxWaitMs, "600000"),
		mode: readMode(config.mode),
		modelId: readText(config.modelId),
		pollAfterMs: readNumberText(config.pollAfterMs, "3000"),
		promptConstraints: readText(config.promptConstraints),
		providerId: readText(config.providerId),
		statusToolDescription: readText(config.statusToolDescription),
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

function parseTasks(value: unknown): readonly TaskRow[] {
	if (typeof value !== "object" || value === null || !("tasks" in value)) return [];
	const tasks = (value as { tasks?: unknown }).tasks;
	if (!Array.isArray(tasks)) return [];
	const rows: TaskRow[] = [];
	for (const entry of tasks) {
		if (typeof entry !== "object" || entry === null) continue;
		const row = entry as Record<string, unknown>;
		if (typeof row.taskId !== "string") continue;
		rows.push({
			attempts: typeof row.attempts === "number" ? row.attempts : 0,
			jobId: typeof row.jobId === "string" ? row.jobId : null,
			modelId: typeof row.modelId === "string" ? row.modelId : null,
			providerId: typeof row.providerId === "string" ? row.providerId : null,
			status: typeof row.status === "string" ? row.status : "unknown",
			taskId: row.taskId,
		});
	}
	return rows;
}

function taskStatusKey(status: string): StatusKey {
	if (status === "completed") return "ok";
	if (status === "failed") return "bad";
	if (status === "running") return "run";
	if (status === "pending") return "queue";
	if (status === "cancelled") return "off";
	return "unknown";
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
	const [models, setModels] = useState<readonly ModelRow[]>([]);
	const [tasks, setTasks] = useState<readonly TaskRow[]>([]);
	const [loadingModels, setLoadingModels] = useState(true);
	const [loadingTasks, setLoadingTasks] = useState(true);
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		setForm(formFromConfig(config.value));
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

	const save = async (): Promise<void> => {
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
			toast.success(t.t("saved"));
			await panel.refresh();
			await loadModels();
		} catch (error) {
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

	return (
		<PluginPage description={t.t("plugin_description")} title={t.t("panel_video_generation")}>
			<PluginSection title={t.t("settings")}>
				<PreferenceRow label={t.t("enabled")} hint={t.t("enabled_hint")} htmlFor={`${formId}-enabled`}>
					<EditorialSwitch
						id={`${formId}-enabled`}
						checked={form.enabled}
						onCheckedChange={(checked) => set("enabled", checked)}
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
					<EditorialSelect
						value={form.providerId === "" ? AUTO_VALUE : form.providerId}
						onValueChange={(value) => {
							set("providerId", value === AUTO_VALUE ? "" : value);
							set("modelId", "");
						}}
					>
						<EditorialSelectTrigger aria-label={t.t("provider")} id={`${formId}-provider`}>
							<EditorialSelectValue />
						</EditorialSelectTrigger>
						<EditorialSelectContent>
							<EditorialSelectItem value={AUTO_VALUE}>{t.t("provider_auto")}</EditorialSelectItem>
							{providers.map((providerId) => (
								<EditorialSelectItem key={providerId} value={providerId}>
									{providerId}
								</EditorialSelectItem>
							))}
						</EditorialSelectContent>
					</EditorialSelect>
				</PreferenceRow>
				<PreferenceRow label={t.t("model")} hint={t.t("model_hint")} htmlFor={`${formId}-model`}>
					<EditorialSelect
						value={form.modelId === "" ? AUTO_VALUE : form.modelId}
						onValueChange={(value) => set("modelId", value === AUTO_VALUE ? "" : value)}
					>
						<EditorialSelectTrigger aria-label={t.t("model")} id={`${formId}-model`}>
							<EditorialSelectValue />
						</EditorialSelectTrigger>
						<EditorialSelectContent>
							<EditorialSelectItem value={AUTO_VALUE}>{t.t("model_auto")}</EditorialSelectItem>
							{modelsForProvider.map((model) => (
								<EditorialSelectItem key={`${model.providerId}:${model.id}`} value={model.id}>
									{model.name === undefined ? model.id : `${model.name} (${model.id})`}
								</EditorialSelectItem>
							))}
						</EditorialSelectContent>
					</EditorialSelect>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("generate_tool_description")}
					hint={t.t("generate_tool_description_hint")}
					htmlFor={`${formId}-generate-description`}
				>
					<textarea
						id={`${formId}-generate-description`}
						className="min-h-24 w-full rounded-md border border-border bg-background px-2.5 py-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
						value={form.generateToolDescription}
						onChange={(event) => set("generateToolDescription", event.target.value)}
					/>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("status_tool_description")}
					hint={t.t("status_tool_description_hint")}
					htmlFor={`${formId}-status-description`}
				>
					<textarea
						id={`${formId}-status-description`}
						className="min-h-16 w-full rounded-md border border-border bg-background px-2.5 py-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
						value={form.statusToolDescription}
						onChange={(event) => set("statusToolDescription", event.target.value)}
					/>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("prompt_constraints")}
					hint={t.t("prompt_constraints_hint")}
					htmlFor={`${formId}-constraints`}
				>
					<textarea
						id={`${formId}-constraints`}
						className="min-h-24 w-full rounded-md border border-border bg-background px-2.5 py-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
						value={form.promptConstraints}
						onChange={(event) => set("promptConstraints", event.target.value)}
					/>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("default_aspect_ratio")}
					hint={t.t("default_aspect_ratio_hint")}
					htmlFor={`${formId}-aspect`}
				>
					<Input
						id={`${formId}-aspect`}
						value={form.defaultAspectRatio}
						onChange={(value) => set("defaultAspectRatio", value)}
					/>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("default_resolution")}
					hint={t.t("default_resolution_hint")}
					htmlFor={`${formId}-resolution`}
				>
					<Input
						id={`${formId}-resolution`}
						value={form.defaultResolution}
						onChange={(value) => set("defaultResolution", value)}
					/>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("default_duration_seconds")}
					hint={t.t("default_duration_seconds_hint")}
					htmlFor={`${formId}-duration`}
				>
					<Input
						id={`${formId}-duration`}
						value={form.defaultDurationSeconds}
						onChange={(value) => set("defaultDurationSeconds", value)}
					/>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("poll_after_ms")}
					hint={t.t("poll_after_ms_hint")}
					htmlFor={`${formId}-poll`}
				>
					<Input
						id={`${formId}-poll`}
						value={form.pollAfterMs}
						onChange={(value) => set("pollAfterMs", value)}
					/>
				</PreferenceRow>
				<PreferenceRow
					label={t.t("max_wait_ms")}
					hint={t.t("max_wait_ms_hint")}
					htmlFor={`${formId}-max-wait`}
				>
					<Input
						id={`${formId}-max-wait`}
						value={form.maxWaitMs}
						onChange={(value) => set("maxWaitMs", value)}
					/>
				</PreferenceRow>
				<div className="mt-3 flex justify-end">
					<Button disabled={saving} leadingIcon={<Save />} size="sm" onClick={() => void save()}>
						{t.t("save")}
					</Button>
				</div>
			</PluginSection>

			<PluginSection title={t.t("available_models")}>
				<div className="mb-2 flex items-center justify-between gap-2">
					<span className="text-xs text-muted-foreground">
						{t.t("models_count", { count: models.length })}
					</span>
					<Button
						disabled={loadingModels}
						leadingIcon={loadingModels ? <Spinner size={14} label={t.t("loading_models")} /> : <RefreshCw />}
						size="xs"
						variant="secondary"
						onClick={() => void loadModels()}
					>
						{t.t("refresh_models")}
					</Button>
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
								className="flex flex-wrap items-baseline gap-x-2 border-b border-border py-1 last:border-b-0"
							>
								<span className="font-mono">{model.providerId}</span>
								<span className="min-w-0 break-all">{model.id}</span>
								<span className="text-muted-foreground">{model.capabilities.join(", ")}</span>
							</li>
						))}
					</ul>
				)}
			</PluginSection>

			<PluginSection title={t.t("recent_tasks")}>
				<div className="mb-2 flex justify-end">
					<Button
						disabled={loadingTasks}
						leadingIcon={loadingTasks ? <Spinner size={14} label={t.t("loading_tasks")} /> : <RefreshCw />}
						size="xs"
						variant="secondary"
						onClick={() => void loadTasks()}
					>
						{t.t("refresh_tasks")}
					</Button>
				</div>
				{loadingTasks ? (
					<div className="text-xs text-muted-foreground">{t.t("loading_tasks")}</div>
				) : tasks.length === 0 ? (
					<EmptyState title={t.t("no_tasks")} />
				) : (
					<ul className="space-y-1 text-xs">
						{tasks.map((task) => (
							<li
								key={task.taskId}
								className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border py-1 last:border-b-0"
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
									<Button
										leadingIcon={<X />}
										size="xs"
										variant="ghost"
										onClick={() => void cancelTask(task.taskId)}
									>
										{t.t("cancel")}
									</Button>
								) : null}
							</li>
						))}
					</ul>
				)}
			</PluginSection>

			<PluginSection title={panel.plugin.name}>
				<div className="text-xs text-muted-foreground">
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
	panels: [
		{
			component: VideoGenerationPanel,
			icon: "activity",
			id: "video-generation",
			title: (t) => t("panel_video_generation"),
		},
	],
});
