"use client";

import { Plus, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import {
	aiProviderModelSchema,
	aiProviderProfileSchema,
	type AiProviderDiscoverInput,
	type AiProviderDiscoverOutput,
	type AiProviderProfile,
	type AiProviderProfilePublic,
} from "@tsukaima/contracts";
import {
	Button,
	ConfirmDialog,
	Input,
	PageHeader,
	SaveBar,
	StatusBadge,
	Switch,
	useUnsavedChanges,
} from "@tsukaima/ui";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { providerCardStatus } from "./model-routing-types";
import { ProviderConnectionGroup } from "./provider-connection-group";
import {
	type DraftState,
	draftFromProfile,
	mergeDiscoveredModels,
	providerKindLabel,
} from "./provider-draft";
import { ProviderModelTable } from "./provider-model-table";

function countDraftChanges(draft: DraftState, baseline: DraftState, isNew: boolean): number {
	if (isNew) return 1;
	let count = 0;
	if (draft.name !== baseline.name) count += 1;
	if (draft.baseUrl !== baseline.baseUrl) count += 1;
	if (draft.apiMode !== baseline.apiMode) count += 1;
	if (draft.apiKeyInput.trim().length > 0 || draft.clearStoredKey) count += 1;
	if (JSON.stringify(draft.models) !== JSON.stringify(baseline.models)) count += 1;
	return count;
}

export function profileToPersistedInput(
	profile: AiProviderProfilePublic,
	enabled: boolean,
): AiProviderProfile {
	return {
		apiMode: profile.apiMode,
		...(profile.baseUrl === undefined ? {} : { baseUrl: profile.baseUrl }),
		...(profile.defaultHeaders === undefined ? {} : { defaultHeaders: profile.defaultHeaders }),
		enabled,
		id: profile.id,
		kind: profile.kind,
		models: [...profile.models],
		...(profile.name === undefined ? {} : { name: profile.name }),
	};
}

export interface ProviderDetailViewProps {
	readonly isNew: boolean;
	readonly profile?: AiProviderProfilePublic | undefined;
	readonly busy: boolean;
	readonly onBack: () => void;
	readonly onToggleEnabled: (enabled: boolean) => Promise<void>;
	readonly onDiscover: (input: AiProviderDiscoverInput) => Promise<AiProviderDiscoverOutput>;
	readonly onSave: (input: {
		readonly apiKey?: string | null;
		readonly profile: AiProviderProfile;
	}) => Promise<boolean>;
	readonly onDelete: () => Promise<void>;
}

export function ProviderDetailView({
	isNew,
	profile,
	busy,
	onBack,
	onToggleEnabled,
	onDiscover,
	onSave,
	onDelete,
}: ProviderDetailViewProps) {
	const toast = useToast();
	const idPrefix = useId();
	const compact = useMediaQuery("(max-width: 767px)");
	const { disconnected } = useConnection();
	const [draft, setDraft] = useState<DraftState>(() => draftFromProfile(profile));
	const [replacingKey, setReplacingKey] = useState(false);
	const [manualOpen, setManualOpen] = useState(false);
	const [manualModelId, setManualModelId] = useState("");
	const [discovering, setDiscovering] = useState(false);
	const [testResult, setTestResult] = useState<{
		readonly ok: boolean;
		readonly text: string;
	} | null>(null);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [togglingEnabled, setTogglingEnabled] = useState(false);

	const baselineKey = JSON.stringify(draftFromProfile(profile));
	const baseline = useMemo(() => JSON.parse(baselineKey) as DraftState, [baselineKey]);

	useEffect(() => {
		if (!isNew) {
			setDraft(baseline);
			setReplacingKey(false);
		}
	}, [baseline, isNew]);

	const dirtyCount = countDraftChanges(draft, baseline, isNew);
	const supportsApiMode = draft.kind === "openai" || draft.kind === "openai-compatible";

	const idError =
		isNew && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(draft.id.trim())
			? m.settings_ai_providers_validation_id()
			: undefined;

	const trimmedBaseUrl = draft.baseUrl.trim();
	const baseUrlInvalid =
		(draft.kind === "openai-compatible" && trimmedBaseUrl.length === 0) ||
		(trimmedBaseUrl.length > 0 && !URL.canParse(trimmedBaseUrl));
	const baseUrlError = baseUrlInvalid ? m.settings_ai_providers_validation_base_url() : undefined;
	const invalid = idError !== undefined || baseUrlError !== undefined;

	const handleSave = useCallback(async (): Promise<boolean> => {
		const trimmedId = draft.id.trim();
		const trimmedName = draft.name.trim();
		const candidate = aiProviderProfileSchema.safeParse({
			apiMode: supportsApiMode ? draft.apiMode : "inherit",
			...(trimmedBaseUrl.length > 0 ? { baseUrl: trimmedBaseUrl } : {}),
			...(profile?.defaultHeaders === undefined ? {} : { defaultHeaders: profile.defaultHeaders }),
			// Existing providers toggle `enabled` immediately through the header Switch (P-SE-08).
			enabled: isNew ? draft.enabled : (profile?.enabled ?? draft.enabled),
			id: trimmedId,
			kind: draft.kind,
			models: [...draft.models],
			...(trimmedName.length > 0 ? { name: trimmedName } : {}),
		});
		if (!candidate.success) {
			toast.error(m.toast_settings_save_failed(), {
				description: idError ?? baseUrlError ?? candidate.error.message,
			});
			return false;
		}
		const trimmedKey = draft.apiKeyInput.trim();
		// Never send apiKey when untouched so stored keys remain intact (P-SE-12).
		const apiKey = draft.clearStoredKey ? null : trimmedKey.length > 0 ? trimmedKey : undefined;
		const ok = await onSave({
			...(apiKey === undefined ? {} : { apiKey }),
			profile: candidate.data,
		});
		if (ok) {
			setDraft((current) => ({ ...current, apiKeyInput: "", clearStoredKey: false }));
			setReplacingKey(false);
		}
		return ok;
	}, [
		baseUrlError,
		draft,
		idError,
		isNew,
		onSave,
		profile,
		supportsApiMode,
		toast,
		trimmedBaseUrl,
	]);

	const handleDiscard = useCallback(() => {
		if (isNew) {
			onBack();
			return;
		}
		setDraft(baseline);
		setReplacingKey(false);
	}, [baseline, isNew, onBack]);

	useUnsavedChanges({
		dirty: dirtyCount > 0,
		name: m.settings_provider_unsaved_name(),
		count: dirtyCount,
		save: handleSave,
		discard: handleDiscard,
	});

	const handleDiscover = async (mode: "merge" | "test") => {
		setDiscovering(true);
		setTestResult(null);
		try {
			const trimmedKey = draft.apiKeyInput.trim();
			const result = await onDiscover({
				kind: draft.kind,
				...(trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
				...(trimmedBaseUrl.length > 0 ? { baseUrl: trimmedBaseUrl } : {}),
				...(!isNew && profile !== undefined ? { profileId: profile.id } : {}),
			});
			if (mode === "merge") {
				setDraft((current) => ({
					...current,
					models: mergeDiscoveredModels(current.models, result.models),
				}));
				toast.success(
					m.settings_ai_providers_discover_success({ count: String(result.models.length) }),
				);
			} else {
				setTestResult({
					ok: true,
					text: m.settings_provider_test_ok({ count: String(result.models.length) }),
				});
			}
		} catch (error) {
			const message = errorMessage(error);
			if (mode === "merge") {
				toast.error(m.settings_ai_providers_discover_failed(), { description: message });
			} else {
				setTestResult({ ok: false, text: message });
			}
		} finally {
			setDiscovering(false);
		}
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
		} else {
			const added = aiProviderModelSchema.parse({ enabled: true, id: trimmed });
			setDraft((current) => ({ ...current, models: [...current.models, added] }));
		}
		setManualModelId("");
		setManualOpen(false);
	};

	const handleHeaderToggle = async (nextEnabled: boolean) => {
		if (isNew || profile === undefined) {
			setDraft((current) => ({ ...current, enabled: nextEnabled }));
			return;
		}
		setTogglingEnabled(true);
		try {
			await onToggleEnabled(nextEnabled);
		} finally {
			setTogglingEnabled(false);
		}
	};

	const statusInfo = profile === undefined ? null : providerCardStatus(profile);
	const title = isNew
		? m.settings_provider_new_title()
		: (draft.name.trim().length > 0 ? draft.name.trim() : undefined) ??
			providerKindLabel(draft.kind);
	const enabledCount = draft.models.filter((item) => item.enabled).length;

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<PageHeader
				title={title}
				meta={
					statusInfo === null
						? undefined
						: [
								<StatusBadge
									key="status"
									state={statusInfo.state}
									label={statusInfo.badgeLabel}
								/>,
								statusInfo.line,
							]
				}
				back={{ label: m.settings_back_to_models(), onBack }}
				extra={
					<Switch
						checked={isNew ? draft.enabled : (profile?.enabled ?? draft.enabled)}
						disabled={disconnected || busy}
						loading={togglingEnabled}
						label={m.settings_ai_providers_enabled()}
						onCheckedChange={(next) => void handleHeaderToggle(next)}
					/>
				}
				actions={
					isNew
						? undefined
						: [
								{
									id: "delete-provider",
									label: m.settings_ai_providers_delete(),
									icon: <Trash2 aria-hidden="true" />,
									destructive: true,
									overflow: true,
									disabled: disconnected || busy,
									onSelect: () => setConfirmDelete(true),
								},
							]
				}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-md:px-4">
				<div className="mx-auto flex w-full max-w-form flex-col gap-7 pb-8">
					<ProviderConnectionGroup
						idPrefix={idPrefix}
						isNew={isNew}
						apiKeySource={profile?.apiKeySource}
						draft={draft}
						supportsApiMode={supportsApiMode}
						idError={idError}
						baseUrlError={baseUrlError}
						replacingKey={replacingKey}
						busy={busy}
						disconnected={disconnected}
						discovering={discovering}
						testResult={testResult}
						onChange={setDraft}
						onToggleReplaceKey={() => setReplacingKey((current) => !current)}
						onToggleClearKey={(clear) => {
							if (clear) setReplacingKey(false);
							setDraft((current) => ({
								...current,
								apiKeyInput: clear ? "" : current.apiKeyInput,
								clearStoredKey: clear,
							}));
						}}
						onTestConnection={() => void handleDiscover("test")}
					/>

					<section className="flex flex-col gap-3">
						<div className="flex flex-wrap items-center justify-between gap-3">
							<div className="min-w-0">
								<h2 className="text-base font-semibold text-ink">
									{m.settings_ai_providers_models_heading()}
								</h2>
								<p className="text-xs text-muted-foreground tabular-nums">
									{m.settings_provider_models_summary({
										total: String(draft.models.length),
										enabled: String(enabledCount),
									})}
								</p>
							</div>
							<div className="flex flex-wrap items-center gap-2">
								<Button
									size="sm"
									variant="secondary"
									disabled={disconnected || busy || discovering}
									loading={discovering}
									leadingIcon={<RefreshCw aria-hidden="true" />}
									onClick={() => void handleDiscover("merge")}
								>
									{m.settings_provider_rediscover()}
								</Button>
								<Button
									size="sm"
									variant="secondary"
									disabled={busy}
									leadingIcon={<Plus aria-hidden="true" />}
									onClick={() => setManualOpen((current) => !current)}
								>
									{m.settings_provider_add_manual()}
								</Button>
							</div>
						</div>

						{manualOpen ? (
							<div className="flex items-center gap-2 rounded-xl border border-border bg-card p-3">
								<Input
									mono
									disabled={busy}
									autoFocus
									placeholder={m.settings_ai_providers_manual_model_placeholder()}
									value={manualModelId}
									onValueChange={setManualModelId}
									onKeyDown={(event) => {
										if (event.key === "Enter") {
											event.preventDefault();
											handleAddManualModel();
										}
									}}
									className="flex-1"
								/>
								<Button
									size="sm"
									variant="primary"
									disabled={busy || manualModelId.trim().length === 0}
									onClick={handleAddManualModel}
								>
									{m.settings_ai_providers_add_model()}
								</Button>
							</div>
						) : null}

						<ProviderModelTable
							models={draft.models}
							supportsApiMode={supportsApiMode}
							disabled={busy}
							compact={compact}
							onModelsChange={(update) =>
								setDraft((current) => ({ ...current, models: update(current.models) }))
							}
						/>
					</section>
				</div>
			</div>

			<SaveBar
				dirtyCount={dirtyCount}
				message={
					dirtyCount === 1
						? m.settings_provider_unsaved_count_one({ count: "1" })
						: m.settings_provider_unsaved_count_other({ count: String(dirtyCount) })
				}
				saveLabel={m.settings_provider_save_apply()}
				saving={busy}
				invalid={invalid || disconnected}
				onSave={() => void handleSave()}
				onDiscard={handleDiscard}
			/>

			<ConfirmDialog
				open={confirmDelete}
				onOpenChange={setConfirmDelete}
				title={m.settings_provider_delete_title({ name: title })}
				description={m.settings_ai_providers_delete_confirm({ name: title })}
				confirmLabel={m.settings_provider_delete_confirm_btn()}
				alternative={
					profile?.enabled
						? {
								label: m.settings_provider_disable_instead(),
								onSelect: async () => {
									await onToggleEnabled(false);
									setConfirmDelete(false);
								},
							}
						: undefined
				}
				onConfirm={onDelete}
			/>
		</div>
	);
}
