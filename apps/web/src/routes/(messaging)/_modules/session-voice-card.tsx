"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	ConversationVoiceBinding,
	PersonaAutoVoiceMode,
	PersonaSummary,
	PolicyRevision,
	VoiceProfile,
} from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/motion/button";
import { Volume2 } from "lucide-react";
import { useEffect, useState } from "react";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { Field, fieldClass } from "../../_modules/policy/conversation-policy-fields";

const SPEECH_PLUGIN_ID = "speech-generation";

export function SessionVoiceOverrideCard(props: {
	readonly selectedPersona: PersonaSummary | undefined;
	readonly sessionId: string;
}) {
	const queryClient = useQueryClient();
	const snapshotQuery = useQuery({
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

	const profiles = snapshotQuery.data?.profiles ?? [];
	const existing = snapshotQuery.data?.conversationBindings?.find(
		(entry) => entry.conversationId === props.sessionId,
	);

	const [voiceProfileId, setVoiceProfileId] = useState<string>("");
	const [autoReplyMode, setAutoReplyMode] = useState<PersonaAutoVoiceMode>("inherit");

	useEffect(() => {
		setVoiceProfileId(existing?.voiceProfileId ?? "");
		setAutoReplyMode(existing?.autoReplyMode ?? "inherit");
	}, [existing?.autoReplyMode, existing?.voiceProfileId, props.sessionId]);

	const saveOverride = useMutation({
		mutationFn: async () => {
			return await orpc.admin.plugins.rpc.call({
				input: {
					autoReplyMode,
					conversationId: props.sessionId,
					voiceProfileId: voiceProfileId.length > 0 ? voiceProfileId : null,
				},
				method: "bindings.setConversation",
				pluginId: SPEECH_PLUGIN_ID,
			});
		},
		onSuccess: async () => {
			await queryClient.invalidateQueries({
				queryKey: ["plugin-rpc", SPEECH_PLUGIN_ID],
			});
		},
	});

	const personaVoiceId = props.selectedPersona?.voice?.voiceProfileId ?? null;
	const dirty =
		voiceProfileId !== (existing?.voiceProfileId ?? "") ||
		autoReplyMode !== (existing?.autoReplyMode ?? "inherit");

	return (
		<section className="space-y-2.5 border-t border-border/60 pt-3">
			<div className="flex items-center justify-between gap-2">
				<h3 className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
					<Volume2 className="size-3.5 text-muted-foreground" />
					{m.session_voice_heading()}
				</h3>
				{personaVoiceId ? (
					<span className="rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] text-primary">
						{personaVoiceId}
					</span>
				) : null}
			</div>

			<Field label={m.persona_voice_profile()}>
				<select
					className={fieldClass}
					value={voiceProfileId}
					onChange={(e) => setVoiceProfileId(e.target.value)}
				>
					<option value="">{m.session_voice_follow_persona()}</option>
					{profiles.map((profile) => (
						<option key={profile.id} value={profile.id}>
							{profile.name} ({profile.id})
						</option>
					))}
				</select>
			</Field>

			<Field label={m.persona_voice_auto_mode()}>
				<select
					className={fieldClass}
					value={autoReplyMode}
					onChange={(e) => setAutoReplyMode(e.target.value as PersonaAutoVoiceMode)}
				>
					<option value="inherit">{m.persona_voice_mode_inherit()}</option>
					<option value="off">{m.persona_voice_mode_off()}</option>
					<option value="mirror-audio">{m.persona_voice_mode_mirror()}</option>
					<option value="always">{m.persona_voice_mode_always()}</option>
				</select>
			</Field>

			<Button
				type="button"
				size="sm"
				variant="outline"
				disabled={!dirty || saveOverride.isPending}
				onClick={() => saveOverride.mutate()}
			>
				{m.session_voice_save()}
			</Button>
		</section>
	);
}

export function PolicyRevisionHistorySection(props: {
	readonly history: readonly PolicyRevision[] | undefined;
}) {
	return (
		<section className="space-y-2 border-t border-border/60 pt-3">
			<h3 className="text-xs font-semibold text-foreground">{m.policy_history()}</h3>
			{props.history === undefined || props.history.length === 0 ? (
				<p className="text-[11px] text-muted-foreground">{m.policy_history_empty()}</p>
			) : (
				<ul className="space-y-1.5">
					{props.history.map((revision) => (
						<li
							key={revision.id}
							className="flex items-center justify-between gap-2 rounded-md border border-border/70 px-2.5 py-1.5 text-[11px]"
						>
							<span className="min-w-0 truncate">
								{m.policy_version({ version: revision.policy.version })} · {revision.createdAt}
							</span>
							{revision.isActive ? (
								<span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
									{m.policy_revision_active()}
								</span>
							) : null}
						</li>
					))}
				</ul>
			)}
		</section>
	);
}
