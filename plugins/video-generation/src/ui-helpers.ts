import { VIDEO_GENERATION_MODES, type VideoGenerationMode } from "./config.ts";

export type VideoTaskStatusKey = "ok" | "bad" | "run" | "queue" | "off" | "unknown";

export interface ModelRow {
	readonly id: string;
	readonly name?: string;
	readonly providerId: string;
	readonly capabilities: readonly string[];
}

export interface TaskRow {
	readonly attempts: number;
	readonly jobId: string | null;
	readonly modelId: string | null;
	readonly providerId: string | null;
	readonly status: string;
	readonly taskId: string;
}

export interface FormState {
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

function readText(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function readNumberText(value: unknown, fallback: string): string {
	return typeof value === "number" && Number.isFinite(value) ? String(value) : fallback;
}

export function readMode(value: unknown): VideoGenerationMode {
	return VIDEO_GENERATION_MODES.includes(value as VideoGenerationMode)
		? (value as VideoGenerationMode)
		: "auto";
}

export function formFromConfig(config: Record<string, unknown>): FormState {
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

export function countFormDiffs(form: FormState, baseline: FormState): number {
	let count = 0;
	for (const key of Object.keys(form) as (keyof FormState)[]) {
		if (key === "enabled") continue;
		if (form[key] !== baseline[key]) count += 1;
	}
	return count;
}

export function parseModels(value: unknown): readonly ModelRow[] {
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

export function parseTasks(value: unknown): readonly TaskRow[] {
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

export function taskStatusKey(status: string): VideoTaskStatusKey {
	if (status === "completed") return "ok";
	if (status === "failed") return "bad";
	if (status === "running") return "run";
	if (status === "pending") return "queue";
	if (status === "cancelled") return "off";
	return "unknown";
}
