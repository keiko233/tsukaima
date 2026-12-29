"use client";

import { useQuery } from "@tanstack/react-query";
import { Play } from "lucide-react";
import { useState } from "react";
import {
	SPEECH_EMOTIONS,
	type PersonaAutoVoiceMode,
	type PersonaVoiceBinding,
	type VoiceProfile,
} from "@tsukaima/contracts";
import {
	ErrorState,
	IconButton,
	NumberInput,
	PreferenceRow,
	SegmentedControl,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	SettingsGroup,
} from "@tsukaima/ui";
import { runtimeUrl } from "@/lib/runtime-url";
import { callSpeechRpc, SPEECH_PLUGIN_ID, SPEECH_RPC } from "@/lib/speech-rpc";
import { errorMessage } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";

export function speechEmotionLabel(emotion: string): string {
	switch (emotion) {
		case "__auto__":
		case "auto":
			return m.settings_personas_emotion_auto();
		case "neutral":
			return m.settings_personas_emotion_neutral();
		case "happy":
			return m.settings_personas_emotion_happy();
		case "angry":
			return m.settings_personas_emotion_angry();
		case "sad":
			return m.settings_personas_emotion_sad();
		case "afraid":
			return m.settings_personas_emotion_afraid();
		case "disgusted":
			return m.settings_personas_emotion_disgusted();
		case "melancholic":
			return m.settings_personas_emotion_melancholic();
		case "surprised":
			return m.settings_personas_emotion_surprised();
		case "calm":
			return m.settings_personas_emotion_calm();
		case "whisper":
			return m.settings_personas_emotion_whisper();
		case "excited":
			return m.settings_personas_emotion_excited();
		default:
			return emotion;
	}
}

export function normalizePersonaVoiceDraft(
	value: PersonaVoiceBinding | undefined,
): PersonaVoiceBinding | null {
	if (value === undefined) return null;
	const profileId = value.voiceProfileId?.trim() || null;
	const autoMode = value.autoReplyMode ?? "inherit";
	const emotion = value.defaultEmotion?.trim() || undefined;
	const speed =
		value.speed !== undefined && Number.isFinite(value.speed)
			? Math.min(3, Math.max(0.25, Number(value.speed.toFixed(2))))
			: undefined;
	if (
		profileId === null &&
		autoMode === "inherit" &&
		emotion === undefined &&
		speed === undefined
	) {
		return null;
	}
	return {
		autoReplyMode: autoMode,
		...(emotion === undefined ? {} : { defaultEmotion: emotion }),
		...(speed === undefined ? {} : { speed }),
		voiceProfileId: profileId,
	};
}

export function samePersonaVoice(
	left: PersonaVoiceBinding | undefined,
	right: PersonaVoiceBinding | undefined,
): boolean {
	return (
		JSON.stringify(normalizePersonaVoiceDraft(left)) ===
		JSON.stringify(normalizePersonaVoiceDraft(right))
	);
}

export function PersonaVoiceFields(props: {
	readonly onChange: (next: PersonaVoiceBinding) => void;
	readonly value: PersonaVoiceBinding | undefined;
}) {
	const { disconnected } = useConnection();
	const profilesQuery = useQuery({
		queryFn: async () => {
			const res = await callSpeechRpc<unknown>(SPEECH_RPC.profilesList, {});
			return Array.isArray(res) ? (res as VoiceProfile[]) : [];
		},
		queryKey: ["plugin-rpc", SPEECH_PLUGIN_ID, "profiles.list"],
		retry: false,
	});

	const [previewUrl, setPreviewUrl] = useState<string | null>(null);
	const [previewing, setPreviewing] = useState(false);
	const [previewError, setPreviewError] = useState<string | null>(null);

	if (profilesQuery.isError) {
		return (
			<SettingsGroup title={m.persona_voice_heading()}>
				<div className="px-4 py-3">
					<ErrorState
						variant="row"
						title={m.settings_personas_voice_off()}
						description={errorMessage(profilesQuery.error)}
						onRetry={() => void profilesQuery.refetch()}
					/>
				</div>
			</SettingsGroup>
		);
	}

	const current: PersonaVoiceBinding = {
		autoReplyMode: props.value?.autoReplyMode ?? "inherit",
		...(props.value?.defaultEmotion ? { defaultEmotion: props.value.defaultEmotion } : {}),
		...(props.value?.speed !== undefined ? { speed: props.value.speed } : {}),
		voiceProfileId: props.value?.voiceProfileId ?? null,
	};

	const profiles = profilesQuery.data ?? [];

	const handleAudition = async () => {
		setPreviewing(true);
		setPreviewError(null);
		try {
			const res = await callSpeechRpc<{ readonly mediaId?: string; readonly mediaUrl?: string }>(
				SPEECH_RPC.synthesizePreview,
				{
					...(current.defaultEmotion ? { emotion: current.defaultEmotion } : {}),
					...(current.speed !== undefined ? { speed: current.speed } : {}),
					text: m.persona_voice_preview_sample(),
					...(current.voiceProfileId ? { voiceProfileId: current.voiceProfileId } : {}),
				},
			);
			if (typeof res.mediaId === "string" && res.mediaId.length > 0) {
				setPreviewUrl(runtimeUrl(`/media/${encodeURIComponent(res.mediaId)}`));
			} else if (typeof res.mediaUrl === "string" && res.mediaUrl.length > 0) {
				setPreviewUrl(runtimeUrl(res.mediaUrl));
			}
		} catch (error) {
			setPreviewError(error instanceof Error ? error.message : String(error));
		} finally {
			setPreviewing(false);
		}
	};

	return (
		<SettingsGroup title={m.persona_voice_heading()}>
			<PreferenceRow label={m.persona_voice_profile()} hint={m.settings_personas_voice_hint()}>
				<div className="flex items-center gap-1.5 touch:gap-2">
					<Select
						value={current.voiceProfileId ?? "__none__"}
						onValueChange={(value) =>
							props.onChange({
								...current,
								voiceProfileId: value === "__none__" ? null : value,
							})
						}
					>
						<SelectTrigger aria-label={m.persona_voice_profile()} size="sm" className="min-w-44">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="__none__">{m.persona_voice_unassigned()}</SelectItem>
							{profiles.map((profile) => (
								<SelectItem
									key={profile.id}
									value={profile.id}
									label={`${profile.name} (${profile.id})`}
								>
									{profile.name} ({profile.id})
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<IconButton
						size="sm"
						label={previewing ? m.persona_voice_previewing() : m.persona_voice_preview()}
						disabled={disconnected || previewing}
						icon={<Play aria-hidden="true" />}
						onClick={() => void handleAudition()}
					/>
				</div>
			</PreferenceRow>

			<PreferenceRow label={m.persona_voice_auto_mode()}>
				<SegmentedControl
					size="sm"
					aria-label={m.persona_voice_auto_mode()}
					value={current.autoReplyMode ?? "inherit"}
					onValueChange={(value) =>
						props.onChange({ ...current, autoReplyMode: value as PersonaAutoVoiceMode })
					}
					options={[
						{ value: "inherit", label: m.persona_voice_mode_inherit() },
						{ value: "off", label: m.persona_voice_mode_off() },
						{ value: "mirror-audio", label: m.persona_voice_mode_mirror() },
						{ value: "always", label: m.persona_voice_mode_always() },
					]}
				/>
			</PreferenceRow>

			<PreferenceRow label={m.persona_voice_emotion()}>
				<Select
					value={current.defaultEmotion ?? "__auto__"}
					onValueChange={(value) => {
						const next = { ...current };
						if (value === "__auto__") delete next.defaultEmotion;
						else next.defaultEmotion = value;
						props.onChange(next);
					}}
				>
					<SelectTrigger aria-label={m.persona_voice_emotion()} size="sm" className="min-w-36">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="__auto__" label={speechEmotionLabel("auto")}>
							{speechEmotionLabel("auto")}
						</SelectItem>
						{SPEECH_EMOTIONS.map((emotion) => (
							<SelectItem key={emotion} value={emotion} label={speechEmotionLabel(emotion)}>
								{speechEmotionLabel(emotion)}
							</SelectItem>
						))}
						{current.defaultEmotion &&
						!SPEECH_EMOTIONS.includes(current.defaultEmotion as (typeof SPEECH_EMOTIONS)[number]) ? (
							<SelectItem value={current.defaultEmotion} label={current.defaultEmotion}>
								{current.defaultEmotion}
							</SelectItem>
						) : null}
					</SelectContent>
				</Select>
			</PreferenceRow>

			<PreferenceRow label={m.persona_voice_speed()}>
				<NumberInput
					aria-label={m.persona_voice_speed()}
					size="sm"
					unit="x"
					placeholder={m.settings_personas_speed_placeholder()}
					min={0.25}
					max={3}
					step={0.05}
					value={current.speed ?? Number.NaN}
					onValueChange={(parsed) => {
						const next = { ...current };
						if (!Number.isFinite(parsed)) delete next.speed;
						else next.speed = parsed;
						props.onChange(next);
					}}
				/>
			</PreferenceRow>

			{previewUrl !== null ? (
				<div className="border-t border-border px-4 py-3">
					<audio controls className="h-8 w-full max-w-sm" preload="metadata" src={previewUrl} />
				</div>
			) : null}
			{previewError !== null ? (
				<p role="alert" className="border-t border-border px-4 py-2 text-xs text-destructive">
					{previewError}
				</p>
			) : null}
		</SettingsGroup>
	);
}
