"use client";

import { Copy, Globe } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PersonaSummary, PersonaVoiceBinding } from "@tsukaima/contracts";
import {
	Chip,
	Field,
	Input,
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
import {
	PersonaVoiceFields,
	normalizePersonaVoiceDraft,
	samePersonaVoice,
} from "./persona-voice-fields";

export interface PersonaDraft {
	readonly name: string;
	readonly summary: string;
	readonly prompt: string;
	readonly selfAliases: readonly string[];
	readonly voice: PersonaVoiceBinding | undefined;
}

export function personaToDraft(persona?: PersonaSummary): PersonaDraft {
	if (persona === undefined) {
		return {
			name: "",
			summary: "",
			prompt: "",
			selfAliases: [],
			voice: undefined,
		};
	}
	return {
		name: persona.name,
		summary: persona.summary,
		prompt: persona.prompt,
		selfAliases: [...persona.selfAliases],
		voice: persona.voice,
	};
}

function countPersonaChanges(
	draft: PersonaDraft,
	baseline: PersonaDraft,
	isNew: boolean,
): number {
	if (isNew) {
		return draft.name.trim().length > 0 ||
			draft.summary.trim().length > 0 ||
			draft.prompt.trim().length > 0 ||
			draft.selfAliases.length > 0
			? 1
			: 0;
	}
	let count = 0;
	if (draft.name !== baseline.name) count += 1;
	if (draft.summary !== baseline.summary) count += 1;
	if (draft.prompt !== baseline.prompt) count += 1;
	if (JSON.stringify(draft.selfAliases) !== JSON.stringify(baseline.selfAliases)) count += 1;
	if (!samePersonaVoice(draft.voice, baseline.voice)) count += 1;
	return count;
}

export interface PersonaEditorViewProps {
	readonly isNew: boolean;
	readonly initialDraft?: PersonaDraft | undefined;
	readonly persona?: PersonaSummary | undefined;
	readonly isGlobal: boolean;
	readonly saving: boolean;
	readonly compact: boolean;
	readonly onBack: () => void;
	readonly onSave: (input: {
		readonly id?: string;
		readonly name: string;
		readonly summary: string;
		readonly prompt: string;
		readonly selfAliases: readonly string[];
		readonly isActive: boolean;
		readonly voice: PersonaVoiceBinding | null;
	}) => Promise<boolean>;
	readonly onToggleEnabled: (enabled: boolean) => Promise<void>;
	readonly onBindGlobal: () => void;
	readonly onDuplicate: (draft: PersonaDraft) => void;
}

export function PersonaEditorView({
	isNew,
	initialDraft,
	persona,
	isGlobal,
	saving,
	compact,
	onBack,
	onSave,
	onToggleEnabled,
	onBindGlobal,
	onDuplicate,
}: PersonaEditorViewProps) {
	const { disconnected } = useConnection();
	const serverBaseline = personaToDraft(persona);
	const serverBaselineKey = JSON.stringify(serverBaseline);
	const [draftBaseline, setDraftBaseline] = useState<PersonaDraft>(serverBaseline);
	const [draft, setDraft] = useState<PersonaDraft>(() => initialDraft ?? serverBaseline);
	const [aliasInput, setAliasInput] = useState("");
	const [toggling, setToggling] = useState(false);
	const loadedIdRef = useRef<string | undefined>(persona?.id);

	const dirtyCount = countPersonaChanges(draft, draftBaseline, isNew);
	const dirtyRef = useRef(dirtyCount > 0);
	dirtyRef.current = dirtyCount > 0;

	// P-SE-51: toggling isActive or refetching must never overwrite a dirty draft.
	useEffect(() => {
		if (isNew) return;
		const parsed = JSON.parse(serverBaselineKey) as PersonaDraft;
		if (loadedIdRef.current !== persona?.id) {
			loadedIdRef.current = persona?.id;
			setDraft(parsed);
			setDraftBaseline(parsed);
			return;
		}
		if (!dirtyRef.current) {
			setDraft(parsed);
			setDraftBaseline(parsed);
		}
	}, [isNew, persona?.id, serverBaselineKey]);

	const invalid =
		draft.name.trim().length === 0 ||
		draft.summary.trim().length === 0 ||
		draft.prompt.trim().length === 0 ||
		draft.name.length > 120 ||
		draft.summary.length > 1_000 ||
		draft.prompt.length > 20_000;

	const handleSave = useCallback(async (): Promise<boolean> => {
		if (invalid) return false;
		const ok = await onSave({
			...(persona === undefined ? {} : { id: persona.id }),
			name: draft.name.trim(),
			summary: draft.summary.trim(),
			prompt: draft.prompt,
			selfAliases: [...draft.selfAliases],
			isActive: persona?.isActive ?? true,
			voice: normalizePersonaVoiceDraft(draft.voice),
		});
		if (ok) {
			setDraftBaseline({
				name: draft.name.trim(),
				summary: draft.summary.trim(),
				prompt: draft.prompt,
				selfAliases: [...draft.selfAliases],
				voice: normalizePersonaVoiceDraft(draft.voice) ?? undefined,
			});
		}
		return ok;
	}, [draft, invalid, onSave, persona]);

	const handleDiscard = useCallback(() => {
		setDraft(serverBaseline);
		setDraftBaseline(serverBaseline);
		setAliasInput("");
	}, [serverBaseline]);

	useUnsavedChanges({
		dirty: dirtyCount > 0,
		name: draft.name.trim() || m.settings_personas_unsaved_persona(),
		count: dirtyCount,
		save: handleSave,
		discard: handleDiscard,
	});

	const addAlias = () => {
		const trimmed = aliasInput.trim();
		if (trimmed.length === 0) return;
		if (draft.selfAliases.length >= 50 || draft.selfAliases.includes(trimmed)) {
			setAliasInput("");
			return;
		}
		setDraft((current) => ({ ...current, selfAliases: [...current.selfAliases, trimmed] }));
		setAliasInput("");
	};

	const title = isNew
		? m.settings_personas_new_title()
		: draft.name.trim() || persona?.name || m.settings_personas_unsaved_persona();

	return (
		<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
			<PageHeader
				title={title}
				meta={
					isGlobal
						? [<Tag key="global">{m.settings_personas_global_default()}</Tag>]
						: undefined
				}
				back={compact ? { label: m.settings_personas_back_list(), onBack } : undefined}
				actions={
					isNew || persona === undefined
						? undefined
						: [
								{
									id: "bind-global",
									label: m.prompts_bind_global(),
									icon: <Globe aria-hidden="true" />,
									overflow: true,
									disabled: disconnected || isGlobal,
									onSelect: onBindGlobal,
								},
								{
									id: "duplicate",
									label: m.settings_personas_duplicate(),
									icon: <Copy aria-hidden="true" />,
									overflow: true,
									onSelect: () =>
										onDuplicate({
											...draft,
											name: `${draft.name}${m.settings_personas_duplicate_suffix()}`,
										}),
								},
							]
				}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-md:px-4">
				<div className="mx-auto flex w-full max-w-persona flex-col gap-6 pb-8">
					<div className="grid gap-4 sm:grid-cols-2">
						<Field label={m.prompts_persona_name()} required={draft.name.trim().length === 0}>
							<Input
								value={draft.name}
								maxLength={120}
								disabled={saving}
								onValueChange={(value) => setDraft((current) => ({ ...current, name: value }))}
							/>
						</Field>
						<Field
							label={m.settings_personas_field_summary()}
							required={draft.summary.trim().length === 0}
						>
							<Input
								value={draft.summary}
								maxLength={1_000}
								disabled={saving}
								onValueChange={(value) => setDraft((current) => ({ ...current, summary: value }))}
							/>
						</Field>
					</div>

					<Field
						label={m.settings_personas_field_how()}
						required={draft.prompt.trim().length === 0}
						hint={m.settings_personas_char_count({ count: String(draft.prompt.length) })}
					>
						<Textarea
							rows={11}
							autoGrow={{ maxRows: 30 }}
							maxLength={20_000}
							disabled={saving}
							value={draft.prompt}
							onValueChange={(value) => setDraft((current) => ({ ...current, prompt: value }))}
						/>
					</Field>

					<SettingsGroup>
						<PreferenceRow label={m.policy_persona_aliases()} align="start">
							<div className="flex w-full min-w-0 flex-col gap-2 sm:max-w-sm">
								<Input
									size="sm"
									disabled={saving || draft.selfAliases.length >= 50}
									placeholder={m.settings_personas_alias_placeholder()}
									value={aliasInput}
									onValueChange={setAliasInput}
									onKeyDown={(event) => {
										if (event.key === "Enter") {
											event.preventDefault();
											addAlias();
										}
									}}
								/>
								{draft.selfAliases.length > 0 ? (
									<div
										role="group"
										aria-label={m.policy_persona_aliases()}
										className="flex flex-wrap gap-1.5 touch:gap-2"
									>
										{draft.selfAliases.map((alias) => (
											<Chip
												key={alias}
												removeLabel={m.settings_personas_alias_remove({ alias })}
												onRemove={() =>
													setDraft((current) => ({
														...current,
														selfAliases: current.selfAliases.filter((item) => item !== alias),
													}))
												}
											>
												{alias}
											</Chip>
										))}
									</div>
								) : null}
							</div>
						</PreferenceRow>
						{!isNew && persona !== undefined ? (
							<PreferenceRow label={m.settings_personas_enabled()}>
								<Switch
									aria-label={m.settings_personas_enabled()}
									checked={persona.isActive}
									disabled={disconnected || toggling}
									loading={toggling}
									onCheckedChange={(checked) => {
										setToggling(true);
										void onToggleEnabled(checked).finally(() => setToggling(false));
									}}
								/>
							</PreferenceRow>
						) : null}
					</SettingsGroup>

					<PersonaVoiceFields
						value={draft.voice}
						onChange={(voice) => setDraft((current) => ({ ...current, voice }))}
					/>
				</div>
			</div>

			<SaveBar
				dirtyCount={dirtyCount}
				invalid={invalid || disconnected}
				saving={saving}
				saveLabel={m.prompts_save()}
				onSave={() => void handleSave()}
				onDiscard={handleDiscard}
			/>
		</div>
	);
}
