import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import type { PromptKey } from "@tsukaima/contracts";
import { Skeleton, useUnsavedGuard } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../_modules/hooks/use-media-query";
import { PersonaEditorView, type PersonaDraft } from "./_modules/persona-editor-view";
import { PersonasListColumn } from "./_modules/personas-list-column";
import { PromptEditorView } from "./_modules/prompt-editor-view";

function parseSearch(raw: Record<string, unknown>): {
	persona?: string | undefined;
	prompt?: string | undefined;
} {
	return {
		...(typeof raw.persona === "string" && raw.persona.length > 0 ? { persona: raw.persona } : {}),
		...(typeof raw.prompt === "string" && raw.prompt.length > 0 ? { prompt: raw.prompt } : {}),
	};
}

const PROMPT_KEYS: readonly PromptKey[] = [
	"chat-system",
	"chat-compaction",
	"coding-system",
	"workspace-task",
	"sidechat",
	"memory-extraction",
];

const promptLabels: Record<PromptKey, () => string> = {
	"chat-system": m.prompts_chat,
	"chat-compaction": m.prompts_chat_compaction,
	"coding-system": m.prompts_coding,
	"memory-extraction": m.prompts_memory,
	"workspace-task": m.prompts_workspace,
	sidechat: m.prompts_sidechat,
};

function isConflictError(error: unknown): boolean {
	if (error === null || typeof error !== "object") return false;
	const rec = error as { code?: unknown; status?: unknown; message?: unknown };
	if (rec.code === "CONFLICT" || rec.status === 409) return true;
	return (
		typeof rec.message === "string" &&
		/conflict|changed elsewhere|expectedoverride/iu.test(rec.message)
	);
}

function SettingsPersonasPage() {
	const navigate = useNavigate();
	const toast = useToast();
	const queryClient = useQueryClient();
	const guard = useUnsavedGuard();
	const compact = useMediaQuery("(max-width: 767px)");
	const { disconnected } = useConnection();
	const search = Route.useSearch();

	const [duplicateSeed, setDuplicateSeed] = useState<PersonaDraft | undefined>();
	const [conflictKey, setConflictKey] = useState<PromptKey | null>(null);

	const promptsQuery = useQuery(orpc.admin.prompts.list.queryOptions());
	const accessQuery = useQuery(orpc.admin.prompts.agentAccess.queryOptions());
	const personasQuery = useQuery(orpc.admin.personas.list.queryOptions());
	const bindingsQuery = useQuery(orpc.admin.personas.bindings.queryOptions());

	const refreshPersonas = () =>
		queryClient.invalidateQueries({ queryKey: orpc.admin.personas.key() });
	const refreshPrompts = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.prompts.list.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.contextStats.key() }),
		]);

	const upsertPersona = useMutation(
		orpc.admin.personas.upsert.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.policy_persona_saved());
				await refreshPersonas();
			},
		}),
	);

	const bindPersona = useMutation(
		orpc.admin.personas.bindPersona.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
		}),
	);

	const unbindPersona = useMutation(
		orpc.admin.personas.unbind.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
		}),
	);

	const updatePrompt = useMutation(
		orpc.admin.prompts.update.mutationOptions({
			onError: (error) => {
				if (isConflictError(error)) return;
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) });
			},
		}),
	);

	const setAgentAccess = useMutation(
		orpc.admin.prompts.setAgentAccess.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: () =>
				queryClient.invalidateQueries({ queryKey: orpc.admin.prompts.agentAccess.key() }),
		}),
	);

	const personas = personasQuery.data ?? [];
	const bindings = bindingsQuery.data ?? [];
	const globalBinding = bindings.find((binding) => binding.isActive && binding.isGlobal);

	const sessionCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const binding of bindings) {
			if (!binding.isActive || binding.isGlobal) continue;
			counts.set(binding.personaId, (counts.get(binding.personaId) ?? 0) + 1);
		}
		return counts;
	}, [bindings]);

	const hasExplicitSelection = search.persona !== undefined || search.prompt !== undefined;
	const activePersonaId =
		search.persona !== undefined
			? search.persona
			: search.prompt === undefined && !compact
				? (personas[0]?.id ?? undefined)
				: undefined;
	const activePromptKey: PromptKey | undefined =
		search.prompt !== undefined && PROMPT_KEYS.includes(search.prompt as PromptKey)
			? (search.prompt as PromptKey)
			: activePersonaId === undefined && !compact
				? "chat-system"
				: undefined;

	const selectedPersona =
		activePersonaId && activePersonaId !== "new"
			? personas.find((item) => item.id === activePersonaId)
			: undefined;
	const selectedPrompt = activePromptKey
		? promptsQuery.data?.find((item) => item.key === activePromptKey)
		: undefined;

	const selectPersona = (id: string, seed?: PersonaDraft) => {
		guard.run(() => {
			setDuplicateSeed(seed);
			setConflictKey(null);
			void navigate({ to: "/settings/personas", search: { persona: id } });
		});
	};

	const selectPrompt = (key: PromptKey) => {
		guard.run(() => {
			setDuplicateSeed(undefined);
			setConflictKey(null);
			void navigate({ to: "/settings/personas", search: { prompt: key } });
		});
	};

	const goBackToList = () => {
		guard.run(() => {
			setDuplicateSeed(undefined);
			void navigate({ to: "/settings/personas", search: {} });
		});
	};

	const handleBindGlobal = (personaId: string, name: string) => {
		const previousGlobalId = globalBinding?.personaId;
		bindPersona.mutate(
			{ personaId, scope: "global" },
			{
				onSuccess: async () => {
					await refreshPersonas();
					toast.show({
						title: m.settings_personas_set_global_done({ name }),
						undo: async () => {
							if (previousGlobalId !== undefined) {
								await bindPersona.mutateAsync({ personaId: previousGlobalId, scope: "global" });
							} else {
								await unbindPersona.mutateAsync({ scope: "global" });
							}
							await refreshPersonas();
						},
					});
				},
			},
		);
	};

	const handleResetPrompt = (promptKey: PromptKey, previousOverride: string) => {
		updatePrompt.mutate(
			{ key: promptKey, override: null, expectedOverride: previousOverride },
			{
				onSuccess: async () => {
					setConflictKey(null);
					await refreshPrompts();
					toast.show({
						title: m.settings_personas_prompt_reset_done({ name: promptLabels[promptKey]() }),
						undo: async () => {
							await updatePrompt.mutateAsync({
								key: promptKey,
								override: previousOverride,
								expectedOverride: null,
							});
							await refreshPrompts();
						},
					});
				},
			},
		);
	};

	const showListPane = !compact || !hasExplicitSelection;
	const showEditorPane = !compact || hasExplicitSelection;

	return (
		<div className="flex min-h-0 flex-1 overflow-hidden">
			{showListPane ? (
				<PersonasListColumn
					personas={personas}
					personasLoading={personasQuery.isLoading}
					personasError={personasQuery.isError ? personasQuery.error.message : null}
					onRetryPersonas={() => void personasQuery.refetch()}
					globalPersonaId={globalBinding?.personaId}
					sessionCounts={sessionCounts}
					prompts={promptsQuery.data}
					promptKeys={PROMPT_KEYS}
					promptLabel={(key) => promptLabels[key]()}
					promptsError={promptsQuery.isError ? promptsQuery.error.message : null}
					onRetryPrompts={() => void promptsQuery.refetch()}
					activePersonaId={activePersonaId}
					activePromptKey={activePromptKey}
					compact={compact}
					disconnected={disconnected}
					onSelectPersona={(id) => selectPersona(id)}
					onSelectPrompt={selectPrompt}
					onBackSettings={() => guard.run(() => void navigate({ to: "/settings" }))}
				/>
			) : null}

			{showEditorPane ? (
				activePersonaId === "new" ? (
					<PersonaEditorView
						key={`new:${duplicateSeed?.name ?? ""}`}
						isNew
						initialDraft={duplicateSeed}
						isGlobal={false}
						saving={upsertPersona.isPending}
						compact={compact}
						onBack={goBackToList}
						onSave={async (input) => {
							try {
								const saved = await upsertPersona.mutateAsync({
									name: input.name,
									summary: input.summary,
									prompt: input.prompt,
									selfAliases: [...input.selfAliases],
									...(input.voice === null ? {} : { voice: input.voice }),
								});
								setDuplicateSeed(undefined);
								void navigate({
									replace: true,
									to: "/settings/personas",
									search: { persona: saved.id },
								});
								return true;
							} catch {
								return false;
							}
						}}
						onToggleEnabled={async () => {}}
						onBindGlobal={() => {}}
						onDuplicate={() => {}}
					/>
				) : selectedPersona !== undefined ? (
					<PersonaEditorView
						key={`persona:${selectedPersona.id}`}
						isNew={false}
						persona={selectedPersona}
						isGlobal={globalBinding?.personaId === selectedPersona.id}
						saving={upsertPersona.isPending}
						compact={compact}
						onBack={goBackToList}
						onSave={async (input) => {
							try {
								await upsertPersona.mutateAsync({
									id: selectedPersona.id,
									name: input.name,
									summary: input.summary,
									prompt: input.prompt,
									selfAliases: [...input.selfAliases],
									voice: input.voice,
								});
								return true;
							} catch {
								return false;
							}
						}}
						onToggleEnabled={async (isActive) => {
							await upsertPersona.mutateAsync({
								id: selectedPersona.id,
								name: selectedPersona.name,
								summary: selectedPersona.summary,
								prompt: selectedPersona.prompt,
								selfAliases: selectedPersona.selfAliases,
								isActive,
								voice: selectedPersona.voice ?? null,
							});
						}}
						onBindGlobal={() => handleBindGlobal(selectedPersona.id, selectedPersona.name)}
						onDuplicate={(copy) => selectPersona("new", copy)}
					/>
				) : selectedPrompt !== undefined ? (
					<PromptEditorView
						key={`prompt:${selectedPrompt.key}`}
						promptKey={selectedPrompt.key}
						label={promptLabels[selectedPrompt.key]()}
						defaultText={selectedPrompt.defaultText}
						override={selectedPrompt.override}
						agentAccess={accessQuery.data}
						agentAccessPending={setAgentAccess.isPending}
						saving={updatePrompt.isPending}
						conflict={conflictKey === selectedPrompt.key}
						compact={compact}
						onBack={goBackToList}
						onSave={async (input) => {
							try {
								await updatePrompt.mutateAsync(input);
								setConflictKey(null);
								toast.success(m.toast_settings_saved());
								await refreshPrompts();
								return true;
							} catch (error) {
								if (isConflictError(error)) {
									setConflictKey(input.key);
									await promptsQuery.refetch();
								}
								return false;
							}
						}}
						onReset={(prev) => {
							if (prev !== null) handleResetPrompt(selectedPrompt.key, prev);
						}}
						onShowLatest={() => setConflictKey(null)}
						onToggleAgentAccess={(enabled) => setAgentAccess.mutate(enabled)}
					/>
				) : (
					<div className="flex flex-1 items-center justify-center p-6">
						<Skeleton variant="form" count={4} />
					</div>
				)
			) : null}
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/personas")({
	validateSearch: parseSearch,
	component: SettingsPersonasPage,
});
