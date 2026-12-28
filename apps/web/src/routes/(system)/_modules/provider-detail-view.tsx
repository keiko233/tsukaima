"use client";

import { Trash2 } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
	aiProviderModelSchema,
	aiProviderProfileSchema,
	type AiProviderDiscoverInput,
	type AiProviderDiscoverOutput,
	type AiProviderProfile,
	type AiProviderProfilePublic,
} from "@tsukaima/contracts";
import {
	ConfirmDialog,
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
	countDraftChanges,
	type DraftState,
	draftFromProfile,
	formatCheckedAgo,
	isStoredKeyEndpointChanged,
	mergeDiscoveredModels,
	profileToPersistedInput,
	providerKindLabel,
} from "./provider-draft";
import { ProviderModelTable } from "./provider-model-table";
import { ProviderModelsHeader } from "./provider-models-header";

export { profileToPersistedInput };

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
	const enableId = `${idPrefix}-enabled`;
	const compact = useMediaQuery("(max-width: 767px)");
	const { disconnected } = useConnection();
	const [draft, setDraft] = useState<DraftState>(() => draftFromProfile(profile));
	const [replacingKey, setReplacingKey] = useState(false);
	const [modelQuery, setModelQuery] = useState("");
	const [discovering, setDiscovering] = useState(false);
	const [lastCheckedAtMs, setLastCheckedAtMs] = useState<number | null>(null);
	const [testResult, setTestResult] = useState<{
		readonly ok: boolean;
		readonly text: string;
	} | null>(null);
	const [confirmDelete, setConfirmDelete] = useState(false);
	const [togglingEnabled, setTogglingEnabled] = useState(false);

	const baselineKey = JSON.stringify(draftFromProfile(profile));
	const serverBaseline = useMemo(() => JSON.parse(baselineKey) as DraftState, [baselineKey]);
	const [draftBaseline, setDraftBaseline] = useState<DraftState>(serverBaseline);
	const loadedProfileIdRef = useRef<string | undefined>(profile?.id);
	const dirtyCount = countDraftChanges(draft, draftBaseline, isNew);
	const dirtyRef = useRef(dirtyCount > 0);
	dirtyRef.current = dirtyCount > 0;

	// P-SE-08 / P-SE-51: immediate Enabled toggles and refetches never wipe a dirty draft.
	useEffect(() => {
		if (isNew) return;
		if (loadedProfileIdRef.current !== profile?.id) {
			loadedProfileIdRef.current = profile?.id;
			setDraft(serverBaseline);
			setDraftBaseline(serverBaseline);
			setReplacingKey(false);
			setLastCheckedAtMs(null);
			return;
		}
		if (!dirtyRef.current) {
			setDraft(serverBaseline);
			setDraftBaseline(serverBaseline);
		}
	}, [isNew, profile?.id, serverBaseline]);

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

	// P-SE-50: stored key is bound to the saved kind and normalized address.
	const endpointChanged = isStoredKeyEndpointChanged(isNew, profile, draft);
	const requiresNewKey =
		endpointChanged && draft.apiKeyInput.trim().length === 0 && !draft.clearStoredKey;
	const invalid = idError !== undefined || baseUrlError !== undefined || requiresNewKey;

	const handleSave = useCallback(async (): Promise<boolean> => {
		if (requiresNewKey) {
			toast.error(m.toast_settings_save_failed(), {
				description: m.settings_provider_key_required_on_change(),
			});
			return false;
		}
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
			const nextSaved: DraftState = {
				...draft,
				apiKeyInput: "",
				clearStoredKey: false,
				enabled: profile?.enabled ?? draft.enabled,
			};
			setDraft(nextSaved);
			setDraftBaseline(nextSaved);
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
		requiresNewKey,
		supportsApiMode,
		toast,
		trimmedBaseUrl,
	]);

	const handleDiscard = useCallback(() => {
		if (isNew) {
			onBack();
			return;
		}
		setDraft(serverBaseline);
		setDraftBaseline(serverBaseline);
		setReplacingKey(false);
	}, [isNew, onBack, serverBaseline]);

	useUnsavedChanges({
		dirty: dirtyCount > 0,
		name: m.settings_provider_unsaved_name(),
		count: dirtyCount,
		save: handleSave,
		discard: handleDiscard,
	});

	const handleDiscover = async (mode: "merge" | "test") => {
		if (requiresNewKey) return;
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
			setLastCheckedAtMs(Date.now());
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
			const cause = errorMessage(error);
			if (mode === "merge") {
				toast.error(m.settings_ai_providers_discover_failed(), {
					description: m.settings_provider_test_failed({ cause }),
				});
			} else {
				setTestResult({ ok: false, text: m.settings_provider_test_failed({ cause }) });
			}
		} finally {
			setDiscovering(false);
		}
	};

	const handleAddManualModel = (trimmed: string) => {
		const exists = draft.models.some((model) => model.id === trimmed);
		setDraft((current) => ({
			...current,
			models: exists
				? current.models.map((model) => (model.id === trimmed ? { ...model, enabled: true } : model))
				: [...current.models, aiProviderModelSchema.parse({ enabled: true, id: trimmed })],
		}));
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
						: lastCheckedAtMs !== null
							? [<StatusBadge key="checked" state="on" label={formatCheckedAgo(lastCheckedAtMs)} />]
							: [
									<StatusBadge key="status" state={statusInfo.state} label={statusInfo.badgeLabel} />,
									statusInfo.line,
								]
				}
				back={{ label: m.settings_back_to_models(), onBack }}
				extra={
					<label
						htmlFor={enableId}
						className={`inline-flex items-center gap-2 text-sm text-ink ${disconnected || busy ? "opacity-45" : ""}`}
					>
						<span>{m.settings_ai_providers_enabled()}</span>
						<Switch
							id={enableId}
							checked={isNew ? draft.enabled : (profile?.enabled ?? draft.enabled)}
							disabled={disconnected || busy}
							loading={togglingEnabled}
							onCheckedChange={(next) => void handleHeaderToggle(next)}
						/>
					</label>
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
						requiresNewKey={requiresNewKey}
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
						<ProviderModelsHeader
							total={draft.models.length}
							enabledCount={enabledCount}
							query={modelQuery}
							busy={busy}
							disconnected={disconnected}
							discovering={discovering}
							requiresNewKey={requiresNewKey}
							onQueryChange={setModelQuery}
							onRediscover={() => void handleDiscover("merge")}
							onAddManualModel={handleAddManualModel}
						/>

						<ProviderModelTable
							models={draft.models}
							query={modelQuery}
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
