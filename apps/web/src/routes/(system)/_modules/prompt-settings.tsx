"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import type { PersonaSummary, PersonaVoiceBinding, PromptKey } from "@tsukaima/contracts";
import {
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	EditorialGroup,
	EditorialSwitch,
	PreferenceRow,
} from "@tsukaima/ui";
import { Button } from "@tsukaima/ui/components/motion/button";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import {
	ActionBar,
	ConfirmDialog,
	EditorHeading,
	ErrorText,
	PromptText,
	SelectorGroup,
	SelectorItem,
} from "./prompt-selector";
import {
	PersonaIdentityInputs,
	PersonaVoiceFields,
	normalizePersonaVoiceDraft,
	samePersonaVoice,
} from "./persona-voice-fields";

const labels: Record<PromptKey, () => string> = {
	"chat-system": m.prompts_chat,
	"chat-compaction": m.prompts_chat_compaction,
	"coding-system": m.prompts_coding,
	"memory-extraction": m.prompts_memory,
	"workspace-task": m.prompts_workspace,
	sidechat: m.prompts_sidechat,
};

const PROMPT_KEYS: readonly PromptKey[] = [
	"chat-system",
	"chat-compaction",
	"coding-system",
	"workspace-task",
	"sidechat",
	"memory-extraction",
];

const inputClass =
	"h-8 w-full rounded-md border border-border bg-card px-2.5 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";

type Selection =
	| { kind: "template"; key: PromptKey }
	| { kind: "persona"; id: string }
	| { kind: "new" };

function TemplateEditor({
	defaultText,
	draft,
	onDraftChange,
	override,
	promptKey,
}: {
	defaultText: string;
	draft: string | undefined;
	onDraftChange: (text: string | undefined) => void;
	override: string | null;
	promptKey: PromptKey;
}) {
	const client = useQueryClient();
	const [confirmReset, setConfirmReset] = useState(false);
	const mutation = useMutation(
		orpc.admin.prompts.update.mutationOptions({
			onSuccess: async () => {
				await Promise.all([
					client.invalidateQueries({ queryKey: orpc.admin.prompts.list.key() }),
					client.invalidateQueries({ queryKey: orpc.admin.sessions.contextStats.key() }),
				]);
				onDraftChange(undefined);
			},
		}),
	);
	return (
		<div className="flex flex-col gap-4">
			<EditorHeading>{labels[promptKey]()}</EditorHeading>
			<PromptText
				label={m.prompts_text()}
				value={draft ?? override ?? defaultText}
				onChange={onDraftChange}
			/>
			<Disclosure>
				<DisclosureTrigger className="text-xs text-muted-foreground">
					{m.prompts_builtin()}
				</DisclosureTrigger>
				<DisclosurePanel>
					<pre className="font-mono text-xs whitespace-pre-wrap break-words text-muted-foreground">
						{defaultText || m.prompts_empty()}
					</pre>
				</DisclosurePanel>
			</Disclosure>
			<ActionBar dirty={draft !== undefined}>
				<Button
					size="sm"
					disabled={!draft || mutation.isPending}
					onClick={() => {
						if (draft !== undefined) {
							mutation.mutate({ key: promptKey, expectedOverride: override, override: draft });
						}
					}}
				>
					{m.prompts_save()}
				</Button>
				<Button
					size="sm"
					variant="outline"
					disabled={override === null || mutation.isPending}
					onClick={() => setConfirmReset(true)}
				>
					{m.prompts_reset()}
				</Button>
				{draft && (
					<Button
						size="sm"
						variant="ghost"
						disabled={mutation.isPending}
						onClick={() => {
							onDraftChange(undefined);
							mutation.reset();
						}}
					>
						{m.policy_reset_draft()}
					</Button>
				)}
			</ActionBar>
			<ErrorText error={mutation.error} />
			<ConfirmDialog
				actionLabel={m.prompts_reset()}
				description={m.prompts_reset_confirm({ name: labels[promptKey]() })}
				loading={mutation.isPending}
				open={confirmReset}
				onConfirm={() =>
					mutation.mutate(
						{ key: promptKey, expectedOverride: override, override: null },
						{ onSuccess: () => setConfirmReset(false) },
					)
				}
				onOpenChange={setConfirmReset}
				title={m.prompts_reset()}
			/>
		</div>
	);
}

function PersonaEditor({
	draft,
	isGlobal,
	onDraftChange,
	onVoiceDraftChange,
	persona,
	voiceDraft,
}: {
	draft: string | undefined;
	isGlobal: boolean;
	onDraftChange: (text: string | undefined) => void;
	onVoiceDraftChange: (voice: PersonaVoiceBinding | undefined) => void;
	persona: PersonaSummary;
	voiceDraft: PersonaVoiceBinding | undefined;
}) {
	const client = useQueryClient();
	const [confirmBind, setConfirmBind] = useState(false);
	const refresh = () => client.invalidateQueries({ queryKey: orpc.admin.personas.key() });
	const save = useMutation(
		orpc.admin.personas.upsert.mutationOptions({
			onSuccess: async () => {
				await refresh();
				onDraftChange(undefined);
			},
		}),
	);
	const bind = useMutation(orpc.admin.personas.bindPersona.mutationOptions({ onSuccess: refresh }));
	const nextPrompt = draft ?? persona.prompt;
	const voiceChanged = !samePersonaVoice(voiceDraft, persona.voice);
	const dirty = (draft !== undefined && draft !== persona.prompt) || voiceChanged;
	return (
		<div className="flex flex-col gap-4">
			<EditorHeading meta={isGlobal ? m.prompts_global() : undefined}>{persona.name}</EditorHeading>
			<PersonaVoiceFields value={voiceDraft} onChange={onVoiceDraftChange} />
			<PromptText label={m.prompts_persona()} value={nextPrompt} onChange={onDraftChange} />
			<ActionBar dirty={dirty}>
				<Button
					size="sm"
					disabled={!nextPrompt.trim() || !dirty || save.isPending}
					onClick={() =>
						save.mutate({
							id: persona.id,
							name: persona.name,
							prompt: nextPrompt,
							selfAliases: persona.selfAliases,
							summary: persona.summary,
							voice: normalizePersonaVoiceDraft(voiceDraft),
						})
					}
				>
					{m.prompts_save()}
				</Button>
				<Button
					size="sm"
					variant="outline"
					disabled={isGlobal || bind.isPending}
					onClick={() => setConfirmBind(true)}
				>
					{m.prompts_bind_global()}
				</Button>
				{dirty && (
					<Button
						size="sm"
						variant="ghost"
						disabled={save.isPending}
						onClick={() => {
							onDraftChange(undefined);
							onVoiceDraftChange(persona.voice);
							save.reset();
						}}
					>
						{m.policy_reset_draft()}
					</Button>
				)}
			</ActionBar>
			<ErrorText error={save.error ?? bind.error} />
			<ConfirmDialog
				actionLabel={m.prompts_bind_global()}
				description={m.prompts_bind_global_confirm({ name: persona.name })}
				loading={bind.isPending}
				open={confirmBind}
				onConfirm={() =>
					bind.mutate(
						{ personaId: persona.id, scope: "global" },
						{ onSuccess: () => setConfirmBind(false) },
					)
				}
				onOpenChange={setConfirmBind}
				title={m.prompts_bind_global()}
			/>
		</div>
	);
}

function NewPersona() {
	const client = useQueryClient();
	const [name, setName] = useState("");
	const [summary, setSummary] = useState("");
	const [prompt, setPrompt] = useState("");
	const [voice, setVoice] = useState<PersonaVoiceBinding>();
	const create = useMutation(
		orpc.admin.personas.upsert.mutationOptions({
			onSuccess: async () => {
				setName("");
				setSummary("");
				setPrompt("");
				setVoice(undefined);
				await client.invalidateQueries({ queryKey: orpc.admin.personas.key() });
			},
		}),
	);
	return (
		<form
			className="flex flex-col gap-4"
			onSubmit={(event) => {
				event.preventDefault();
				const normalizedVoice = normalizePersonaVoiceDraft(voice);
				create.mutate({
					name,
					prompt,
					summary,
					...(normalizedVoice === null ? {} : { voice: normalizedVoice }),
				});
			}}
		>
			<EditorHeading>{m.prompts_create_persona()}</EditorHeading>
			<PersonaIdentityInputs
				inputClass={inputClass}
				name={name}
				onNameChange={setName}
				onSummaryChange={setSummary}
				summary={summary}
			/>
			<PersonaVoiceFields value={voice} onChange={setVoice} />
			<PromptText label={m.prompts_persona()} value={prompt} onChange={setPrompt} />
			<ActionBar dirty={name.trim().length > 0 || summary.trim().length > 0 || prompt.length > 0}>
				<Button type="submit" size="sm" disabled={create.isPending || !prompt.trim()}>
					{m.prompts_create_persona()}
				</Button>
			</ActionBar>
			<ErrorText error={create.error} />
		</form>
	);
}

export function PromptSettings() {
	const client = useQueryClient();
	const prompts = useQuery(orpc.admin.prompts.list.queryOptions());
	const access = useQuery(orpc.admin.prompts.agentAccess.queryOptions());
	const personas = useQuery(orpc.admin.personas.list.queryOptions());
	const bindings = useQuery(orpc.admin.personas.bindings.queryOptions());
	const setAccess = useMutation(
		orpc.admin.prompts.setAgentAccess.mutationOptions({
			onSuccess: () => client.invalidateQueries({ queryKey: orpc.admin.prompts.agentAccess.key() }),
		}),
	);
	const [selection, setSelection] = useState<Selection>({
		kind: "template",
		key: "chat-system",
	});
	// Selections are keyed instead of remounted, so switching away from an edited prompt
	// does not throw the draft away; a draft is only dropped once it is saved or discarded.
	const [templateDrafts, setTemplateDrafts] = useState<Record<string, string>>({});
	const [personaDrafts, setPersonaDrafts] = useState<Record<string, string>>({});
	const [personaVoiceDrafts, setPersonaVoiceDrafts] = useState<
		Record<string, PersonaVoiceBinding | undefined>
	>({});
	const selectionKey =
		selection.kind === "template"
			? `template:${selection.key}`
			: selection.kind === "persona"
				? `persona:${selection.id}`
				: "new";
	const accessId = useId();
	const globalPersona = bindings.data?.find((binding) => binding.isActive && binding.isGlobal);
	const activePersonas = (personas.data ?? []).filter((persona) => persona.isActive);
	const selectedTemplate =
		selection.kind === "template"
			? prompts.data?.find((entry) => entry.key === selection.key)
			: undefined;
	const selectedPersona =
		selection.kind === "persona"
			? activePersonas.find((persona) => persona.id === selection.id)
			: undefined;

	return (
		<div className="flex flex-col gap-6">
			<EditorialGroup framed>
				<PreferenceRow
					label={m.prompts_agent_access()}
					hint={m.prompts_agent_description()}
					htmlFor={accessId}
				>
					<EditorialSwitch
						id={accessId}
						checked={access.data ?? false}
						disabled={access.data === undefined || setAccess.isPending}
						onCheckedChange={(checked) => setAccess.mutate(checked)}
					/>
				</PreferenceRow>
				<ErrorText error={access.error ?? setAccess.error} />
			</EditorialGroup>
			<ErrorText error={prompts.error ?? personas.error ?? bindings.error} />
			<div className="grid gap-5 md:grid-cols-[13.5rem_minmax(0,1fr)] md:gap-0">
				<nav
					aria-label={m.prompts_title()}
					className="flex flex-col gap-4 md:border-e md:border-border md:pe-4"
				>
					<SelectorGroup title={m.prompts_title()}>
						{PROMPT_KEYS.map((key) => (
							<SelectorItem
								key={key}
								selected={selection.kind === "template" && selection.key === key}
								onClick={() => setSelection({ kind: "template", key })}
							>
								{labels[key]()}
							</SelectorItem>
						))}
					</SelectorGroup>
					<SelectorGroup title={m.prompts_persona()}>
						{activePersonas.map((persona) => (
							<SelectorItem
								key={persona.id}
								selected={selection.kind === "persona" && selection.id === persona.id}
								onClick={() => setSelection({ kind: "persona", id: persona.id })}
							>
								{persona.name}
							</SelectorItem>
						))}
						<SelectorItem
							selected={selection.kind === "new"}
							onClick={() => setSelection({ kind: "new" })}
						>
							+ {m.prompts_create_persona()}
						</SelectorItem>
					</SelectorGroup>
				</nav>
				<div className="min-w-0 md:ps-5">
					{selectedTemplate === undefined ? null : (
						<TemplateEditor
							key={`template:${selectedTemplate.key}`}
							defaultText={selectedTemplate.defaultText}
							draft={templateDrafts[selectedTemplate.key]}
							onDraftChange={(text) =>
								setTemplateDrafts((current) =>
									text === undefined
										? Object.fromEntries(
												Object.entries(current).filter(([key]) => key !== selectedTemplate.key),
											)
										: { ...current, [selectedTemplate.key]: text },
								)
							}
							override={selectedTemplate.override}
							promptKey={selectedTemplate.key}
						/>
					)}
					{selectedPersona === undefined ? null : (
						<PersonaEditor
							key={`persona:${selectedPersona.id}`}
							draft={personaDrafts[selectedPersona.id]}
							isGlobal={globalPersona?.personaId === selectedPersona.id}
							onDraftChange={(text) =>
								setPersonaDrafts((current) =>
									text === undefined
										? Object.fromEntries(
												Object.entries(current).filter(([key]) => key !== selectedPersona.id),
											)
										: { ...current, [selectedPersona.id]: text },
								)
							}
							onVoiceDraftChange={(voice) =>
								setPersonaVoiceDrafts((current) => ({ ...current, [selectedPersona.id]: voice }))
							}
							persona={selectedPersona}
							voiceDraft={personaVoiceDrafts[selectedPersona.id]}
						/>
					)}
					{selection.kind === "new" ? <NewPersona key={selectionKey} /> : null}
				</div>
			</div>
		</div>
	);
}
