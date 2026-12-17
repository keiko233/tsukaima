/** Capability tag -> concise chip, in display order. Unknown tags fall through as-is. */
export const MODEL_CAPABILITY_CHIPS: Readonly<Record<string, string>> = {
	"audio-input": "audio",
	"audio.live_duplex": "duplex",
	"audio.live_interactive": "live",
	"audio.transcribe": "stt",
	"audio.tts": "tts",
	"decision.choice": "decision",
	embedding: "embed",
	"image.edit": "img-edit",
	"image.generate": "img-gen",
	"media.understand": "understand",
	reasoning: "reasoning",
	"chat.sidechat": "sidechat",
	thinking: "thinking",
	"tool-use": "tools",
	"video.generate": "vid-gen",
	"video.image2video": "img2vid",
	"video-input": "video",
	vision: "vision",
};

/** Reduce raw capability tags to short chips, dropping tags that carry no new information. */
export function capabilityChips(capabilities: readonly string[]): readonly string[] {
	const chips = new Set<string>();
	for (const capability of capabilities) {
		const chip = MODEL_CAPABILITY_CHIPS[capability];
		if (chip === undefined) continue;
		if (chip === "thinking") continue;
		chips.add(chip);
	}
	return [...chips];
}

/** One row's worth of model identity and capability metadata. */
export interface CompactModelSummary {
	readonly id: string;
	readonly name?: string | undefined;
	readonly enabled: boolean;
	readonly contextWindow?: number | undefined;
	readonly free?: boolean | undefined;
	readonly modelType?: string | undefined;
	readonly apiMode?: string | undefined;
	readonly vendor?: string | undefined;
	/** Capability tags already reduced to display chips (`tools`, `vision`, ...). */
	readonly chips: readonly string[];
}

/** `128000` -> `128k`, `1000000` -> `1.0M`. */
export function formatContextWindow(value: number | undefined): string | undefined {
	if (value === undefined || !Number.isFinite(value) || value <= 0) return undefined;
	if (value >= 1_000_000) {
		const millions = value / 1_000_000;
		return `${millions >= 10 ? Math.round(millions) : millions.toFixed(1)}M`;
	}
	if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
	return String(Math.round(value));
}

export type ModelListFilterId =
	| "all"
	| "enabled"
	| "chat"
	| "reasoning"
	| "multimodal"
	| "decision"
	| "embedding"
	| "image"
	| "video"
	| "audio";

export interface ModelListFilter {
	readonly id: ModelListFilterId;
	readonly label: string;
	/** Chip or capability tag that satisfies the filter; `undefined` matches everything. */
	readonly match?: (model: CompactModelSummary) => boolean;
}

const hasChip = (model: CompactModelSummary, ...chips: readonly string[]): boolean =>
	chips.some((chip) => model.chips.includes(chip));

/** The shared filter set. Every plugin list uses it so operators learn one vocabulary. */
export function modelListFilters(labels: {
	readonly all: string;
	readonly audio: string;
	readonly chat: string;
	readonly decision: string;
	readonly embedding: string;
	readonly enabled: string;
	readonly image: string;
	readonly multimodal: string;
	readonly reasoning: string;
	readonly video: string;
}): readonly ModelListFilter[] {
	return [
		{ id: "all", label: labels.all },
		{ id: "enabled", label: labels.enabled, match: (model) => model.enabled },
		{
			id: "chat",
			label: labels.chat,
			match: (model) => model.modelType === undefined || model.modelType === "chat",
		},
		{ id: "reasoning", label: labels.reasoning, match: (model) => hasChip(model, "reasoning") },
		{
			id: "multimodal",
			label: labels.multimodal,
			match: (model) => hasChip(model, "vision", "audio", "video"),
		},
		{ id: "decision", label: labels.decision, match: (model) => hasChip(model, "decision") },
		{ id: "embedding", label: labels.embedding, match: (model) => hasChip(model, "embed") },
		{ id: "image", label: labels.image, match: (model) => hasChip(model, "img-gen") },
		{ id: "video", label: labels.video, match: (model) => hasChip(model, "vid-gen") },
		{
			id: "audio",
			label: labels.audio,
			match: (model) => hasChip(model, "audio", "tts", "stt", "duplex", "live"),
		},
	];
}

export function filterModels(
	models: readonly CompactModelSummary[],
	filterId: ModelListFilterId,
	filters: readonly ModelListFilter[],
	query: string,
): readonly CompactModelSummary[] {
	const filter = filters.find((candidate) => candidate.id === filterId);
	const normalized = query.trim().toLowerCase();
	return models.filter((model) => {
		if (filter?.match !== undefined && !filter.match(model)) return false;
		if (normalized.length === 0) return true;
		return (
			model.id.toLowerCase().includes(normalized) ||
			model.name?.toLowerCase().includes(normalized) === true ||
			model.vendor?.toLowerCase().includes(normalized) === true ||
			model.chips.some((chip) => chip.toLowerCase().includes(normalized))
		);
	});
}

export type ModelGroupBy = "none" | "vendor" | "modelType";

export interface ModelGroup {
	readonly key: string;
	readonly label: string;
	readonly models: readonly CompactModelSummary[];
}

/** Group by vendor or model type; `none` keeps catalog order in a single group. */
export function groupModels(
	models: readonly CompactModelSummary[],
	groupBy: ModelGroupBy,
	unknownLabel: string,
): readonly ModelGroup[] {
	if (groupBy === "none") {
		return [{ key: "all", label: unknownLabel, models }];
	}
	const groups = new Map<string, CompactModelSummary[]>();
	for (const model of models) {
		const raw = groupBy === "vendor" ? model.vendor : model.modelType;
		const key = raw === undefined || raw.trim().length === 0 ? unknownLabel : raw;
		const bucket = groups.get(key);
		if (bucket === undefined) groups.set(key, [model]);
		else bucket.push(model);
	}
	return [...groups.entries()]
		.toSorted(([a], [b]) => a.localeCompare(b))
		.map(([key, grouped]) => ({ key, label: key, models: grouped }));
}
