"use client";

import { ArrowLeft, Plus } from "lucide-react";
import type { PersonaSummary, PromptKey } from "@tsukaima/contracts";
import {
	Avatar,
	Button,
	ErrorState,
	IconButton,
	ListRow,
	SectionLabel,
	Skeleton,
} from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";

export interface PersonasListColumnProps {
	readonly personas: readonly PersonaSummary[];
	readonly personasLoading: boolean;
	readonly personasError: string | null;
	readonly onRetryPersonas: () => void;
	readonly globalPersonaId?: string | undefined;
	readonly sessionCounts: ReadonlyMap<string, number>;
	readonly prompts: readonly { readonly key: PromptKey; readonly override: string | null }[] | undefined;
	readonly promptKeys: readonly PromptKey[];
	readonly promptLabel: (key: PromptKey) => string;
	readonly promptsError: string | null;
	readonly onRetryPrompts: () => void;
	readonly activePersonaId?: string | undefined;
	readonly activePromptKey?: PromptKey | undefined;
	readonly compact: boolean;
	readonly disconnected: boolean;
	readonly onSelectPersona: (id: string) => void;
	readonly onSelectPrompt: (key: PromptKey) => void;
	readonly onBackSettings: () => void;
}

export function PersonasListColumn({
	personas,
	personasLoading,
	personasError,
	onRetryPersonas,
	globalPersonaId,
	sessionCounts,
	prompts,
	promptKeys,
	promptLabel,
	promptsError,
	onRetryPrompts,
	activePersonaId,
	activePromptKey,
	compact,
	disconnected,
	onSelectPersona,
	onSelectPrompt,
	onBackSettings,
}: PersonasListColumnProps) {
	return (
		<aside
			aria-label={m.shell_settings_personas()}
			className={cn(
				"flex min-h-0 shrink-0 flex-col border-e border-border bg-background",
				compact ? "w-full border-e-0" : "w-column",
			)}
		>
			<div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border px-4 max-md:px-1">
				<div className="flex min-w-0 items-center gap-1">
					{compact ? (
						<IconButton
							size="md"
							label={m.shell_nav_settings()}
							icon={<ArrowLeft aria-hidden="true" />}
							onClick={onBackSettings}
						/>
					) : null}
					<h1 className="truncate text-lg font-semibold text-ink">{m.shell_settings_personas()}</h1>
				</div>
				<IconButton
					size="sm"
					label={m.prompts_create_persona()}
					disabled={disconnected}
					icon={<Plus aria-hidden="true" />}
					onClick={() => onSelectPersona("new")}
				/>
			</div>

			<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-4">
				<div className="flex items-center justify-between pe-2">
					<SectionLabel>{m.settings_personas_group_personas()}</SectionLabel>
					<span className="text-xs text-muted-foreground tabular-nums">{personas.length}</span>
				</div>
				{personasError !== null ? (
					<ErrorState variant="row" title={personasError} onRetry={onRetryPersonas} />
				) : personasLoading ? (
					<div className="px-2 py-2">
						<Skeleton variant="rows" count={2} />
					</div>
				) : personas.length === 0 ? (
					<div className="flex flex-col items-start gap-2 px-3 py-3">
						<p className="text-xs text-muted-foreground">{m.settings_personas_empty_title()}</p>
						<Button
							size="sm"
							variant="secondary"
							disabled={disconnected}
							leadingIcon={<Plus aria-hidden="true" />}
							onClick={() => onSelectPersona("new")}
						>
							{m.prompts_create_persona()}
						</Button>
					</div>
				) : (
					<ul className="flex flex-col gap-0.5">
						{personas.map((persona) => {
							const isGlobal = globalPersonaId === persona.id;
							const count = sessionCounts.get(persona.id) ?? 0;
							const parts: string[] = [];
							if (isGlobal) parts.push(m.settings_personas_global_default());
							if (count > 0) {
								parts.push(
									count === 1
										? m.settings_personas_sessions_one({ count: "1" })
										: m.settings_personas_sessions_other({ count: String(count) }),
								);
							}
							return (
								<ListRow
									key={persona.id}
									variant="item"
									selected={activePersonaId === persona.id}
									leading={<Avatar size={32} name={persona.name} />}
									title={persona.name}
									description={parts.join(" · ") || undefined}
									render={
										<a
											href={`?persona=${encodeURIComponent(persona.id)}`}
											onClick={(event) => {
												event.preventDefault();
												onSelectPersona(persona.id);
											}}
										/>
									}
								/>
							);
						})}
					</ul>
				)}

				<div className="flex items-center justify-between pe-2">
					<SectionLabel>{m.settings_personas_group_prompts()}</SectionLabel>
					<span className="text-xs text-muted-foreground tabular-nums">{promptKeys.length}</span>
				</div>
				{promptsError !== null ? (
					<ErrorState variant="row" title={promptsError} onRetry={onRetryPrompts} />
				) : (
					<ul className="flex flex-col gap-0.5">
						{promptKeys.map((key) => {
							const entry = prompts?.find((item) => item.key === key);
							const edited = entry?.override !== null && entry?.override !== undefined;
							return (
								<ListRow
									key={key}
									variant="nav"
									selected={activePromptKey === key}
									title={promptLabel(key)}
									meta={
										<span className="text-xs text-muted-foreground">
											{edited
												? m.settings_personas_state_edited()
												: m.settings_personas_state_builtin()}
										</span>
									}
									render={
										<a
											href={`?prompt=${encodeURIComponent(key)}`}
											onClick={(event) => {
												event.preventDefault();
												onSelectPrompt(key);
											}}
										/>
									}
								/>
							);
						})}
					</ul>
				)}
			</div>
		</aside>
	);
}
