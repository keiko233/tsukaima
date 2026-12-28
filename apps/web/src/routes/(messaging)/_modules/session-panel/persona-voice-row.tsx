"use client";

import type {
	ConversationVoiceBinding,
	PersonaAutoVoiceMode,
	PersonaSummary,
	VoiceProfile,
} from "@tsukaima/contracts";
import {
	PreferenceRow,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";

export const INHERIT_VALUE = "__inherit__";

export function PersonaVoiceRow({
	personas,
	personaDraft,
	personaBaseline,
	voiceProfiles,
	voiceProfileDraft,
	voiceModeDraft,
	voiceExisting,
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
		<PreferenceRow
			label={m.chats_behaviour_persona_voice()}
			modified={
				modified
					? {
							text: m.chats_behaviour_modified(),
							onReset: () => {
								onPersonaChange(personaBaseline);
								onVoiceProfileChange(voiceExisting?.voiceProfileId ?? "");
								onVoiceModeChange(voiceExisting?.autoReplyMode ?? "inherit");
							},
						}
					: { text: m.chats_behaviour_following_default() }
			}
			align="start"
		>
			<div className="flex flex-col gap-2">
				<Select value={personaDraft} disabled={disabled} onValueChange={onPersonaChange}>
					<SelectTrigger aria-label={m.policy_persona()} size="sm" className="w-full min-w-44">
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
				{voiceProfiles.length > 0 ? (
					<>
						<Select
							value={voiceProfileDraft}
							disabled={disabled}
							onValueChange={onVoiceProfileChange}
						>
							<SelectTrigger
								aria-label={m.chats_behaviour_voice_profile()}
								size="sm"
								className="w-full min-w-44"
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
								className="w-full min-w-44"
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
		</PreferenceRow>
	);
}
