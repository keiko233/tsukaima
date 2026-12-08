"use client";

import {
	Alert,
	Button,
	CompactModelRow,
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
	EditorialSwitch,
	EmptyState,
	Field,
	Input,
	ModelGroupSection,
	ModelListToolbar,
	PluginPage,
	PluginSection,
	PreferenceRow,
	capabilityChips,
	definePluginUi,
	filterModels,
	groupModels,
	modelListFilters,
	useModelListState,
	usePluginConfig,
	usePluginI18n,
	usePluginPanel,
	usePluginRpc,
	usePluginToast,
	type CompactModelSummary,
} from "@tsukaima/sdk/ui";
import { Plus, RefreshCw, Save, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import {
	createOpenAiCompatibleModel,
	modelCapabilities,
	openAiCompatibleApiModeSchema,
	openAiCompatibleClassifierApiSchema,
	openAiCompatibleModelTypeSchema,
	openAiCompatibleProfileSchema,
	openAiCompatibleReasoningLevelSchema,
	readOpenAiCompatibleModels,
	resolveModelApiMode,
	type OpenAiCompatibleApiMode,
	type OpenAiCompatibleModel,
} from "./config.ts";
import { syncOpenAiCompatibleModels, type DiscoveredModels } from "./discovery.ts";
import { i18n } from "./i18n.ts";
import { OPENAI_COMPATIBLE_DISCOVER_RPC } from "./manifest.ts";

function stringValue(value: unknown): string {
	return typeof value === "string" ? value : "";
}

interface ProfileDraft {
	readonly id: string;
	readonly name?: string;
	readonly enabled: boolean;
	readonly baseUrl: string;
	readonly apiMode: OpenAiCompatibleApiMode;
	readonly models: readonly OpenAiCompatibleModel[];
}

function readDraftApiMode(value: unknown): OpenAiCompatibleApiMode {
	const parsed = openAiCompatibleApiModeSchema.safeParse(value);
	return parsed.success ? parsed.data : "inherit";
}

function readDraftProfiles(raw: Record<string, unknown>): readonly ProfileDraft[] {
	const profiles: ProfileDraft[] = [];
	const seen = new Set<string>();
	const legacyApiMode = readDraftApiMode(raw.apiMode);
	for (const candidate of Array.isArray(raw.profiles) ? raw.profiles : []) {
		if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) continue;
		const entry = candidate as Record<string, unknown>;
		const id = typeof entry.id === "string" ? entry.id.trim() : "";
		if (id.length === 0 || seen.has(id)) continue;
		seen.add(id);
		const name = stringValue(entry.name).trim();
		profiles.push({
			apiMode: readDraftApiMode(entry.apiMode) ?? legacyApiMode,
			baseUrl: stringValue(entry.baseUrl),
			enabled: typeof entry.enabled === "boolean" ? entry.enabled : true,
			id,
			models: readOpenAiCompatibleModels(entry),
			...(name.length === 0 ? {} : { name }),
		});
	}
	const hasDefault = profiles.some((profile) => profile.id === "default");
	const hasLegacyFields =
		stringValue(raw.baseUrl).trim().length > 0 ||
		Array.isArray(raw.models) ||
		stringValue(raw.modelId).trim().length > 0;
	if (!hasDefault && hasLegacyFields) {
		profiles.unshift({
			apiMode: legacyApiMode,
			baseUrl: stringValue(raw.baseUrl),
			enabled: true,
			id: "default",
			models: readOpenAiCompatibleModels(raw),
		});
	}
	if (profiles.length === 0) {
		return [{ apiMode: "inherit", baseUrl: "", enabled: true, id: "default", models: [] }];
	}
	return profiles;
}

function nextProfileId(profiles: readonly ProfileDraft[]): string {
	const ids = new Set(profiles.map((profile) => profile.id));
	let index = 1;
	while (ids.has(`endpoint-${index}`)) index += 1;
	return `endpoint-${index}`;
}

/** Row identity + chips for the shared compact list. */
function toCompactSummary(model: OpenAiCompatibleModel): CompactModelSummary {
	return {
		apiMode: model.apiMode,
		chips: capabilityChips(modelCapabilities(model)),
		contextWindow: model.contextWindow,
		enabled: model.enabled,
		...(model.free === undefined ? {} : { free: model.free }),
		id: model.id,
		modelType: model.modelType,
		...(model.name === undefined ? {} : { name: model.name }),
		...(model.vendor === undefined ? {} : { vendor: model.vendor }),
	};
}

function optionalNumber(raw: string, minimum: number, maximum: number): number | undefined {
	const value = raw.trim().length === 0 ? Number.NaN : Number(raw);
	if (!Number.isFinite(value)) return undefined;
	return Math.min(maximum, Math.max(minimum, value));
}

function CapabilityButton({
	active,
	label,
	onClick,
}: {
	active: boolean;
	label: string;
	onClick: () => void;
}) {
	return (
		<Button
			size="xs"
			variant="ghost"
			className="rounded-full bg-muted text-muted-foreground aria-pressed:bg-accent-soft aria-pressed:text-accent-ink"
			aria-pressed={active}
			onClick={onClick}
		>
			{label}
		</Button>
	);
}

function ModelRow({
	expanded,
	isDefault,
	model,
	profileApiMode,
	onChange,
	onRemove,
	onToggleExpanded,
}: {
	expanded: boolean;
	isDefault: boolean;
	model: OpenAiCompatibleModel;
	profileApiMode: OpenAiCompatibleApiMode;
	onChange: (next: OpenAiCompatibleModel) => void;
	onRemove: () => void;
	onToggleExpanded: () => void;
}) {
	const t = usePluginI18n();
	const [contextWindow, setContextWindow] = useState(String(model.contextWindow));
	const [maxOutputTokens, setMaxOutputTokens] = useState(String(model.maxOutputTokens));
	const [temperature, setTemperature] = useState(model.temperature?.toString() ?? "");
	const [topP, setTopP] = useState(model.topP?.toString() ?? "");
	const [stopSequences, setStopSequences] = useState((model.stop ?? []).join(", "));
	const [requestTimeoutMs, setRequestTimeoutMs] = useState(
		model.requestTimeoutMs?.toString() ?? "",
	);
	const [customCapabilities, setCustomCapabilities] = useState(model.capabilities.join(", "));
	const capabilitiesKey = model.capabilities.join("\u0000");
	const stopKey = (model.stop ?? []).join("\u0000");

	useEffect(() => {
		setContextWindow(String(model.contextWindow));
		setMaxOutputTokens(String(model.maxOutputTokens));
		setTemperature(model.temperature?.toString() ?? "");
		setTopP(model.topP?.toString() ?? "");
		setStopSequences((model.stop ?? []).join(", "));
		setRequestTimeoutMs(model.requestTimeoutMs?.toString() ?? "");
		setCustomCapabilities(model.capabilities.join(", "));
	}, [
		capabilitiesKey,
		model.contextWindow,
		model.maxOutputTokens,
		model.temperature,
		model.topP,
		model.requestTimeoutMs,
		stopKey,
	]);

	const updateTemperature = (raw: string) => {
		const value = optionalNumber(raw, 0, 2);
		const { temperature: _previous, ...rest } = model;
		setTemperature(value === undefined ? "" : String(value));
		onChange(value === undefined ? rest : { ...rest, temperature: value });
	};
	const updateTopP = (raw: string) => {
		const value = optionalNumber(raw, 0.01, 1);
		const { topP: _previous, ...rest } = model;
		setTopP(value === undefined ? "" : String(value));
		onChange(value === undefined ? rest : { ...rest, topP: value });
	};
	const updateStopSequences = (raw: string) => {
		const values = [
			...new Set(
				raw
					.split(",")
					.map((entry) => entry.trim())
					.filter((entry) => entry.length > 0),
			),
		].slice(0, 4);
		const { stop: _previous, ...rest } = model;
		setStopSequences(values.join(", "));
		onChange(values.length === 0 ? rest : { ...rest, stop: values });
	};
	const updateRequestTimeout = (raw: string) => {
		const value = optionalNumber(raw, 1_000, 600_000);
		const { requestTimeoutMs: _previous, ...rest } = model;
		setRequestTimeoutMs(value === undefined ? "" : String(value));
		onChange(value === undefined ? rest : { ...rest, requestTimeoutMs: Math.round(value) });
	};

	return (
		<CompactModelRow
			defaultLabel={t.t("default_model")}
			detailsLabel={t.t("model_details")}
			enableLabel={t.t("model_enabled")}
			expanded={expanded}
			hideDetailsLabel={t.t("model_hide_details")}
			isDefault={isDefault}
			model={toCompactSummary(model)}
			removeLabel={t.t("remove_model")}
			onRemove={onRemove}
			onToggleEnabled={(enabled) => onChange({ ...model, enabled })}
			onToggleExpanded={onToggleExpanded}
		>
			<div className="flex flex-wrap items-center gap-2">
				<CapabilityButton
					active={model.supportsTools}
					label={t.t("capability_tools")}
					onClick={() => onChange({ ...model, supportsTools: !model.supportsTools })}
				/>
				<CapabilityButton
					active={model.supportsReasoning}
					label={t.t("capability_reasoning")}
					onClick={() => onChange({ ...model, supportsReasoning: !model.supportsReasoning })}
				/>
				<CapabilityButton
					active={model.supportsImage}
					label={t.t("capability_image")}
					onClick={() => onChange({ ...model, supportsImage: !model.supportsImage })}
				/>
				<CapabilityButton
					active={model.supportsImageGeneration}
					label={t.t("capability_image_generation")}
					onClick={() =>
						onChange({
							...model,
							supportsImageGeneration: !model.supportsImageGeneration,
						})
					}
				/>
				<CapabilityButton
					active={model.supportsVideoGeneration}
					label={t.t("capability_video_generation")}
					onClick={() =>
						onChange({
							...model,
							supportsVideoGeneration: !model.supportsVideoGeneration,
						})
					}
				/>
				<CapabilityButton
					active={model.supportsAudio}
					label={t.t("capability_audio")}
					onClick={() => onChange({ ...model, supportsAudio: !model.supportsAudio })}
				/>
				<CapabilityButton
					active={model.supportsVideoInput}
					label={t.t("capability_video_input")}
					onClick={() => onChange({ ...model, supportsVideoInput: !model.supportsVideoInput })}
				/>
				<CapabilityButton
					active={model.supportsTts || model.supportsAudioOutput}
					label={t.t("capability_audio_output")}
					onClick={() => onChange({ ...model, supportsTts: !model.supportsTts })}
				/>
				<CapabilityButton
					active={model.supportsTranscribe}
					label={t.t("capability_transcribe")}
					onClick={() => onChange({ ...model, supportsTranscribe: !model.supportsTranscribe })}
				/>
				<CapabilityButton
					active={model.supportsSidechat}
					label={t.t("capability_sidechat")}
					onClick={() => onChange({ ...model, supportsSidechat: !model.supportsSidechat })}
				/>
				{model.supportsReasoning ? (
					<div className="ms-auto flex items-center gap-2">
						<span className="text-[11px] text-muted-foreground">{t.t("reasoning_effort")}</span>
						<EditorialSelect
							value={model.defaultReasoningLevel}
							onValueChange={(value) =>
								onChange({
									...model,
									defaultReasoningLevel: openAiCompatibleReasoningLevelSchema.parse(value),
								})
							}
						>
							<EditorialSelectTrigger aria-label={t.t("reasoning_effort")} className="w-28">
								<EditorialSelectValue />
							</EditorialSelectTrigger>
							<EditorialSelectContent>
								{openAiCompatibleReasoningLevelSchema.options.map((level) => (
									<EditorialSelectItem key={level} value={level}>
										{level}
									</EditorialSelectItem>
								))}
							</EditorialSelectContent>
						</EditorialSelect>
					</div>
				) : null}
			</div>

			<div className="grid gap-3 sm:grid-cols-2">
				<Field label={t.t("context_window")}>
					<Input
						type="number"
						value={contextWindow}
						onBlur={() => {
							const value = Math.max(1, Number(contextWindow) || 1);
							setContextWindow(String(value));
							onChange({ ...model, contextWindow: value });
						}}
						onChange={setContextWindow}
					/>
				</Field>
				<Field label={t.t("max_output_tokens")}>
					<Input
						type="number"
						value={maxOutputTokens}
						onBlur={() => {
							const value = Math.max(1, Number(maxOutputTokens) || 1);
							setMaxOutputTokens(String(value));
							onChange({ ...model, maxOutputTokens: value });
						}}
						onChange={setMaxOutputTokens}
					/>
				</Field>
				<Field label={t.t("temperature")}>
					<Input
						type="number"
						min={0}
						max={2}
						step={0.05}
						value={temperature}
						onBlur={() => updateTemperature(temperature)}
						onChange={setTemperature}
					/>
				</Field>
				<Field label={t.t("top_p")}>
					<Input
						type="number"
						min={0.01}
						max={1}
						step={0.01}
						value={topP}
						onBlur={() => updateTopP(topP)}
						onChange={setTopP}
					/>
				</Field>
				<Field hint={t.t("stop_sequences_hint")} label={t.t("stop_sequences")}>
					<Input
						value={stopSequences}
						onBlur={() => updateStopSequences(stopSequences)}
						onChange={setStopSequences}
					/>
				</Field>
				<Field hint={t.t("request_timeout_hint")} label={t.t("request_timeout")}>
					<Input
						type="number"
						min={1_000}
						max={600_000}
						value={requestTimeoutMs}
						onBlur={() => updateRequestTimeout(requestTimeoutMs)}
						onChange={setRequestTimeoutMs}
					/>
				</Field>
				<Field hint={t.t("model_type_hint")} label={t.t("model_type")}>
					<EditorialSelect
						value={model.modelType}
						onValueChange={(value) =>
							onChange({ ...model, modelType: openAiCompatibleModelTypeSchema.parse(value) })
						}
					>
						<EditorialSelectTrigger aria-label={t.t("model_type")} className="w-full">
							<EditorialSelectValue />
						</EditorialSelectTrigger>
						<EditorialSelectContent>
							{openAiCompatibleModelTypeSchema.options.map((option) => (
								<EditorialSelectItem key={option} value={option}>
									{option}
								</EditorialSelectItem>
							))}
						</EditorialSelectContent>
					</EditorialSelect>
				</Field>
				<Field hint={t.t("classifier_api_hint")} label={t.t("classifier_api")}>
					<EditorialSelect
						value={model.classifierApi}
						onValueChange={(value) =>
							onChange({
								...model,
								classifierApi: openAiCompatibleClassifierApiSchema.parse(value),
							})
						}
					>
						<EditorialSelectTrigger aria-label={t.t("classifier_api")} className="w-full">
							<EditorialSelectValue />
						</EditorialSelectTrigger>
						<EditorialSelectContent>
							{openAiCompatibleClassifierApiSchema.options.map((option) => (
								<EditorialSelectItem key={option} value={option}>
									{option}
								</EditorialSelectItem>
							))}
						</EditorialSelectContent>
					</EditorialSelect>
				</Field>
				<Field
					className="sm:col-span-2"
					hint={t.t("custom_capabilities_hint")}
					label={t.t("custom_capabilities")}
				>
					<Input
						value={customCapabilities}
						onBlur={() => {
							const values = [
								...new Set(
									customCapabilities
										.split(",")
										.map((capability) => capability.trim())
										.filter((capability) => capability.length > 0),
								),
							];
							setCustomCapabilities(values.join(", "));
							onChange({ ...model, capabilities: values });
						}}
						onChange={setCustomCapabilities}
					/>
				</Field>
				<Field
					className="sm:col-span-2"
					hint={t.t("model_api_mode_hint")}
					label={t.t("model_api_mode")}
				>
					<EditorialSelect
						value={model.apiMode}
						onValueChange={(value) =>
							onChange({ ...model, apiMode: openAiCompatibleApiModeSchema.parse(value) })
						}
					>
						<EditorialSelectTrigger aria-label={t.t("model_api_mode")} className="w-full">
							<EditorialSelectValue />
						</EditorialSelectTrigger>
						<EditorialSelectContent>
							{openAiCompatibleApiModeSchema.options.map((option) => (
								<EditorialSelectItem key={option} value={option}>
									{option === "inherit"
										? `${option} · ${resolveModelApiMode(model, profileApiMode)}`
										: option}
								</EditorialSelectItem>
							))}
						</EditorialSelectContent>
					</EditorialSelect>
				</Field>
			</div>
		</CompactModelRow>
	);
}

function ProviderPanel() {
	const i18nValue = usePluginI18n();
	const { status } = usePluginPanel();
	const connectionId = useId();
	const config = usePluginConfig();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const configSnapshot = JSON.stringify(config.value);
	const [profiles, setProfiles] = useState<readonly ProfileDraft[]>(() =>
		readDraftProfiles(config.value),
	);
	const [selectedProfileId, setSelectedProfileId] = useState(
		() => readDraftProfiles(config.value)[0]?.id ?? "default",
	);
	const [pendingApiKeys, setPendingApiKeys] = useState<Record<string, string>>({});
	const [newModelId, setNewModelId] = useState("");
	const [discovering, setDiscovering] = useState(false);
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		const next = readDraftProfiles(config.value);
		setProfiles(next);
		setPendingApiKeys({});
		setSelectedProfileId((current) =>
			next.some((profile) => profile.id === current) ? current : (next[0]?.id ?? "default"),
		);
	}, [configSnapshot]);

	const activeProfile =
		profiles.find((profile) => profile.id === selectedProfileId) ??
		profiles.find((profile) => profile.id === "default") ??
		profiles[0];
	const activeProfileId = activeProfile?.id ?? selectedProfileId;
	const models = activeProfile?.models ?? [];
	const baseUrl = activeProfile?.baseUrl ?? "";
	const apiMode = activeProfile?.apiMode ?? "inherit";
	const apiKey = pendingApiKeys[activeProfileId] ?? "";
	const apiKeyStored =
		activeProfile !== undefined &&
		(config.secretsSet.includes(`profileApiKeys.${activeProfile.id}`) ||
			(activeProfile.id === "default" && config.secretsSet.includes("apiKey")));
	const enabledCount = models.filter((model) => model.enabled).length;
	const defaultModelId = models.find((model) => model.enabled)?.id;
	const summaries = useMemo(() => models.map(toCompactSummary), [models]);
	const list = useModelListState(summaries);
	const filters = useMemo(
		() =>
			modelListFilters({
				all: i18nValue.t("filter_all"),
				audio: i18nValue.t("filter_audio"),
				chat: i18nValue.t("filter_chat"),
				decision: i18nValue.t("filter_decision"),
				embedding: i18nValue.t("filter_embedding"),
				enabled: i18nValue.t("filter_enabled"),
				image: i18nValue.t("filter_image"),
				multimodal: i18nValue.t("filter_multimodal"),
				reasoning: i18nValue.t("filter_reasoning"),
				video: i18nValue.t("filter_video"),
			}),
		[i18nValue],
	);
	const filteredSummaries = useMemo(
		() => filterModels(summaries, list.filterId, filters, list.query),
		[filters, list.filterId, list.query, summaries],
	);
	const filteredIds = useMemo(
		() => new Set(filteredSummaries.map((summary) => summary.id)),
		[filteredSummaries],
	);
	const filteredModels = useMemo(
		() => models.filter((model) => filteredIds.has(model.id)),
		[filteredIds, models],
	);
	const groups = useMemo(
		() => groupModels(filteredSummaries, list.groupBy, i18nValue.t("group_unknown")),
		[filteredSummaries, i18nValue, list.groupBy],
	);
	const collapsible = filteredSummaries.length > 8;

	const setEnabledForFiltered = (enabled: boolean) => {
		setProfiles((current) =>
			current.map((profile) =>
				profile.id === activeProfileId
					? {
							...profile,
							models: profile.models.map((model) =>
								filteredIds.has(model.id) ? { ...model, enabled } : model,
							),
						}
					: profile,
			),
		);
	};

	const updateModel = (id: string, next: OpenAiCompatibleModel) => {
		setProfiles((current) =>
			current.map((profile) =>
				profile.id === activeProfileId
					? {
							...profile,
							models: profile.models.map((model) => (model.id === id ? next : model)),
						}
					: profile,
			),
		);
	};

	const removeModel = (id: string) => {
		setProfiles((current) =>
			current.map((profile) =>
				profile.id === activeProfileId
					? { ...profile, models: profile.models.filter((model) => model.id !== id) }
					: profile,
			),
		);
	};

	const updateBaseUrl = (value: string) => {
		setProfiles((current) =>
			current.map((profile) =>
				profile.id === activeProfileId ? { ...profile, baseUrl: value } : profile,
			),
		);
	};

	const updateEnabled = (enabled: boolean) => {
		setProfiles((current) =>
			current.map((profile) =>
				profile.id === activeProfileId ? { ...profile, enabled } : profile,
			),
		);
	};

	const updateName = (value: string) => {
		const name = value.trim();
		setProfiles((current) =>
			current.map((profile) => {
				if (profile.id !== activeProfileId) return profile;
				const { name: _previous, ...rest } = profile;
				return name.length === 0 ? rest : { ...rest, name };
			}),
		);
	};

	const updateApiKey = (value: string) => {
		setPendingApiKeys((current) => ({ ...current, [activeProfileId]: value }));
	};

	const updateApiMode = (value: string) => {
		const next = openAiCompatibleApiModeSchema.parse(value);
		setProfiles((current) =>
			current.map((profile) => (profile.id === activeProfileId ? { ...profile, apiMode: next } : profile)),
		);
	};

	const addProfile = () => {
		const id = nextProfileId(profiles);
		setProfiles((current) => [...current, { apiMode: "inherit", baseUrl: "", enabled: true, id, models: [] }]);
		setSelectedProfileId(id);
	};

	const removeProfile = () => {
		if (activeProfile === undefined || activeProfile.id === "default") return;
		const next = profiles.filter((profile) => profile.id !== activeProfile.id);
		const nextProfiles: readonly ProfileDraft[] =
			next.length === 0
				? [{ apiMode: "inherit", baseUrl: "", enabled: true, id: "default", models: [] }]
				: next;
		setProfiles(nextProfiles);
		setSelectedProfileId(
			nextProfiles.find((profile) => profile.id === "default")?.id ??
				nextProfiles[0]?.id ??
				"default",
		);
		setPendingApiKeys((current) => {
			const { [activeProfile.id]: _removed, ...rest } = current;
			return rest;
		});
	};

	const discover = async () => {
		if (activeProfile === undefined) return;
		if (baseUrl.trim().length === 0) {
			toast.error(i18nValue.t("discovery_failed"), i18nValue.t("base_url_required"));
			return;
		}
		if (apiKey.trim().length === 0 && !apiKeyStored) {
			toast.error(i18nValue.t("discovery_failed"), i18nValue.t("api_key_required"));
			return;
		}
		setDiscovering(true);
		try {
			const discovered = await rpc.call<DiscoveredModels>(OPENAI_COMPATIBLE_DISCOVER_RPC, {
				baseUrl: baseUrl.trim(),
				// Embedding models are often missing from `/models`; probe so the vector role gets a
				// real candidate instead of falling back to the chat model.
				probeEmbeddings: true,
				profileId: activeProfile.id,
				...(apiKey.trim().length === 0 ? {} : { apiKey: apiKey.trim() }),
			});
			const synced = syncOpenAiCompatibleModels(models, discovered.models);
			setProfiles((current) =>
				current.map((profile) =>
					profile.id === activeProfile.id ? { ...profile, models: [...synced.models] } : profile,
				),
			);
			toast.success(
				i18nValue.t("discovery_complete", { count: String(discovered.models.length) }),
				i18nValue.t("discovery_sync", {
					added: String(synced.addedCount),
					removed: String(synced.removedCount),
					updated: String(synced.updatedCount),
				}),
			);
		} catch (error) {
			toast.error(i18nValue.t("discovery_failed"), String(error));
		} finally {
			setDiscovering(false);
		}
	};

	const addModel = () => {
		if (activeProfile === undefined) return;
		const id = newModelId.trim();
		if (id.length === 0) return;
		if (models.some((model) => model.id === id)) {
			toast.error(i18nValue.t("duplicate_model"), id);
			return;
		}
		setProfiles((current) =>
			current.map((profile) =>
				profile.id === activeProfile.id
					? {
							...profile,
							models: [
								...profile.models,
								createOpenAiCompatibleModel(id, { enabled: true, supportsTools: true }),
							],
						}
					: profile,
			),
		);
		setNewModelId("");
	};

	const save = async () => {
		const invalidProfile = profiles.find(
			(profile) =>
				!openAiCompatibleProfileSchema.safeParse({
					...profile,
					baseUrl: profile.baseUrl.trim(),
				}).success,
		);
		if (invalidProfile !== undefined) {
			toast.error(i18nValue.t("save_failed"), i18nValue.t("profile_required"));
			return;
		}
		setSaving(true);
		try {
			const profileApiKeys: Record<string, unknown> = {};
			for (const profile of profiles) {
				const key = pendingApiKeys[profile.id]?.trim() ?? "";
				if (key.length > 0) profileApiKeys[profile.id] = key;
			}
			for (const profile of readDraftProfiles(config.value)) {
				if (!profiles.some((candidate) => candidate.id === profile.id)) {
					profileApiKeys[profile.id] = null;
				}
			}
			const defaultProfile = profiles.find((profile) => profile.id === "default");
			await config.save({
				...(defaultProfile === undefined
					? {}
					: {
							apiMode: defaultProfile.apiMode,
							baseUrl: defaultProfile.baseUrl.trim(),
							models: defaultProfile.models,
						}),
				modelId: null,
				profiles: profiles.map((profile) => ({
					apiMode: profile.apiMode,
					baseUrl: profile.baseUrl.trim(),
					enabled: profile.enabled,
					id: profile.id,
					models: profile.models,
					...(profile.name === undefined ? {} : { name: profile.name }),
				})),
				...(Object.keys(profileApiKeys).length === 0 ? {} : { profileApiKeys }),
			});
			setPendingApiKeys({});
			toast.success(i18nValue.t("save_success"));
		} catch (error) {
			toast.error(i18nValue.t("save_failed"), String(error));
		} finally {
			setSaving(false);
		}
	};

	return (
		<PluginPage
			actions={
				<Button
					disabled={saving || config.saving}
					leadingIcon={<Save />}
					size="sm"
					onClick={() => void save()}
				>
					{i18nValue.t("save")}
				</Button>
			}
			description={i18nValue.t("provider_hint")}
			title={i18nValue.t("provider_title")}
		>
			{status?.level === "warning" || status?.level === "error" ? (
				<Alert tone={status.level === "error" ? "danger" : "warning"}>
					{status.summary ?? status.message ?? i18nValue.t("status_needs_attention")}
				</Alert>
			) : null}

			<PluginSection
				actions={
					<Button leadingIcon={<Plus />} size="sm" variant="secondary" onClick={addProfile}>
						{i18nValue.t("add_endpoint")}
					</Button>
				}
				title={i18nValue.t("connection_section")}
			>
				<PreferenceRow label={i18nValue.t("endpoint_select")}>
					<EditorialSelect value={activeProfileId} onValueChange={setSelectedProfileId}>
						<EditorialSelectTrigger aria-label={i18nValue.t("endpoint_select")} className="w-full">
							<EditorialSelectValue />
						</EditorialSelectTrigger>
						<EditorialSelectContent>
							{profiles.map((profile) => (
								<EditorialSelectItem key={profile.id} value={profile.id}>
									{profile.name ?? profile.id}
									{profile.id === "default" ? ` · ${i18nValue.t("profile_default")}` : ""}
									{profile.enabled ? "" : ` · ${i18nValue.t("profile_disabled")}`}
								</EditorialSelectItem>
							))}
						</EditorialSelectContent>
					</EditorialSelect>
				</PreferenceRow>
				{activeProfile === undefined ? null : (
					<>
						<PreferenceRow
							hint={i18nValue.t("profile_id_hint", { id: activeProfile.id })}
							label={i18nValue.t("profile_enabled")}
						>
							<EditorialSwitch
								ariaLabel={i18nValue.t("profile_enabled")}
								checked={activeProfile.enabled}
								onCheckedChange={updateEnabled}
							/>
						</PreferenceRow>
						<PreferenceRow htmlFor={`${connectionId}-name`} label={i18nValue.t("profile_name")}>
							<Input
								id={`${connectionId}-name`}
								placeholder={i18nValue.t("profile_name_placeholder")}
								value={activeProfile.name ?? ""}
								onChange={updateName}
							/>
						</PreferenceRow>
					</>
				)}
				<PreferenceRow htmlFor={`${connectionId}-url`} label={i18nValue.t("base_url")}>
					<Input
						id={`${connectionId}-url`}
						placeholder="https://api.example.com/v1"
						value={baseUrl}
						onChange={updateBaseUrl}
					/>
				</PreferenceRow>
				<PreferenceRow
					hint={i18nValue.t("api_mode_hint")}
					label={i18nValue.t("api_mode")}
				>
					<EditorialSelect value={apiMode} onValueChange={updateApiMode}>
						<EditorialSelectTrigger aria-label={i18nValue.t("api_mode")} className="w-full">
							<EditorialSelectValue />
						</EditorialSelectTrigger>
						<EditorialSelectContent>
							{openAiCompatibleApiModeSchema.options.map((option) => (
								<EditorialSelectItem key={option} value={option}>
									{option}
								</EditorialSelectItem>
							))}
						</EditorialSelectContent>
					</EditorialSelect>
				</PreferenceRow>
				<PreferenceRow
					htmlFor={`${connectionId}-key`}
					hint={apiKeyStored ? i18nValue.t("api_key_configured") : i18nValue.t("api_key_hint")}
					label={i18nValue.t("api_key")}
				>
					<Input
						id={`${connectionId}-key`}
						type="password"
						placeholder={apiKeyStored ? i18nValue.t("keep_secret") : "sk-..."}
						value={apiKey}
						onChange={updateApiKey}
					/>
				</PreferenceRow>
				{activeProfile === undefined || activeProfile.id === "default" ? null : (
					<div className="flex justify-end">
						<Button leadingIcon={<Trash2 />} size="sm" variant="ghost" onClick={removeProfile}>
							{i18nValue.t("remove_endpoint")}
						</Button>
					</div>
				)}
			</PluginSection>

			<PluginSection
				actions={
					<Button
						disabled={discovering}
						leadingIcon={<RefreshCw />}
						size="sm"
						variant="secondary"
						onClick={() => void discover()}
					>
						{discovering ? i18nValue.t("fetching_models") : i18nValue.t("fetch_models")}
					</Button>
				}
				description={i18nValue.t("models_hint", {
					enabled: String(enabledCount),
					total: String(models.length),
				})}
				title={i18nValue.t("models_section")}
			>
				<div className="space-y-3">
					<ModelListToolbar
						activeFilter={list.filterId}
						allExpanded={list.allExpanded}
						collapseAllLabel={i18nValue.t("collapse_all")}
						disableAllLabel={i18nValue.t("batch_disable_all")}
						enableAllLabel={i18nValue.t("batch_enable_all")}
						expandAllLabel={i18nValue.t("expand_all")}
						filteredCount={filteredModels.length}
						filters={filters}
						groupBy={list.groupBy}
						groupLabels={{
							modelType: i18nValue.t("group_model_type"),
							none: i18nValue.t("group_none"),
							vendor: i18nValue.t("group_vendor"),
						}}
						query={list.query}
						searchLabel={i18nValue.t("search_models")}
						extra={
							<>
								<Input
									aria-label={i18nValue.t("model_id_placeholder")}
									className="min-w-0 flex-1 basis-44"
									placeholder={i18nValue.t("model_id_placeholder")}
									value={newModelId}
									onChange={setNewModelId}
								/>
								<Button
									disabled={newModelId.trim().length === 0}
									leadingIcon={<Plus />}
									size="sm"
									variant="outline"
									onClick={addModel}
								>
									{i18nValue.t("add_model")}
								</Button>
							</>
						}
						onDisableAll={() => setEnabledForFiltered(false)}
						onEnableAll={() => setEnabledForFiltered(true)}
						onFilterChange={list.setFilterId}
						onGroupByChange={list.setGroupBy}
						onQueryChange={list.setQuery}
						onToggleExpandAll={list.toggleExpandAll}
					/>

					{models.length === 0 ? (
						<EmptyState
							description={i18nValue.t("no_models_hint")}
							title={i18nValue.t("no_models")}
						/>
					) : filteredModels.length === 0 ? (
						<EmptyState
							description={i18nValue.t("no_matching_models_hint")}
							title={i18nValue.t("no_matching_models")}
						/>
					) : (
						<div>
							{groups.map((group) => (
								<ModelGroupSection
									key={group.key}
									collapsible={collapsible}
									collapsed={list.collapsed.has(group.key)}
									group={group}
									onToggle={() => list.toggleGroup(group.key)}
								>
									{group.models.map((summary) => {
										const model = filteredModels.find((entry) => entry.id === summary.id);
										if (model === undefined) return null;
										return (
											<ModelRow
												key={model.id}
												expanded={list.expanded.has(model.id)}
												isDefault={model.id === defaultModelId}
												model={model}
												profileApiMode={apiMode}
												onChange={(next) => updateModel(model.id, next)}
												onRemove={() => removeModel(model.id)}
												onToggleExpanded={() => list.toggleExpanded(model.id)}
											/>
										);
									})}
								</ModelGroupSection>
							))}
						</div>
					)}
					<p className="text-[11px] text-muted-foreground">{i18nValue.t("default_model_hint")}</p>
				</div>
			</PluginSection>
		</PluginPage>
	);
}

export default definePluginUi({
	description: (t) => t("plugin_description"),
	displayName: (t) => t("plugin_name"),
	i18n,
	icon: "puzzle",
	panels: [
		{
			component: ProviderPanel,
			icon: "puzzle",
			id: "provider",
			title: (t) => t("panel_provider"),
		},
	],
});
