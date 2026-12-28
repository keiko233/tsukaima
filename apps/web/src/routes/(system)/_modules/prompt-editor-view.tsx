"use client";

import { RotateCcw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { PromptKey } from "@tsukaima/contracts";
import {
	Banner,
	Button,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	PageHeader,
	PreferenceRow,
	SaveBar,
	SettingsGroup,
	Switch,
	Tag,
	Textarea,
	useUnsavedChanges,
} from "@tsukaima/ui";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";

export interface PromptEditorViewProps {
	readonly promptKey: PromptKey;
	readonly label: string;
	readonly defaultText: string;
	readonly override: string | null;
	readonly agentAccess: boolean | undefined;
	readonly agentAccessPending: boolean;
	readonly saving: boolean;
	readonly conflict: boolean;
	readonly compact: boolean;
	readonly onBack: () => void;
	readonly onSave: (input: {
		readonly key: PromptKey;
		readonly override: string;
		readonly expectedOverride: string | null;
	}) => Promise<boolean>;
	readonly onReset: (previousOverride: string | null) => void;
	readonly onShowLatest: () => void;
	readonly onToggleAgentAccess: (enabled: boolean) => void;
}

export function PromptEditorView({
	promptKey,
	label,
	defaultText,
	override,
	agentAccess,
	agentAccessPending,
	saving,
	conflict,
	compact,
	onBack,
	onSave,
	onReset,
	onShowLatest,
	onToggleAgentAccess,
}: PromptEditorViewProps) {
	const { disconnected } = useConnection();
	const effective = override ?? defaultText;
	const [draft, setDraft] = useState<string>(effective);
	const [baseOverride, setBaseOverride] = useState<string | null>(override);
	const [showLatest, setShowLatest] = useState(false);

	useEffect(() => {
		if (!conflict) setShowLatest(false);
	}, [conflict]);

	useEffect(() => {
		if (override !== baseOverride && draft === (baseOverride ?? defaultText)) {
			setBaseOverride(override);
			setDraft(override ?? defaultText);
		}
	}, [baseOverride, defaultText, draft, override]);

	const dirty = draft !== (baseOverride ?? defaultText);

	const handleSave = useCallback(async (): Promise<boolean> => {
		const ok = await onSave({
			key: promptKey,
			override: draft,
			expectedOverride: baseOverride,
		});
		if (ok) {
			setBaseOverride(draft);
		}
		return ok;
	}, [baseOverride, draft, onSave, promptKey]);

	const handleDiscard = useCallback(() => {
		setBaseOverride(override);
		setDraft(override ?? defaultText);
		setShowLatest(false);
		onShowLatest();
	}, [defaultText, onShowLatest, override]);

	useUnsavedChanges({
		dirty,
		name: label,
		count: dirty ? 1 : 0,
		save: handleSave,
		discard: handleDiscard,
	});

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
			<PageHeader
				title={label}
				meta={[
					<Tag key="state">
						{override !== null
							? m.settings_personas_state_edited()
							: m.settings_personas_state_builtin()}
					</Tag>,
				]}
				back={compact ? { label: m.settings_personas_back_list(), onBack } : undefined}
				actions={[
					{
						id: "reset-prompt",
						label: m.prompts_reset(),
						icon: <RotateCcw aria-hidden="true" />,
						disabled: disconnected || saving || override === null,
						onSelect: () => {
							if (override === null) return;
							onReset(override);
						},
					},
				]}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-md:px-4">
				<div className="mx-auto flex w-full max-w-persona flex-col gap-6 pb-8">
					{conflict ? (
						<Banner
							tone="warning"
							variant="block"
							title={m.settings_personas_prompt_conflict()}
							action={
								<Button
									size="sm"
									variant="secondary"
									onClick={() => setShowLatest((current) => !current)}
								>
									{showLatest
										? m.settings_personas_prompt_hide_latest()
										: m.settings_personas_prompt_show_latest()}
								</Button>
							}
						/>
					) : null}

					{conflict && showLatest ? (
						<div className="grid gap-4 lg:grid-cols-2">
							<div className="flex min-w-0 flex-col gap-1.5">
								<span className="text-xs font-medium text-muted-foreground">
									{m.settings_personas_prompt_draft_label()}
								</span>
								<Textarea
									mono
									rows={14}
									autoGrow={{ maxRows: 40 }}
									maxLength={20_000}
									disabled={saving}
									aria-label={label}
									value={draft}
									onValueChange={setDraft}
								/>
							</div>
							<div className="flex min-w-0 flex-col gap-1.5">
								<span className="text-xs font-medium text-muted-foreground">
									{m.settings_personas_prompt_latest_label()}
								</span>
								<pre
									aria-label={m.settings_personas_prompt_latest_label()}
									className="min-h-64 overflow-auto rounded-md border border-border bg-sunk p-3 font-mono text-xs whitespace-pre-wrap wrap-anywhere text-ink-soft"
								>
									{effective || m.prompts_empty()}
								</pre>
							</div>
						</div>
					) : (
						<Textarea
							mono
							rows={14}
							autoGrow={{ maxRows: 40 }}
							maxLength={20_000}
							disabled={saving}
							aria-label={label}
							value={draft}
							onValueChange={setDraft}
						/>
					)}

					<div className="rounded-xl border border-border bg-card px-4 py-3">
						<Disclosure>
							<DisclosureTrigger className="text-sm font-medium text-ink-soft">
								{m.prompts_builtin()}
							</DisclosureTrigger>
							<DisclosurePanel>
								<pre className="mt-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground">
									{defaultText || m.prompts_empty()}
								</pre>
							</DisclosurePanel>
						</Disclosure>
					</div>

					<SettingsGroup>
						<PreferenceRow
							label={m.prompts_agent_access()}
							hint={m.prompts_agent_description()}
						>
							<Switch
								aria-label={m.prompts_agent_access()}
								checked={agentAccess ?? false}
								disabled={disconnected || agentAccess === undefined || agentAccessPending}
								onCheckedChange={onToggleAgentAccess}
							/>
						</PreferenceRow>
					</SettingsGroup>
				</div>
			</div>

			<SaveBar
				dirtyCount={dirty ? 1 : 0}
				invalid={disconnected}
				saving={saving}
				saveLabel={m.prompts_save()}
				onSave={() => void handleSave()}
				onDiscard={handleDiscard}
			/>
		</div>
	);
}
