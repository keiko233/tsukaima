"use client";

import { useEffect, useId, useMemo, useState } from "react";
import {
	aiProviderApiModeSchema,
	aiProviderKindSchema,
	aiProviderModelSchema,
	aiProviderProfileSchema,
	type AiProviderDiscoverInput,
	type AiProviderDiscoverOutput,
	type AiProviderProfile,
	type AiProviderProfilePublic,
} from "@tsukaima/contracts";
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
import { Plus, RefreshCw, Trash2 } from "lucide-react";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { FormActionBar } from "../../_modules/ui/form-action-bar";
import { Modal, ModalActions } from "../../_modules/ui/modal";
import {
	DEFAULT_BASE_URL_HINT,
	type DraftState,
	draftFromProfile,
	mergeDiscoveredModels,
	providerKindLabel,
} from "./provider-draft";
import { ProviderModelList } from "./provider-model-list";

/** Edits one provider profile (or a new one) in place; the caller owns persistence. */
export function ProviderEditor({
	busy,
	isNew = false,
	onCancel,
	onDelete,
	onDiscover,
	onSave,
	profile,
}: {
	readonly busy: boolean;
	readonly isNew?: boolean;
	readonly onCancel?: () => void;
	readonly onDelete?: () => void;
	readonly onDiscover: (input: AiProviderDiscoverInput) => Promise<AiProviderDiscoverOutput>;
	readonly onSave: (input: {
		readonly apiKey?: string | null;
		readonly profile: AiProviderProfile;
	}) => Promise<void>;
	readonly profile?: AiProviderProfilePublic;
}) {
	const toast = useToast();
	const idPrefix = useId();
	const [draft, setDraft] = useState<DraftState>(() => draftFromProfile(profile));
	const [manualModelId, setManualModelId] = useState("");
	const [discovering, setDiscovering] = useState(false);
	const [confirmDelete, setConfirmDelete] = useState(false);

	// A refetch hands back a new object with the same content; keying the baseline on the
	// serialized draft keeps in-progress edits instead of wiping them on every refetch.
	const baselineKey = JSON.stringify(draftFromProfile(profile));
	const baseline = useMemo(() => JSON.parse(baselineKey) as DraftState, [baselineKey]);
	useEffect(() => {
		if (!isNew) setDraft(baseline);
	}, [baseline, isNew]);
	const dirty = isNew || JSON.stringify(draft) !== baselineKey;

	const supportsApiMode = draft.kind === "openai" || draft.kind === "openai-compatible";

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
			toast.success(
				m.settings_ai_providers_discover_success({ count: String(result.models.length) }),
			);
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
			...(profile?.defaultHeaders === undefined ? {} : { defaultHeaders: profile.defaultHeaders }),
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
		const apiKey = draft.clearStoredKey ? null : trimmedKey.length > 0 ? trimmedKey : undefined;
		try {
			await onSave({
				...(apiKey === undefined ? {} : { apiKey }),
				profile: candidate.data,
			});
		} catch {
			// The caller already reports the failure; keep the draft so nothing typed is lost.
			return;
		}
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
		(draft.name.trim().length > 0 ? draft.name.trim() : undefined) ?? providerKindLabel(draft.kind);

	return (
		<div className="flex flex-col gap-6">
			<EditorialGroup
				framed
				title={title}
				actions={
					profile === undefined ? null : (
						<span className="font-mono text-xs text-muted-foreground">{profile.providerId}</span>
					)
				}
			>
				{isNew ? (
					<>
						<PreferenceRow htmlFor={`${idPrefix}-kind`} label={m.settings_ai_providers_kind()}>
							<EditorialSelect
								disabled={busy}
								value={draft.kind}
								onValueChange={(value) =>
									setDraft((current) => ({ ...current, kind: aiProviderKindSchema.parse(value) }))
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
						<PreferenceRow htmlFor={`${idPrefix}-id`} label={m.settings_ai_providers_profile_id()}>
							<Input
								id={`${idPrefix}-id`}
								disabled={busy}
								value={draft.id}
								onChange={(value) => setDraft((current) => ({ ...current, id: value }))}
							/>
						</PreferenceRow>
					</>
				) : null}
				<PreferenceRow htmlFor={`${idPrefix}-name`} label={m.settings_ai_providers_profile_name()}>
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
							: undefined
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
					<PreferenceRow htmlFor={`${idPrefix}-api-mode`} label={m.settings_ai_providers_api_mode()}>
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
				<PreferenceRow htmlFor={`${idPrefix}-api-key`} label={m.settings_ai_providers_api_key()}>
					<div className="flex flex-col gap-2">
						<Input
							id={`${idPrefix}-api-key`}
							disabled={busy || draft.clearStoredKey}
							placeholder={apiKeyPlaceholder}
							type="password"
							value={draft.apiKeyInput}
							onChange={(value) => setDraft((current) => ({ ...current, apiKeyInput: value }))}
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
			</EditorialGroup>

			<EditorialGroup
				title={m.settings_ai_providers_models_heading()}
				actions={
					<Button
						size="xs"
						variant="outline"
						disabled={busy || discovering}
						leadingIcon={<RefreshCw className={discovering ? "animate-spin" : undefined} />}
						onClick={() => void handleDiscover()}
					>
						{discovering ? m.settings_ai_providers_discovering() : m.settings_ai_providers_discover()}
					</Button>
				}
			>
				<div className="flex flex-col gap-3">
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
					<ProviderModelList
						models={draft.models}
						supportsApiMode={supportsApiMode}
						onModelsChange={(update) =>
							setDraft((current) => ({ ...current, models: update(current.models) }))
						}
					/>
				</div>
			</EditorialGroup>

			<FormActionBar
				dirty={dirty}
				saveDisabled={busy}
				saveLabel={busy ? m.settings_ai_providers_saving() : m.settings_ai_providers_save()}
				onSave={() => void handleSave()}
			>
				{onDelete !== undefined ? (
					<Button
						size="sm"
						variant="ghost"
						disabled={busy}
						leadingIcon={<Trash2 />}
						onClick={() => setConfirmDelete(true)}
					>
						{m.settings_ai_providers_delete()}
					</Button>
				) : null}
				{onCancel !== undefined ? (
					<Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
						{m.settings_ai_providers_cancel()}
					</Button>
				) : null}
			</FormActionBar>
			<Modal
				open={confirmDelete}
				onOpenChange={setConfirmDelete}
				title={m.settings_ai_providers_delete()}
				description={m.settings_ai_providers_delete_confirm({ name: title })}
			>
				<ModalActions>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						disabled={busy}
						onClick={() => setConfirmDelete(false)}
					>
						{m.cancel()}
					</Button>
					<Button
						type="button"
						size="sm"
						variant="danger"
						disabled={busy}
						onClick={() => {
							setConfirmDelete(false);
							onDelete?.();
						}}
					>
						{m.settings_ai_providers_delete()}
					</Button>
				</ModalActions>
			</Modal>
		</div>
	);
}
