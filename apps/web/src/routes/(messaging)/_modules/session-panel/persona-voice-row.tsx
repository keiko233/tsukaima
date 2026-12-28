"use client";

import type {
	ConversationVoiceBinding,
	PersonaAutoVoiceMode,
	PersonaSummary,
	VoiceProfile,
} from "@tsukaima/contracts";
import {
	ErrorState,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	TextLink,
} from "@tsukaima/ui";
import type { ReactNode } from "react";
import { m } from "@/paraglide/messages";

export const INHERIT_VALUE = "__inherit__";

export function BehaviourRow({
	label,
	hint,
	modified,
	onReset,
	children,
}: {
	readonly label: ReactNode;
	readonly hint?: ReactNode;
	readonly modified: boolean;
	readonly onReset?: (() => void) | undefined;
	readonly children: ReactNode;
}) {
	return (
		<div className="space-y-2 border-b border-border py-3.5 first:pt-2 last:border-b-0">
			<div className="flex items-center justify-between gap-2">
				<div className="flex min-w-0 items-center gap-1.5">
					{modified ? (
						<span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-accent-ink" />
					) : null}
					<span className="truncate text-sm font-medium text-ink">{label}</span>
					{modified ? (
						<span className="shrink-0 text-xs font-medium text-accent-ink">
							{m.chats_behaviour_modified()}
						</span>
					) : null}
				</div>
				{modified ? (
					onReset ? (
						<TextLink onClick={onReset} className="shrink-0">
							{m.chats_behaviour_reset_field()}
						</TextLink>
					) : null
				) : (
					<span className="shrink-0 text-xs text-muted-foreground">
						{m.chats_behaviour_following_default()}
					</span>
				)}
			</div>
			<div className="w-full min-w-0">{children}</div>
			{hint != null ? (
				<p className="text-xs leading-4 text-muted-foreground">{hint}</p>
			) : null}
		</div>
	);
}

export function PersonaVoiceRow({
	personas,
	personaDraft,
	personaBaseline,
	voiceProfiles,
	voiceProfileDraft,
	voiceModeDraft,
	voiceExisting,
	voiceError,
	onRetryVoice,
	disabled,
	onlyModified,
	onPersonaChange,
	onVoiceProfileChange,
	onVoiceModeChange,
}: {
	readonly personas: readonly PersonaSummary[];
	readonly personaDraft: string;
	readonly personaBaseline: string;
	readonly voiceProfiles: readonly VoiceProfile[];
	readonly voiceProfileDraft: string;
	readonly voiceModeDraft: PersonaAutoVoiceMode;
	readonly voiceExisting: ConversationVoiceBinding | undefined;
	readonly voiceError?: string | null | undefined;
	readonly onRetryVoice?: (() => void) | undefined;
	readonly disabled: boolean;
	readonly onlyModified: boolean;
	readonly onPersonaChange: (next: string) => void;
	readonly onVoiceProfileChange: (next: string) => void;
	readonly onVoiceModeChange: (next: PersonaAutoVoiceMode) => void;
}) {
	const modified =
		personaDraft !== personaBaseline ||
		voiceProfileDraft !== (voiceExisting?.voiceProfileId ?? "") ||
		voiceModeDraft !== (voiceExisting?.autoReplyMode ?? "inherit");
	if (onlyModified && !modified) return null;

	return (
		<BehaviourRow
			label={m.chats_behaviour_persona_voice()}
			modified={modified}
			onReset={() => {
				onPersonaChange(personaBaseline);
				onVoiceProfileChange(voiceExisting?.voiceProfileId ?? "");
				onVoiceModeChange(voiceExisting?.autoReplyMode ?? "inherit");
			}}
		>
			<div className="flex w-full flex-col gap-2">
				<Select value={personaDraft} disabled={disabled} onValueChange={onPersonaChange}>
					<SelectTrigger aria-label={m.policy_persona()} size="sm" className="w-full">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value={INHERIT_VALUE} label={m.chats_behaviour_persona_inherit()}>
							{m.chats_behaviour_persona_inherit()}
						</SelectItem>
						{personas.map((persona) => (
							<SelectItem key={persona.id} value={persona.id} label={persona.name}>
								{persona.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				{voiceError ? (
					<ErrorState
						variant="row"
						title={m.chats_voice_load_failed()}
						description={voiceError}
						onRetry={onRetryVoice}
					/>
				) : voiceProfiles.length > 0 ? (
					<>
						<Select
							value={voiceProfileDraft}
							disabled={disabled}
							onValueChange={onVoiceProfileChange}
						>
							<SelectTrigger
								aria-label={m.chats_behaviour_voice_profile()}
								size="sm"
								className="w-full"
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="" label={m.session_voice_follow_persona()}>
									{m.session_voice_follow_persona()}
								</SelectItem>
								{voiceProfiles.map((profile) => (
									<SelectItem key={profile.id} value={profile.id} label={profile.name}>
										{profile.name}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Select
							value={voiceModeDraft}
							disabled={disabled}
							onValueChange={(value) => onVoiceModeChange(value as PersonaAutoVoiceMode)}
						>
							<SelectTrigger
								aria-label={m.chats_behaviour_voice_auto()}
								size="sm"
								className="w-full"
							>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="inherit" label={m.persona_voice_mode_inherit()}>
									{m.persona_voice_mode_inherit()}
								</SelectItem>
								<SelectItem value="off" label={m.persona_voice_mode_off()}>
									{m.persona_voice_mode_off()}
								</SelectItem>
								<SelectItem value="mirror-audio" label={m.persona_voice_mode_mirror()}>
									{m.persona_voice_mode_mirror()}
								</SelectItem>
								<SelectItem value="always" label={m.persona_voice_mode_always()}>
									{m.persona_voice_mode_always()}
								</SelectItem>
							</SelectContent>
						</Select>
					</>
				) : null}
			</div>
		</BehaviourRow>
	);
}
