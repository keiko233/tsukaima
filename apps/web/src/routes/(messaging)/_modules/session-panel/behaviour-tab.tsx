"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type {
	ConversationPolicy,
	ConversationPolicyView,
	ConversationVoiceBinding,
	PersonaAutoVoiceMode,
	VoiceProfile,
} from "@tsukaima/contracts";
import { defaultConversationPolicy } from "@tsukaima/contracts";
import {
	Banner,
	Button,
	ErrorState,
	Input,
	SaveBar,
	SettingsMoreRow,
	Skeleton,
	TextLink,
	useUnsavedGuard,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import {
	POLICY_FIELD_CATALOG,
	POLICY_GROUPS,
	diffPolicies,
	getPolicyPath,
	policyValuesEqual,
	setPolicyPath,
} from "../../../_modules/policy/field-catalog";
import { PolicyFieldRow } from "../../../_modules/policy/field-catalog-renderer";
import { hasInvalidPolicyDraft } from "../../../_modules/policy/policy-draft";
import { toPolicyPatch } from "../../../_modules/policy/policy-patch";
import { BehaviourCommonRows, INHERIT_VALUE } from "./behaviour-common-rows";

const SPEECH_PLUGIN_ID = "speech-generation";

export function BehaviourTab({ sessionId }: { readonly sessionId: string }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();

	const session = useQuery(orpc.admin.sessions.get.queryOptions({ input: { sessionId } }));
	const policy = useQuery(
		orpc.admin.policies.get.queryOptions({ input: { conversationId: sessionId } }),
	);
	const settings = useQuery(orpc.admin.settings.get.queryOptions());
	const personas = useQuery(orpc.admin.personas.list.queryOptions());
	const bindings = useQuery(orpc.admin.personas.bindings.queryOptions());
	const voiceSnapshot = useQuery({
		queryFn: async () => {
			const res = await orpc.admin.plugins.rpc.call({
				input: {},
				method: "snapshot",
				pluginId: SPEECH_PLUGIN_ID,
			});
			return res as {
				readonly conversationBindings?: readonly ConversationVoiceBinding[];
				readonly profiles?: readonly VoiceProfile[];
			};
		},
		queryKey: ["plugin-rpc", SPEECH_PLUGIN_ID, "snapshot"],
		retry: false,
	});

	const [search, setSearch] = useState("");
	const [onlyModified, setOnlyModified] = useState(false);
	const [draft, setDraft] = useState<ConversationPolicy | undefined>();
	const [personaDraft, setPersonaDraft] = useState(INHERIT_VALUE);
	const [voiceProfileDraft, setVoiceProfileDraft] = useState("");
	const [voiceModeDraft, setVoiceModeDraft] = useState<PersonaAutoVoiceMode>("inherit");
	const [memorySaving, setMemorySaving] = useState(false);
	const [memorySaved, setMemorySaved] = useState(false);

	const globalBaseline = policy.data?.global?.policy ?? defaultConversationPolicy;
	const savedPolicy = policy.data?.policy;
	const boundPersona = bindings.data?.find((item) => item.conversationId === sessionId);
	const personaBaseline = boundPersona?.personaId ?? INHERIT_VALUE;
	const voiceExisting = voiceSnapshot.data?.conversationBindings?.find(
		(entry) => entry.conversationId === sessionId,
	);

	useEffect(() => {
		setDraft(undefined);
		setMemorySaved(false);
	}, [sessionId]);

	useEffect(() => {
		if (savedPolicy && !draft) {
			setDraft(structuredClone(savedPolicy));
		}
	}, [draft, savedPolicy]);

	useEffect(() => {
		setPersonaDraft(personaBaseline);
	}, [personaBaseline, sessionId]);

	useEffect(() => {
		setVoiceProfileDraft(voiceExisting?.voiceProfileId ?? "");
		setVoiceModeDraft(voiceExisting?.autoReplyMode ?? "inherit");
	}, [voiceExisting?.autoReplyMode, voiceExisting?.voiceProfileId, sessionId]);

	const changedPolicyCount =
		draft && savedPolicy ? diffPolicies(savedPolicy, draft).length : 0;
	const modelChanged =
		draft && savedPolicy
			? !policyValuesEqual(draft.model, savedPolicy.model) ||
				!policyValuesEqual(draft.thinking, savedPolicy.thinking)
			: false;
	const personaChanged = personaDraft !== personaBaseline;
	const voiceChanged =
		voiceProfileDraft !== (voiceExisting?.voiceProfileId ?? "") ||
		voiceModeDraft !== (voiceExisting?.autoReplyMode ?? "inherit");
	const dirtyCount =
		changedPolicyCount + (modelChanged ? 1 : 0) + (personaChanged ? 1 : 0) + (voiceChanged ? 1 : 0);
	const isDirty = dirtyCount > 0;
	const invalid = draft ? hasInvalidPolicyDraft(draft) : false;

	const savePolicy = useMutation(
		orpc.admin.policies.update.mutationOptions({
			onError: (error) => toast.error(m.policy_save_failed(), { description: errorMessage(error) }),
			onSuccess: async (view: ConversationPolicyView) => {
				setDraft(structuredClone(view.policy));
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: orpc.admin.policies.key() }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
				]);
			},
		}),
	);

	const resetPolicy = useMutation(
		orpc.admin.policies.reset.mutationOptions({
			onError: (error) => toast.error(m.policy_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				setDraft(undefined);
				toast.success(m.chats_behaviour_reset_all_done());
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: orpc.admin.policies.key() }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
				]);
			},
		}),
	);

	const bindPersona = useMutation(orpc.admin.personas.bindPersona.mutationOptions());
	const unbindPersona = useMutation(orpc.admin.personas.unbind.mutationOptions());

	const handleDiscard = () => {
		if (savedPolicy) setDraft(structuredClone(savedPolicy));
		setPersonaDraft(personaBaseline);
		setVoiceProfileDraft(voiceExisting?.voiceProfileId ?? "");
		setVoiceModeDraft(voiceExisting?.autoReplyMode ?? "inherit");
	};

	const handleSave = async () => {
		if (!draft || invalid || disconnected) return;
		try {
			if (changedPolicyCount > 0 || modelChanged) {
				await savePolicy.mutateAsync({
					conversationId: sessionId,
					policy: toPolicyPatch(draft),
					scope: "conversation",
				});
			}
			if (personaChanged) {
				if (personaDraft === INHERIT_VALUE) {
					await unbindPersona.mutateAsync({
						conversationId: sessionId,
						scope: "conversation",
					});
				} else {
					await bindPersona.mutateAsync({
						conversationId: sessionId,
						personaId: personaDraft,
						scope: "conversation",
					});
				}
				await queryClient.invalidateQueries({ queryKey: orpc.admin.personas.key() });
			}
			if (voiceChanged) {
				await orpc.admin.plugins.rpc.call({
					input: {
						autoReplyMode: voiceModeDraft,
						conversationId: sessionId,
						voiceProfileId: voiceProfileDraft.length > 0 ? voiceProfileDraft : null,
					},
					method: "bindings.setConversation",
					pluginId: SPEECH_PLUGIN_ID,
				});
				await queryClient.invalidateQueries({ queryKey: ["plugin-rpc", SPEECH_PLUGIN_ID] });
			}
			toast.success(m.policy_saved());
		} catch (error) {
			toast.error(m.policy_save_failed(), { description: errorMessage(error) });
		}
	};

	const handleMemoryToggleImmediate = async (checked: boolean) => {
		if (!draft || !savedPolicy || disconnected) return;
		const previous = draft.memoryCompactionEnabled;
		setMemorySaving(true);
		setMemorySaved(false);
		setDraft(setPolicyPath(draft, "memoryCompactionEnabled", checked));
		try {
			const view = await savePolicy.mutateAsync({
				conversationId: sessionId,
				policy: { memoryCompactionEnabled: checked },
				scope: "conversation",
			});
			setDraft(structuredClone(view.policy));
			setMemorySaved(true);
		} catch {
			setDraft((current) =>
				current ? setPolicyPath(current, "memoryCompactionEnabled", previous) : current,
			);
		} finally {
			setMemorySaving(false);
		}
	};

	useUnsavedGuard({
		dirty: isDirty,
		id: `chat-behaviour:${sessionId}`,
		label: m.chats_panel_tab_behaviour(),
		onDiscard: handleDiscard,
		onSave: handleSave,
	});

	const overriddenCount = useMemo(() => {
		if (!draft) return 0;
		return diffPolicies(globalBaseline, draft).length;
	}, [draft, globalBaseline]);

	const query = search.trim().toLowerCase();
	const filteredAdvanced = useMemo(() => {
		if (!draft) return [];
		return POLICY_FIELD_CATALOG.filter((field) => {
			if (onlyModified && policyValuesEqual(getPolicyPath(draft, field.key), getPolicyPath(globalBaseline, field.key))) {
				return false;
			}
			if (query.length === 0) return true;
			return (
				field.label().toLowerCase().includes(query) ||
				(field.hint?.().toLowerCase().includes(query) ?? false) ||
				field.key.toLowerCase().includes(query)
			);
		});
	}, [draft, globalBaseline, onlyModified, query]);

	if (policy.isPending || !draft) {
		return (
			<div className="p-4">
				<Skeleton variant="form" count={5} />
			</div>
		);
	}
	if (policy.isError) {
		return (
			<div className="p-4">
				<ErrorState
					variant="row"
					title={policy.error.message}
					onRetry={() => void policy.refetch()}
				/>
			</div>
		);
	}

	const isConversationScoped = policy.data.source.scope === "conversation";
	const saving = savePolicy.isPending || bindPersona.isPending || unbindPersona.isPending;

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 pb-20">
				<Input
					aria-label={m.chats_behaviour_search()}
					placeholder={m.chats_behaviour_search()}
					value={search}
					onValueChange={setSearch}
					leadingIcon={<Search aria-hidden="true" />}
				/>

				{overriddenCount > 0 ? (
					<Banner
						tone="info"
						variant="block"
						title={m.chats_behaviour_modified_banner({ count: overriddenCount })}
						action={
							<div className="flex flex-wrap items-center gap-2">
								<TextLink onClick={() => setOnlyModified((current) => !current)}>
									{m.chats_behaviour_only_modified()}
								</TextLink>
								{isConversationScoped ? (
									<Button
										size="sm"
										variant="ghost"
										disabled={disconnected || resetPolicy.isPending}
										onClick={() => resetPolicy.mutate({ conversationId: sessionId })}
									>
										{m.chats_behaviour_reset_all()}
									</Button>
								) : null}
							</div>
						}
					/>
				) : null}

				{!isConversationScoped ? (
					<p className="text-xs text-muted-foreground">{m.chats_behaviour_snapshot_notice()}</p>
				) : null}

				{query.length === 0 ? (
					<BehaviourCommonRows
						draft={draft}
						baseline={globalBaseline}
						isGroup={session.data?.chat.kind === "group"}
						models={settings.data?.availableModels ?? []}
						personas={personas.data ?? []}
						personaDraft={personaDraft}
						personaBaseline={personaBaseline}
						voiceProfiles={voiceSnapshot.data?.profiles ?? []}
						voiceProfileDraft={voiceProfileDraft}
						voiceModeDraft={voiceModeDraft}
						voiceExisting={voiceExisting}
						disabled={disconnected || saving}
						memorySaving={memorySaving}
						memorySaved={memorySaved}
						onlyModified={onlyModified}
						onChange={setDraft}
						onPersonaChange={setPersonaDraft}
						onVoiceProfileChange={setVoiceProfileDraft}
						onVoiceModeChange={setVoiceModeDraft}
						onMemoryToggleImmediate={(checked) => void handleMemoryToggleImmediate(checked)}
					/>
				) : null}

				<div className="overflow-hidden rounded-xl border border-border bg-card">
					<div className="border-b border-border px-4 py-2 text-xs font-medium text-muted-foreground">
						{m.chats_behaviour_advanced_title({ count: POLICY_FIELD_CATALOG.length })}
					</div>
					{filteredAdvanced.length === 0 ? (
						<p className="px-4 py-3 text-xs text-muted-foreground">
							{m.chats_behaviour_no_results()}
						</p>
					) : (
						POLICY_GROUPS.map((group) => {
							const fields = filteredAdvanced.filter((field) => field.group === group.id);
							if (fields.length === 0) return null;
							const groupModified = fields.filter(
								(field) =>
									!policyValuesEqual(
										getPolicyPath(draft, field.key),
										getPolicyPath(globalBaseline, field.key),
									),
							).length;
							return (
								<SettingsMoreRow
									key={group.id}
									label={group.label()}
									count={fields.length}
									modifiedCount={groupModified}
									defaultOpen={query.length > 0}
								>
									<div className="-mx-4">
										{fields.map((field) => (
											<PolicyFieldRow
												key={field.key}
												field={field}
												draft={draft}
												baseline={globalBaseline}
												disabled={disconnected || saving}
												onChange={setDraft}
											/>
										))}
									</div>
								</SettingsMoreRow>
							);
						})
					)}
				</div>
			</div>

			<SaveBar
				id={`chat-behaviour:${sessionId}`}
				dirtyCount={dirtyCount}
				disabled={disconnected || invalid}
				saving={saving}
				onDiscard={handleDiscard}
				onSave={() => void handleSave()}
			/>
		</div>
	);
}
