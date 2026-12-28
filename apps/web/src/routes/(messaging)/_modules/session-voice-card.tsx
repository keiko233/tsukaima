"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ErrorState, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@tsukaima/ui";
import type {
	PersonaAutoVoiceMode,
	PersonaSummary,
	PolicyRevision,
} from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/button";
import { Volume2 } from "lucide-react";
import { useEffect, useState } from "react";
import {
	fetchSpeechSnapshot,
	setConversationVoiceBinding,
	SPEECH_PLUGIN_ID,
} from "@/lib/speech-rpc";
import { errorMessage } from "@/lib/toast";
import { m } from "@/paraglide/messages";

export function SessionVoiceOverrideCard(props: {
	readonly selectedPersona: PersonaSummary | undefined;
	readonly sessionId: string;
}) {
	const queryClient = useQueryClient();
	const snapshotQuery = useQuery({
		queryFn: fetchSpeechSnapshot,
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
		mutationFn: async () =>
			await setConversationVoiceBinding({
				autoReplyMode,
				conversationId: props.sessionId,
				voiceProfileId: voiceProfileId.length > 0 ? voiceProfileId : null,
			}),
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
		<section className="space-y-2.5 border-t border-border pt-3">
			<div className="flex items-center justify-between gap-2">
				<h3 className="flex items-center gap-1.5 text-xs font-semibold text-ink">
					<Volume2 className="size-3.5 text-muted-foreground" />
					{m.session_voice_heading()}
				</h3>
				{personaVoiceId ? (
					<span className="rounded-sm bg-accent-soft px-1.5 py-0.5 font-mono text-xs text-accent-ink">
						{personaVoiceId}
					</span>
				) : null}
			</div>

			{snapshotQuery.isError ? (
				<ErrorState
					variant="row"
					title={m.chats_voice_load_failed()}
					description={errorMessage(snapshotQuery.error)}
					onRetry={() => void snapshotQuery.refetch()}
				/>
			) : (
				<>
					<Select value={voiceProfileId} onValueChange={setVoiceProfileId}>
						<SelectTrigger aria-label={m.persona_voice_profile()}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{[
								{ label: m.session_voice_follow_persona(), value: "" },
								...profiles.map((profile) => ({
									label: `${profile.name} (${profile.id})`,
									value: profile.id,
								})),
							].map((option) => (
								<SelectItem
									key={option.value}
									value={option.value}
									label={option.label}
									{...("disabled" in option && option.disabled ? { disabled: true } : {})}
								>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>

					<Select
						value={autoReplyMode}
						onValueChange={(value) => setAutoReplyMode(value as PersonaAutoVoiceMode)}
					>
						<SelectTrigger aria-label={m.persona_voice_auto_mode()}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{[
								{ label: m.persona_voice_mode_inherit(), value: "inherit" },
								{ label: m.persona_voice_mode_off(), value: "off" },
								{ label: m.persona_voice_mode_mirror(), value: "mirror-audio" },
								{ label: m.persona_voice_mode_always(), value: "always" },
							].map((option) => (
								<SelectItem
									key={option.value}
									value={option.value}
									label={option.label}
									{...("disabled" in option && option.disabled ? { disabled: true } : {})}
								>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>

					{saveOverride.isError ? (
						<p role="alert" className="text-xs text-destructive">
							{errorMessage(saveOverride.error)}
						</p>
					) : null}

					<Button
						type="button"
						size="sm"
						variant="secondary"
						disabled={!dirty || saveOverride.isPending}
						onClick={() => saveOverride.mutate()}
					>
						{m.session_voice_save()}
					</Button>
				</>
			)}
		</section>
	);
}

export function PolicyRevisionHistorySection(props: {
	readonly history: readonly PolicyRevision[] | undefined;
}) {
	return (
		<section className="space-y-2 border-t border-border pt-3">
			<h3 className="text-xs font-semibold text-ink">{m.policy_history()}</h3>
			{props.history === undefined || props.history.length === 0 ? (
				<p className="text-xs text-muted-foreground">{m.policy_history_empty()}</p>
			) : (
				<ul className="space-y-1.5">
					{props.history.map((revision) => (
						<li
							key={revision.id}
							className="flex items-center justify-between gap-2 rounded-md border border-border px-2.5 py-1.5 text-xs"
						>
							<span className="min-w-0 truncate">
								{m.policy_version({ version: revision.policy.version })} · {revision.createdAt}
							</span>
							{revision.isActive ? (
								<span className="shrink-0 rounded-sm bg-accent-soft px-1.5 py-0.5 text-xs font-medium text-accent-ink">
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
