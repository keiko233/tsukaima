"use client";

import {
	aiProviderApiModeSchema,
	aiProviderKindSchema,
	type AiProviderKeySource,
} from "@tsukaima/contracts";
import {
	Field,
	Input,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	SettingsGroup,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { DEFAULT_BASE_URL_HINT, type DraftState, providerKindLabel } from "./provider-draft";
import { ProviderKeyField } from "./provider-key-field";

export interface ProviderConnectionGroupProps {
	readonly idPrefix: string;
	readonly isNew: boolean;
	readonly apiKeySource?: AiProviderKeySource | undefined;
	readonly draft: DraftState;
	readonly supportsApiMode: boolean;
	readonly idError?: string | undefined;
	readonly baseUrlError?: string | undefined;
	readonly replacingKey: boolean;
	readonly requiresNewKey?: boolean | undefined;
	readonly busy: boolean;
	readonly disconnected: boolean;
	readonly discovering: boolean;
	readonly testResult: { readonly ok: boolean; readonly text: string } | null;
	readonly onChange: (updater: (current: DraftState) => DraftState) => void;
	readonly onToggleReplaceKey: () => void;
	readonly onToggleClearKey: (clear: boolean) => void;
	readonly onTestConnection: () => void;
}

export function ProviderConnectionGroup({
	idPrefix,
	isNew,
	apiKeySource,
	draft,
	supportsApiMode,
	idError,
	baseUrlError,
	replacingKey,
	requiresNewKey = false,
	busy,
	disconnected,
	discovering,
	testResult,
	onChange,
	onToggleReplaceKey,
	onToggleClearKey,
	onTestConnection,
}: ProviderConnectionGroupProps) {
	return (
		<SettingsGroup title={m.settings_provider_connection()}>
			<div className="flex flex-col gap-4 p-4">
				<div className="grid gap-4 sm:grid-cols-2">
					<Field label={m.settings_ai_providers_profile_name()}>
						<Input
							id={`${idPrefix}-name`}
							disabled={busy}
							placeholder={m.settings_ai_providers_profile_name_placeholder()}
							value={draft.name}
							onValueChange={(value) => onChange((current) => ({ ...current, name: value }))}
						/>
					</Field>
					<Field label={m.settings_ai_providers_kind()}>
						<Select
							disabled={!isNew || busy}
							value={draft.kind}
							onValueChange={(value) =>
								onChange((current) => ({
									...current,
									kind: aiProviderKindSchema.parse(value),
								}))
							}
						>
							<SelectTrigger id={`${idPrefix}-kind`} className="w-full">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{aiProviderKindSchema.options.map((kind) => (
									<SelectItem key={kind} value={kind}>
										{providerKindLabel(kind)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</Field>
				</div>

				{isNew ? (
					<Field
						label={m.settings_ai_providers_profile_id()}
						required={draft.id.trim().length === 0}
						{...(idError === undefined ? {} : { error: idError })}
					>
						<Input
							id={`${idPrefix}-id`}
							mono
							disabled={busy}
							invalid={idError !== undefined}
							value={draft.id}
							onValueChange={(value) => onChange((current) => ({ ...current, id: value }))}
						/>
					</Field>
				) : null}

				<Field
					label={m.settings_ai_providers_base_url()}
					required={draft.kind === "openai-compatible" && draft.baseUrl.trim().length === 0}
					{...(baseUrlError === undefined
						? draft.kind === "openai-compatible"
							? { hint: m.settings_ai_providers_base_url_required() }
							: {}
						: { error: baseUrlError })}
				>
					<Input
						id={`${idPrefix}-base-url`}
						mono
						type="url"
						disabled={busy}
						invalid={baseUrlError !== undefined}
						placeholder={DEFAULT_BASE_URL_HINT[draft.kind] ?? "https://api.example.com/v1"}
						value={draft.baseUrl}
						onValueChange={(value) => onChange((current) => ({ ...current, baseUrl: value }))}
					/>
				</Field>

				{supportsApiMode ? (
					<Field label={m.settings_ai_providers_api_mode()}>
						<Select
							disabled={busy}
							value={draft.apiMode}
							onValueChange={(value) =>
								onChange((current) => ({
									...current,
									apiMode: aiProviderApiModeSchema.parse(value),
								}))
							}
						>
							<SelectTrigger id={`${idPrefix}-api-mode`} className="w-full">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="inherit">{m.settings_ai_providers_api_mode_inherit()}</SelectItem>
								<SelectItem value="openai-completions">
									{m.settings_ai_providers_api_mode_completions()}
								</SelectItem>
								<SelectItem value="openai-responses">
									{m.settings_ai_providers_api_mode_responses()}
								</SelectItem>
							</SelectContent>
						</Select>
					</Field>
				) : null}

				<ProviderKeyField
					id={`${idPrefix}-api-key`}
					isNew={isNew}
					apiKeySource={apiKeySource}
					value={draft.apiKeyInput}
					replacing={replacingKey}
					requiresNewKey={requiresNewKey}
					clearStoredKey={draft.clearStoredKey}
					busy={busy}
					disconnected={disconnected}
					discovering={discovering}
					testResult={testResult}
					onValueChange={(value) => onChange((current) => ({ ...current, apiKeyInput: value }))}
					onToggleReplace={onToggleReplaceKey}
					onToggleClear={onToggleClearKey}
					onTestConnection={onTestConnection}
				/>
			</div>
		</SettingsGroup>
	);
}
