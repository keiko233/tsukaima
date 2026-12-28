"use client";

import { Zap } from "lucide-react";
import type { AiProviderKeySource } from "@tsukaima/contracts";
import { Button, Input } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";

export interface ProviderKeyFieldProps {
	readonly id: string;
	readonly isNew: boolean;
	readonly apiKeySource?: AiProviderKeySource | undefined;
	readonly value: string;
	readonly replacing: boolean;
	readonly requiresNewKey?: boolean | undefined;
	readonly clearStoredKey: boolean;
	readonly busy: boolean;
	readonly disconnected: boolean;
	readonly discovering: boolean;
	readonly testResult: { readonly ok: boolean; readonly text: string } | null;
	readonly onValueChange: (value: string) => void;
	readonly onToggleReplace: () => void;
	readonly onToggleClear: (clear: boolean) => void;
	readonly onTestConnection: () => void;
}

/**
 * Secret-safe API key field (P-SE-13): stored keys are never returned or rendered in the DOM,
 * toasts, or logs. Leaving the field untouched omits `apiKey` on save so the stored key stays.
 */
export function ProviderKeyField({
	id,
	isNew,
	apiKeySource,
	value,
	replacing,
	requiresNewKey = false,
	clearStoredKey,
	busy,
	disconnected,
	discovering,
	testResult,
	onValueChange,
	onToggleReplace,
	onToggleClear,
	onTestConnection,
}: ProviderKeyFieldProps) {
	const hasStoredKey = !isNew && apiKeySource === "stored";
	const showInput = !hasStoredKey || replacing;

	return (
		<div className="flex flex-col gap-1.5">
			<label htmlFor={id} className="text-sm font-medium text-ink">
				{m.settings_ai_providers_api_key()}
			</label>
			<div className="flex flex-wrap items-center gap-2">
				{hasStoredKey && !showInput ? (
					<div className="flex h-8 min-w-0 flex-1 items-center rounded-md border border-border bg-sunk px-2.5 text-sm text-ink-soft">
						{clearStoredKey
							? m.settings_ai_providers_api_key_cleared()
							: m.settings_provider_key_saved()}
					</div>
				) : (
					<Input
						id={id}
						type="password"
						mono
						autoComplete="new-password"
						disabled={busy || clearStoredKey}
						placeholder={
							clearStoredKey
								? m.settings_ai_providers_api_key_cleared()
								: apiKeySource === "env"
									? m.settings_ai_providers_api_key_env_placeholder()
									: m.settings_ai_providers_api_key_empty_placeholder()
						}
						value={value}
						onValueChange={onValueChange}
						className="min-w-48 flex-1"
					/>
				)}
				{hasStoredKey ? (
					clearStoredKey ? (
						<Button
							size="md"
							variant="secondary"
							disabled={busy}
							onClick={() => onToggleClear(false)}
						>
							{m.settings_ai_providers_api_key_keep()}
						</Button>
					) : (
						<>
							<Button size="md" variant="secondary" disabled={busy} onClick={onToggleReplace}>
								{replacing ? m.settings_ai_providers_cancel() : m.settings_provider_key_replace()}
							</Button>
							<Button
								size="md"
								variant="ghost"
								disabled={busy}
								onClick={() => onToggleClear(true)}
							>
								{m.settings_provider_key_clear()}
							</Button>
						</>
					)
				) : null}
				<Button
					size="md"
					variant="secondary"
					disabled={disconnected || busy || discovering || requiresNewKey}
					loading={discovering}
					leadingIcon={<Zap aria-hidden="true" />}
					onClick={onTestConnection}
				>
					{m.settings_provider_test_connection()}
				</Button>
			</div>
			{requiresNewKey ? (
				<p role="alert" className="text-xs text-warning">
					{m.settings_provider_endpoint_changed_key()}
				</p>
			) : null}
			<p className="text-xs text-muted-foreground">{m.settings_provider_key_note()}</p>
			{testResult === null ? null : (
				<p
					role="status"
					className={testResult.ok ? "text-xs text-success" : "text-xs text-destructive"}
				>
					{testResult.text}
				</p>
			)}
		</div>
	);
}
