"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
	aiProviderApiModeSchema,
	aiProviderKindSchema,
	aiProviderModelSchema,
	aiProviderModelTypeSchema,
	aiProviderProfileSchema,
	type AiProviderApiMode,
	type AiProviderDiscoverInput,
	type AiProviderDiscoverOutput,
	type AiProviderKind,
	type AiProviderModel,
	type AiProviderProfile,
	type AiProviderProfilePublic,
} from "@tsukaima/contracts";
import {
	CompactModelRow,
	Field,
	ModelGroupSection,
	ModelListToolbar,
	StatusBadge,
	capabilityChips,
	filterModels,
	groupModels,
	modelListFilters,
	useModelListState,
	type CompactModelSummary,
} from "@tsukaima/sdk/ui";
import {
	EditorialGroup,
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
	EditorialSwitch,
	PreferenceRow,
} from "@tsukaima/ui";
import { Button } from "@tsukaima/ui/components/motion/button";
import { Input } from "@tsukaima/ui/components/motion/input";
import { ChevronDown, ChevronRight, Plus, RefreshCw, Save, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";

const DEFAULT_BASE_URL_HINT: Readonly<Partial<Record<AiProviderKind, string>>> = {
	anthropic: "https://api.anthropic.com",
	gemini: "https://generativelanguage.googleapis.com",
	openai: "https://api.openai.com/v1",
};

function providerKindLabel(kind: AiProviderKind): string {
	switch (kind) {
		case "openai":
			return m.settings_ai_providers_kind_openai();
		case "openai-compatible":
			return m.settings_ai_providers_kind_openai_compatible();
		case "anthropic":
			return m.settings_ai_providers_kind_anthropic();
		case "gemini":
			return m.settings_ai_providers_kind_gemini();
	}
}

function modelCapabilitiesForSummary(model: AiProviderModel): readonly string[] {
	const capabilities = new Set<string>(model.capabilities);
	const isChat = model.modelType === "chat" || model.modelType === "classifier";
	if (model.modelType === "classifier") capabilities.add("decision.choice");
	if (model.modelType === "embedding") capabilities.add("embedding");
	if (model.supportsTools) capabilities.add("tool-use");
	if (model.supportsReasoning) capabilities.add("reasoning");
	if (model.supportsImage) capabilities.add("vision");
	if (model.supportsVideoInput) capabilities.add("video-input");
	if (model.supportsAudio) capabilities.add("audio-input");
	if (model.supportsImageGeneration) capabilities.add("image.generate");
	if (model.supportsVideoGeneration) capabilities.add("video.generate");
	if (model.supportsTts || model.supportsAudioOutput) capabilities.add("audio.tts");
	if (model.supportsTranscribe) capabilities.add("audio.transcribe");
	if (model.supportsSidechat && isChat) capabilities.add("chat.sidechat");
	return [...capabilities];
}

function toCompactSummary(model: AiProviderModel): CompactModelSummary {
	return {
		apiMode: model.apiMode,
		chips: capabilityChips(modelCapabilitiesForSummary(model)),
		contextWindow: model.contextWindow,
		enabled: model.enabled,
		...(model.free === undefined ? {} : { free: model.free }),
		id: model.id,
		modelType: model.modelType,
		...(model.name === undefined ? {} : { name: model.name }),
		...(model.vendor === undefined ? {} : { vendor: model.vendor }),
	};
}

function mergeDiscoveredModels(
	existing: readonly AiProviderModel[],
	discovered: readonly AiProviderModel[],
): AiProviderModel[] {
	const existingById = new Map(existing.map((model) => [model.id, model]));
	const merged: AiProviderModel[] = [];
	for (const upstream of discovered) {
		const previous = existingById.get(upstream.id);
		if (previous === undefined) {
			merged.push(upstream);
			continue;
		}
		merged.push({
			...upstream,
			capabilities: [...previous.capabilities],
			enabled: previous.enabled,
			...(previous.requestTimeoutMs === undefined
				? {}
				: { requestTimeoutMs: previous.requestTimeoutMs }),
			...(previous.stop === undefined ? {} : { stop: [...previous.stop] }),
			supportsSidechat: previous.supportsSidechat,
			...(previous.temperature === undefined ? {} : { temperature: previous.temperature }),
			...(previous.topP === undefined ? {} : { topP: previous.topP }),
		});
	}
	return merged;
}

function CapabilityToggle({
	active,
	label,
	onClick,
}: {
	readonly active: boolean;
	readonly label: string;
	readonly onClick: () => void;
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

export function ProviderKindBadge({ kind }: { readonly kind: AiProviderKind }) {
	return (
		<span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-foreground">
			{providerKindLabel(kind)}
		</span>
	);
}

export function ProviderStatusBadge({
	profile,
}: {
	readonly profile: Pick<AiProviderProfilePublic, "configured" | "enabled" | "hasApiKey">;
}) {
	if (!profile.enabled) {
		return (
			<StatusBadge
				disabled
				label={m.settings_ai_providers_status_disabled()}
				status={null}
			/>
		);
	}
	if (profile.configured) {
		return (
			<StatusBadge
				label={m.settings_ai_providers_status_configured()}
				status={{
					code: "configured",
					level: "ok",
					summary: m.settings_ai_providers_status_configured(),
					updatedAt: "",
				}}
			/>
		);
	}
	if (!profile.hasApiKey) {
		return (
			<StatusBadge
				label={m.settings_ai_providers_status_missing_key()}
				status={{
					code: "missing_key",
					level: "error",
					summary: m.settings_ai_providers_status_missing_key(),
					updatedAt: "",
				}}
			/>
		);
	}
	// The key is saved but nothing is usable yet: the provider has no enabled model.
	return (
		<StatusBadge
			label={m.settings_ai_providers_status_no_enabled_models()}
			status={{
				code: "no_enabled_models",
				level: "warning",
				summary: m.settings_ai_providers_status_no_enabled_models(),
				updatedAt: "",
			}}
		/>
	);
}

interface DraftState {
	readonly apiKeyInput: string;
	readonly apiMode: AiProviderApiMode;
	readonly baseUrl: string;
	readonly clearStoredKey: boolean;
	readonly enabled: boolean;
	readonly id: string;
	readonly kind: AiProviderKind;
	readonly models: readonly AiProviderModel[];
	readonly name: string;
}

function draftFromProfile(profile?: AiProviderProfilePublic, defaultKind: AiProviderKind = "openai"): DraftState {
	if (profile === undefined) {
		return {
			apiKeyInput: "",
			apiMode: "inherit",
			baseUrl: "",
			clearStoredKey: false,
			enabled: true,
			id: "default",
			kind: defaultKind,
			models: [],
			name: "",
		};
	}
	return {
		apiKeyInput: "",
		apiMode: profile.apiMode,
		baseUrl: profile.baseUrl ?? "",
		clearStoredKey: false,
		enabled: profile.enabled,
		id: profile.id,
		kind: profile.kind,
		models: profile.models,
		name: profile.name ?? "",
	};
}

export function AiProviderProfileCard({
	busy,
	defaultExpanded = false,
	isNew = false,
	onCancel,
	onDelete,
	onDiscover,
	onSave,
	profile,
}: {
	readonly busy: boolean;
	readonly defaultExpanded?: boolean;
	readonly isNew?: boolean;
	readonly onCancel?: () => void;
	readonly onDelete?: () => void;
	readonly onDiscover: (input: AiProviderDiscoverInput) => Promise<AiProviderDiscoverOutput>;
	readonly onSave: (input: { readonly apiKey?: string | null; readonly profile: AiProviderProfile }) => Promise<void>;
	readonly profile?: AiProviderProfilePublic;
}) {
	const toast = useToast();
	const idPrefix = useId();
	const [expanded, setExpanded] = useState(defaultExpanded || isNew);
	const [draft, setDraft] = useState<DraftState>(() => draftFromProfile(profile));
	const [manualModelId, setManualModelId] = useState("");
	const [discovering, setDiscovering] = useState(false);

	useEffect(() => {
		if (!isNew && profile !== undefined) {
			setDraft(draftFromProfile(profile));
		}
	}, [isNew, profile]);

	const filterDefinitions = useMemo(
		() =>
			modelListFilters({
				all: m.settings_ai_providers_filter_all(),
				audio: m.settings_ai_providers_filter_audio(),
				chat: m.settings_ai_providers_filter_chat(),
				decision: m.settings_ai_providers_filter_decision(),
				embedding: m.settings_ai_providers_filter_embedding(),
				enabled: m.settings_ai_providers_filter_enabled(),
				image: m.settings_ai_providers_filter_image(),
				multimodal: m.settings_ai_providers_filter_multimodal(),
				reasoning: m.settings_ai_providers_filter_reasoning(),
				video: m.settings_ai_providers_filter_video(),
			}),
		[],
	);
	const summaries = useMemo(() => draft.models.map(toCompactSummary), [draft.models]);
	const listState = useModelListState(summaries);
	const modelsById = useMemo(
		() => new Map(draft.models.map((model) => [model.id, model])),
		[draft.models],
	);
	const filteredSummaries = useMemo(
		() => filterModels(summaries, listState.filterId, filterDefinitions, listState.query),
		[filterDefinitions, listState.filterId, listState.query, summaries],
	);
	const filteredIds = useMemo(
		() => filteredSummaries.map((item) => item.id),
		[filteredSummaries],
	);
	const groups = useMemo(
		() => groupModels(filteredSummaries, listState.groupBy, m.settings_ai_providers_other_group()),
		[filteredSummaries, listState.groupBy],
	);

	const supportsApiMode = draft.kind === "openai" || draft.kind === "openai-compatible";
	const enabledCount = draft.models.filter((model) => model.enabled).length;

	const updateModel = (modelId: string, next: AiProviderModel) => {
		setDraft((current) => ({
			...current,
			models: current.models.map((item) => (item.id === modelId ? next : item)),
		}));
	};

	const removeModel = (modelId: string) => {
		setDraft((current) => ({
			...current,
			models: current.models.filter((item) => item.id !== modelId),
		}));
	};

	const setFilteredEnabled = (enabled: boolean) => {
		const targets = new Set(filteredIds);
		setDraft((current) => ({
			...current,
			models: current.models.map((item) => (targets.has(item.id) ? { ...item, enabled } : item)),
		}));
	};

	const handleAddManualModel = () => {
		const trimmed = manualModelId.trim();
		if (trimmed.length === 0) return;
		if (draft.models.some((model) => model.id === trimmed)) {
			setDraft((current) => ({
				...current,
				models: current.models.map((model) =>
					model.id === trimmed ? { ...model, enabled: true } : model,
				),
			}));
			setManualModelId("");
			return;
		}
		const added = aiProviderModelSchema.parse({ enabled: true, id: trimmed });
		setDraft((current) => ({ ...current, models: [...current.models, added] }));
		setManualModelId("");
	};

	const handleDiscover = async () => {
		setDiscovering(true);
		try {
			const trimmedBaseUrl = draft.baseUrl.trim();
			const trimmedKey = draft.apiKeyInput.trim();
			const result = await onDiscover({
				kind: draft.kind,
				...(trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
				...(trimmedBaseUrl.length > 0 ? { baseUrl: trimmedBaseUrl } : {}),
				...(!isNew && profile !== undefined ? { profileId: profile.id } : {}),
			});
			setDraft((current) => ({
				...current,
				models: mergeDiscoveredModels(current.models, result.models),
			}));
			toast.success(m.settings_ai_providers_discover_success({ count: String(result.models.length) }));
		} catch (error) {
			toast.error(m.settings_ai_providers_discover_failed(), {
				description: errorMessage(error),
			});
		} finally {
			setDiscovering(false);
		}
	};

	const handleSave = async () => {
		const trimmedId = draft.id.trim();
		const trimmedBaseUrl = draft.baseUrl.trim();
		const trimmedName = draft.name.trim();
		const candidate = aiProviderProfileSchema.safeParse({
			apiMode: supportsApiMode ? draft.apiMode : "inherit",
			...(trimmedBaseUrl.length > 0 ? { baseUrl: trimmedBaseUrl } : {}),
			...(profile?.defaultHeaders === undefined
				? {}
				: { defaultHeaders: profile.defaultHeaders }),
			enabled: draft.enabled,
			id: trimmedId,
			kind: draft.kind,
			models: [...draft.models],
			...(trimmedName.length > 0 ? { name: trimmedName } : {}),
		});
		if (!candidate.success) {
			const issue = candidate.error.issues[0];
			const msg =
				issue?.path[0] === "id"
					? m.settings_ai_providers_validation_id()
					: issue?.path[0] === "baseUrl"
						? m.settings_ai_providers_validation_base_url()
						: candidate.error.message;
			toast.error(m.toast_settings_save_failed(), { description: msg });
			return;
		}
		const trimmedKey = draft.apiKeyInput.trim();
		const apiKey = draft.clearStoredKey
			? null
			: trimmedKey.length > 0
				? trimmedKey
				: undefined;
		await onSave({
			...(apiKey === undefined ? {} : { apiKey }),
			profile: candidate.data,
		});
		setDraft((current) => ({ ...current, apiKeyInput: "", clearStoredKey: false }));
	};

	const apiKeyPlaceholder = draft.clearStoredKey
		? m.settings_ai_providers_api_key_cleared()
		: profile?.apiKeySource === "stored"
			? m.settings_ai_providers_api_key_stored_placeholder()
			: profile?.apiKeySource === "env"
				? m.settings_ai_providers_api_key_env_placeholder()
				: m.settings_ai_providers_api_key_empty_placeholder();

	const title =
		(draft.name.trim().length > 0 ? draft.name.trim() : undefined) ??
		providerKindLabel(draft.kind);

	return (
		<EditorialGroup title={title}>
			<div className="space-y-4">
				<div className="flex flex-wrap items-center gap-2 text-xs">
					<ProviderKindBadge kind={draft.kind} />
					{profile !== undefined ? (
						<>
							<span className="font-mono text-muted-foreground">{profile.providerId}</span>
							<ProviderStatusBadge
								profile={{
									configured: profile.configured,
									enabled: draft.enabled,
									hasApiKey: profile.hasApiKey,
								}}
							/>
						</>
					) : null}
					<span className="text-muted-foreground">
						{m.settings_ai_providers_enabled_models_count({ count: String(enabledCount) })}
					</span>
					<div className="ms-auto flex items-center gap-1.5">
						{!isNew ? (
							<Button
								size="xs"
								variant="ghost"
								leadingIcon={expanded ? <ChevronDown /> : <ChevronRight />}
								onClick={() => setExpanded((current) => !current)}
							>
								{expanded ? m.settings_ai_providers_collapse() : m.settings_ai_providers_edit()}
							</Button>
						) : null}
						{onDelete !== undefined ? (
							<Button
								size="xs"
								variant="ghost"
								disabled={busy}
								leadingIcon={<Trash2 />}
								onClick={onDelete}
							>
								{m.settings_ai_providers_delete()}
							</Button>
						) : null}
					</div>
				</div>

				{expanded ? (
					<div className="space-y-4 border-t border-border/60 pt-4">
						{isNew ? (
							<>
								<PreferenceRow
									htmlFor={`${idPrefix}-kind`}
									label={m.settings_ai_providers_kind()}
								>
									<EditorialSelect
										disabled={busy}
										value={draft.kind}
										onValueChange={(value) =>
											setDraft((current) => ({
												...current,
												kind: aiProviderKindSchema.parse(value),
											}))
										}
									>
										<EditorialSelectTrigger id={`${idPrefix}-kind`} className="w-full">
											<EditorialSelectValue />
										</EditorialSelectTrigger>
										<EditorialSelectContent>
											{aiProviderKindSchema.options.map((kind) => (
												<EditorialSelectItem key={kind} value={kind}>
													{providerKindLabel(kind)}
												</EditorialSelectItem>
											))}
										</EditorialSelectContent>
									</EditorialSelect>
								</PreferenceRow>
								<PreferenceRow
									htmlFor={`${idPrefix}-id`}
									label={m.settings_ai_providers_profile_id()}
								>
									<Input
										id={`${idPrefix}-id`}
										disabled={busy}
										value={draft.id}
										onChange={(value) => setDraft((current) => ({ ...current, id: value }))}
									/>
								</PreferenceRow>
							</>
						) : null}

						<PreferenceRow
							htmlFor={`${idPrefix}-name`}
							label={m.settings_ai_providers_profile_name()}
						>
							<Input
								id={`${idPrefix}-name`}
								disabled={busy}
								placeholder={m.settings_ai_providers_profile_name_placeholder()}
								value={draft.name}
								onChange={(value) => setDraft((current) => ({ ...current, name: value }))}
							/>
						</PreferenceRow>

						<PreferenceRow label={m.settings_ai_providers_enabled()}>
							<EditorialSwitch
								checked={draft.enabled}
								disabled={busy}
								onCheckedChange={(enabled) => setDraft((current) => ({ ...current, enabled }))}
							/>
						</PreferenceRow>

						<PreferenceRow
							hint={
								draft.kind === "openai-compatible"
									? m.settings_ai_providers_base_url_required()
									: m.settings_ai_providers_base_url_optional()
							}
							htmlFor={`${idPrefix}-base-url`}
							label={m.settings_ai_providers_base_url()}
						>
							<Input
								id={`${idPrefix}-base-url`}
								disabled={busy}
								placeholder={DEFAULT_BASE_URL_HINT[draft.kind] ?? "https://api.example.com/v1"}
								value={draft.baseUrl}
								onChange={(value) => setDraft((current) => ({ ...current, baseUrl: value }))}
							/>
						</PreferenceRow>

						{supportsApiMode ? (
							<PreferenceRow
								htmlFor={`${idPrefix}-api-mode`}
								label={m.settings_ai_providers_api_mode()}
							>
								<EditorialSelect
									disabled={busy}
									value={draft.apiMode}
									onValueChange={(value) =>
										setDraft((current) => ({
											...current,
											apiMode: aiProviderApiModeSchema.parse(value),
										}))
									}
								>
									<EditorialSelectTrigger id={`${idPrefix}-api-mode`} className="w-full">
										<EditorialSelectValue />
									</EditorialSelectTrigger>
									<EditorialSelectContent>
										<EditorialSelectItem value="inherit">
											{m.settings_ai_providers_api_mode_inherit()}
										</EditorialSelectItem>
										<EditorialSelectItem value="openai-completions">
											{m.settings_ai_providers_api_mode_completions()}
										</EditorialSelectItem>
										<EditorialSelectItem value="openai-responses">
											{m.settings_ai_providers_api_mode_responses()}
										</EditorialSelectItem>
									</EditorialSelectContent>
								</EditorialSelect>
							</PreferenceRow>
						) : null}

						<PreferenceRow
							htmlFor={`${idPrefix}-api-key`}
							label={m.settings_ai_providers_api_key()}
						>
							<div className="flex flex-col gap-2">
								<Input
									id={`${idPrefix}-api-key`}
									disabled={busy || draft.clearStoredKey}
									placeholder={apiKeyPlaceholder}
									type="password"
									value={draft.apiKeyInput}
									onChange={(value) =>
										setDraft((current) => ({ ...current, apiKeyInput: value }))
									}
								/>
								{profile?.apiKeySource === "stored" ? (
									<div className="flex justify-end">
										<Button
											size="xs"
											variant="ghost"
											disabled={busy}
											onClick={() =>
												setDraft((current) => ({
													...current,
													apiKeyInput: current.clearStoredKey ? current.apiKeyInput : "",
													clearStoredKey: !current.clearStoredKey,
												}))
											}
										>
											{draft.clearStoredKey
												? m.settings_ai_providers_api_key_keep()
												: m.settings_ai_providers_api_key_clear()}
										</Button>
									</div>
								) : null}
							</div>
						</PreferenceRow>

						<div className="space-y-3 border-t border-border/60 pt-4">
							<div className="flex flex-wrap items-center justify-between gap-2">
								<h4 className="text-xs font-medium tracking-[0.08em] text-muted-foreground uppercase">
									{m.settings_ai_providers_models_heading()}
								</h4>
								<Button
									size="xs"
									variant="outline"
									disabled={busy || discovering}
									leadingIcon={<RefreshCw className={discovering ? "animate-spin" : undefined} />}
									onClick={() => void handleDiscover()}
								>
									{discovering
										? m.settings_ai_providers_discovering()
										: m.settings_ai_providers_discover()}
								</Button>
							</div>

							<div className="flex items-center gap-2">
								<Input
									disabled={busy}
									placeholder={m.settings_ai_providers_manual_model_placeholder()}
									value={manualModelId}
									onChange={setManualModelId}
								/>
								<Button
									size="sm"
									variant="outline"
									disabled={busy || manualModelId.trim().length === 0}
									leadingIcon={<Plus />}
									onClick={handleAddManualModel}
								>
									{m.settings_ai_providers_add_model()}
								</Button>
							</div>

							{draft.models.length === 0 ? (
								<p className="text-xs text-muted-foreground">
									{m.settings_ai_providers_models_empty()}
								</p>
							) : (
								<div className="space-y-3">
									<ModelListToolbar
										activeFilter={listState.filterId}
										allExpanded={listState.allExpanded}
										collapseAllLabel={m.settings_ai_providers_collapse_all()}
										disableAllLabel={m.settings_ai_providers_deselect_all()}
										enableAllLabel={m.settings_ai_providers_select_all()}
										expandAllLabel={m.settings_ai_providers_expand_all()}
										filteredCount={filteredSummaries.length}
										filters={filterDefinitions}
										groupBy={listState.groupBy}
										groupLabels={{
											modelType: m.settings_ai_providers_group_type(),
											none: m.settings_ai_providers_group_none(),
											vendor: m.settings_ai_providers_group_vendor(),
										}}
										query={listState.query}
										searchLabel={m.settings_ai_providers_search_placeholder()}
										onDisableAll={() => setFilteredEnabled(false)}
										onEnableAll={() => setFilteredEnabled(true)}
										onFilterChange={listState.setFilterId}
										onGroupByChange={listState.setGroupBy}
										onQueryChange={listState.setQuery}
										onToggleExpandAll={listState.toggleExpandAll}
									/>
									{filteredSummaries.length === 0 ? (
										<p className="text-xs text-muted-foreground">
											{m.settings_ai_providers_no_matches()}
										</p>
									) : (
										<div className="space-y-3">
											{groups.map((group) => (
												<ModelGroupSection
													key={group.key}
													collapsed={listState.collapsed.has(group.key)}
													collapsible={listState.groupBy !== "none" && groups.length > 1}
													group={group}
													onToggle={() => listState.toggleGroup(group.key)}
												>
													{group.models.map((summary, index) => {
														const model = modelsById.get(summary.id);
														if (model === undefined) return null;
														return (
															<CompactModelRow
																key={model.id}
																defaultLabel={m.settings_ai_providers_model_default()}
																detailsLabel={m.settings_ai_providers_model_details()}
																enableLabel={m.settings_ai_providers_model_enabled()}
																expanded={listState.expanded.has(model.id)}
																hideDetailsLabel={m.settings_ai_providers_model_hide_details()}
																isDefault={index === 0 && model.enabled}
																model={summary}
																removeLabel={m.settings_ai_providers_model_remove()}
																onRemove={() => removeModel(model.id)}
																onToggleEnabled={(enabled) =>
																	updateModel(model.id, { ...model, enabled })
																}
																onToggleExpanded={() => listState.toggleExpanded(model.id)}
															>
																<div className="space-y-3">
																	<div className="flex flex-wrap items-center gap-2">
																		<CapabilityToggle
																			active={model.supportsTools}
																			label={m.settings_ai_providers_cap_tools()}
																			onClick={() =>
																				updateModel(model.id, {
																					...model,
																					supportsTools: !model.supportsTools,
																				})
																			}
																		/>
																		<CapabilityToggle
																			active={model.supportsReasoning}
																			label={m.settings_ai_providers_cap_reasoning()}
																			onClick={() =>
																				updateModel(model.id, {
																					...model,
																					supportsReasoning: !model.supportsReasoning,
																				})
																			}
																		/>
																		<CapabilityToggle
																			active={model.supportsImage}
																			label={m.settings_ai_providers_cap_image()}
																			onClick={() =>
																				updateModel(model.id, {
																					...model,
																					supportsImage: !model.supportsImage,
																				})
																			}
																		/>
																		<CapabilityToggle
																			active={model.supportsSidechat}
																			label={m.settings_ai_providers_cap_sidechat()}
																			onClick={() =>
																				updateModel(model.id, {
																					...model,
																					supportsSidechat: !model.supportsSidechat,
																				})
																			}
																		/>
																	</div>
																	<div className="grid gap-3 sm:grid-cols-2">
																		<Field label={m.settings_ai_providers_model_type()}>
																			<EditorialSelect
																				value={model.modelType}
																				onValueChange={(value) =>
																					updateModel(model.id, {
																						...model,
																						modelType: aiProviderModelTypeSchema.parse(value),
																					})
																				}
																			>
																				<EditorialSelectTrigger className="w-full">
																					<EditorialSelectValue />
																				</EditorialSelectTrigger>
																				<EditorialSelectContent>
																					{aiProviderModelTypeSchema.options.map((option) => (
																						<EditorialSelectItem key={option} value={option}>
																							{option}
																						</EditorialSelectItem>
																					))}
																				</EditorialSelectContent>
																			</EditorialSelect>
																		</Field>
																		{supportsApiMode ? (
																			<Field label={m.settings_ai_providers_api_mode()}>
																				<EditorialSelect
																					value={model.apiMode}
																					onValueChange={(value) =>
																						updateModel(model.id, {
																							...model,
																							apiMode: aiProviderApiModeSchema.parse(value),
																						})
																					}
																				>
																					<EditorialSelectTrigger className="w-full">
																						<EditorialSelectValue />
																					</EditorialSelectTrigger>
																					<EditorialSelectContent>
																						<EditorialSelectItem value="inherit">
																							{m.settings_ai_providers_api_mode_inherit()}
																						</EditorialSelectItem>
																						<EditorialSelectItem value="openai-completions">
																							{m.settings_ai_providers_api_mode_completions()}
																						</EditorialSelectItem>
																						<EditorialSelectItem value="openai-responses">
																							{m.settings_ai_providers_api_mode_responses()}
																						</EditorialSelectItem>
																					</EditorialSelectContent>
																				</EditorialSelect>
																			</Field>
																		) : null}
																	</div>
																</div>
															</CompactModelRow>
														);
													})}
												</ModelGroupSection>
											))}
										</div>
									)}
								</div>
							)}
						</div>

						<div className="flex flex-wrap justify-end gap-2 pt-2">
							{onCancel !== undefined ? (
								<Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
									{m.settings_ai_providers_cancel()}
								</Button>
							) : null}
							<Button
								size="sm"
								disabled={busy}
								leadingIcon={<Save />}
								onClick={() => void handleSave()}
							>
								{busy ? m.settings_ai_providers_saving() : m.settings_ai_providers_save()}
							</Button>
						</div>
					</div>
				) : null}
			</div>
		</EditorialGroup>
	);
}

export function AiProviderCards() {
	const toast = useToast();
	const queryClient = useQueryClient();
	const [creating, setCreating] = useState(false);

	const providersQuery = useQuery(orpc.admin.aiProviders.list.queryOptions());

	const invalidateAll = async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.aiProviders.list.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.settings.get.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.modelRouting.get.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.key() }),
		]);
	};

	const upsert = useMutation(
		orpc.admin.aiProviders.upsert.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_settings_saved());
				setCreating(false);
				await invalidateAll();
			},
		}),
	);

	const remove = useMutation(
		orpc.admin.aiProviders.delete.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_settings_saved());
				await invalidateAll();
			},
		}),
	);

	const discover = useMutation(orpc.admin.aiProviders.discoverModels.mutationOptions());

	const profiles = providersQuery.data ?? [];
	const busy = upsert.isPending || remove.isPending;

	return (
		<section className="space-y-4">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="space-y-1">
					<h2 className="text-sm font-medium text-foreground">
						{m.settings_ai_providers_title()}
					</h2>
					<p className="text-xs text-muted-foreground">
						{m.settings_ai_providers_description()}
					</p>
				</div>
				{!creating ? (
					<Button
						size="sm"
						variant="outline"
						leadingIcon={<Plus />}
						onClick={() => setCreating(true)}
					>
						{m.settings_ai_providers_add()}
					</Button>
				) : null}
			</div>

			{providersQuery.isError ? (
				<p role="alert" className="text-sm text-destructive">
					{m.settings_ai_providers_error()}
				</p>
			) : null}

			{creating ? (
				<AiProviderProfileCard
					busy={busy}
					isNew
					onCancel={() => setCreating(false)}
					onDiscover={(input) => discover.mutateAsync(input)}
					onSave={async (input) => {
						await upsert.mutateAsync(input);
					}}
				/>
			) : null}

			{!providersQuery.isError && !creating && profiles.length === 0 ? (
				<p className="text-sm text-muted-foreground">{m.settings_ai_providers_empty()}</p>
			) : null}

			<div className="space-y-4">
				{profiles.map((profile) => (
					<AiProviderProfileCard
						key={profile.providerId}
						busy={busy}
						profile={profile}
						onDelete={() => remove.mutate({ id: profile.providerId })}
						onDiscover={(input) => discover.mutateAsync(input)}
						onSave={async (input) => {
							await upsert.mutateAsync(input);
						}}
					/>
				))}
			</div>
		</section>
	);
}
