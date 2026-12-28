"use client";

import { Plus, RefreshCw, Search } from "lucide-react";
import { useState } from "react";
import { Button, Input } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";

export interface ProviderModelsHeaderProps {
	readonly total: number;
	readonly enabledCount: number;
	readonly query: string;
	readonly busy: boolean;
	readonly disconnected: boolean;
	readonly discovering: boolean;
	readonly requiresNewKey: boolean;
	readonly onQueryChange: (query: string) => void;
	readonly onRediscover: () => void;
	readonly onAddManualModel: (modelId: string) => void;
}

export function ProviderModelsHeader({
	total,
	enabledCount,
	query,
	busy,
	disconnected,
	discovering,
	requiresNewKey,
	onQueryChange,
	onRediscover,
	onAddManualModel,
}: ProviderModelsHeaderProps) {
	const [manualOpen, setManualOpen] = useState(false);
	const [manualModelId, setManualModelId] = useState("");

	const submitManual = () => {
		const trimmed = manualModelId.trim();
		if (trimmed.length === 0) return;
		onAddManualModel(trimmed);
		setManualModelId("");
		setManualOpen(false);
	};

	return (
		<>
			<div className="flex flex-wrap items-center justify-between gap-3">
				<div className="min-w-0">
					<h2 className="text-base font-semibold text-ink">
						{m.settings_ai_providers_models_heading()}
					</h2>
					<p className="text-xs text-muted-foreground tabular-nums">
						{m.settings_provider_models_summary({
							total: String(total),
							enabled: String(enabledCount),
						})}
					</p>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Input
						type="search"
						size="sm"
						value={query}
						onValueChange={onQueryChange}
						aria-label={m.settings_ai_providers_search_placeholder()}
						placeholder={m.settings_ai_providers_search_placeholder()}
						leadingIcon={<Search aria-hidden="true" />}
						className="w-52 max-sm:w-full"
					/>
					<Button
						size="sm"
						variant="secondary"
						disabled={disconnected || busy || discovering || requiresNewKey}
						loading={discovering}
						leadingIcon={<RefreshCw aria-hidden="true" />}
						onClick={onRediscover}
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
						onKeyDown={(e) => {
							if (e.key === "Enter") {
								e.preventDefault();
								submitManual();
							}
						}}
						className="flex-1"
					/>
					<Button
						size="sm"
						variant="primary"
						disabled={busy || manualModelId.trim().length === 0}
						onClick={submitManual}
					>
						{m.settings_ai_providers_add_model()}
					</Button>
				</div>
			) : null}
		</>
	);
}
