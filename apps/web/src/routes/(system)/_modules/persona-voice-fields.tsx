"use client";

import { useQuery } from "@tanstack/react-query";
import {
	SPEECH_EMOTIONS,
	type PersonaAutoVoiceMode,
	type PersonaVoiceBinding,
	type VoiceProfile,
} from "@tsukaima/contracts";
import {
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
} from "@tsukaima/ui";
import { Button } from "@tsukaima/ui/components/motion/button";
import { Play, Volume2 } from "lucide-react";
import { useState } from "react";
import { orpc } from "@/lib/api";
import { runtimeUrl } from "@/lib/runtime-url";
import { m } from "@/paraglide/messages";

const SPEECH_PLUGIN_ID = "speech-generation";

const inputClass =
	"h-8 w-full rounded-md border border-border bg-card px-2.5 text-xs text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";

function VoiceSelect({
	label,
	onChange,
	options,
	value,
}: {
	label: string;
	onChange: (value: string) => void;
	options: readonly { readonly label: string; readonly value: string }[];
	value: string;
}) {
	return (
		<div className="flex flex-col gap-1 text-xs">
			<span className="block font-medium text-muted-foreground">{label}</span>
			<EditorialSelect value={value} onValueChange={onChange}>
				<EditorialSelectTrigger aria-label={label} variant="field">
					<EditorialSelectValue />
				</EditorialSelectTrigger>
				<EditorialSelectContent>
					{options.map((option) => (
						<EditorialSelectItem key={option.value} value={option.value} label={option.label}>
							{option.label}
						</EditorialSelectItem>
					))}
				</EditorialSelectContent>
			</EditorialSelect>
		</div>
	);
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
	const profilesQuery = useQuery({
		queryFn: async () => {
			const res = await orpc.admin.plugins.rpc.call({
				input: {},
				method: "profiles.list",
				pluginId: SPEECH_PLUGIN_ID,
			});
			return Array.isArray(res) ? (res as VoiceProfile[]) : [];
		},
		queryKey: ["plugin-rpc", SPEECH_PLUGIN_ID, "profiles.list"],
		retry: false,
	});

	const [previewUrl, setPreviewUrl] = useState<string | null>(null);
	const [previewing, setPreviewing] = useState(false);
	const [previewError, setPreviewError] = useState<string | null>(null);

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
			const res = (await orpc.admin.plugins.rpc.call({
				input: {
					...(current.defaultEmotion ? { emotion: current.defaultEmotion } : {}),
					...(current.speed !== undefined ? { speed: current.speed } : {}),
					text: m.persona_voice_preview_sample(),
					...(current.voiceProfileId ? { voiceProfileId: current.voiceProfileId } : {}),
				},
				method: "synthesizePreview",
				pluginId: SPEECH_PLUGIN_ID,
			})) as { readonly mediaId?: string; readonly mediaUrl?: string };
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
		<div className="flex flex-col gap-3 rounded-lg border border-border/80 bg-card/40 p-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="flex items-center gap-1.5 text-xs font-semibold text-ink">
					<Volume2 className="size-3.5 text-muted-foreground" />
					{m.persona_voice_heading()}
				</span>
				<Button
					type="button"
					size="sm"
					variant="outline"
					disabled={previewing}
					onClick={() => void handleAudition()}
				>
					<Play className="size-3.5" />
					{previewing ? m.persona_voice_previewing() : m.persona_voice_preview()}
				</Button>
			</div>

			<div className="grid gap-3 sm:grid-cols-2">
				<VoiceSelect
					label={m.persona_voice_profile()}
					options={[
						{ label: m.persona_voice_unassigned(), value: "" },
						...profiles.map((profile) => ({
							label: `${profile.name} (${profile.id})`,
							value: profile.id,
						})),
					]}
					value={current.voiceProfileId ?? ""}
					onChange={(value) =>
						props.onChange({ ...current, voiceProfileId: value.length > 0 ? value : null })
					}
				/>

				<VoiceSelect
					label={m.persona_voice_auto_mode()}
					options={[
						{ label: m.persona_voice_mode_inherit(), value: "inherit" },
						{ label: m.persona_voice_mode_off(), value: "off" },
						{ label: m.persona_voice_mode_mirror(), value: "mirror-audio" },
						{ label: m.persona_voice_mode_always(), value: "always" },
					]}
					value={current.autoReplyMode ?? "inherit"}
					onChange={(value) =>
						props.onChange({ ...current, autoReplyMode: value as PersonaAutoVoiceMode })
					}
				/>

				<VoiceSelect
					label={m.persona_voice_emotion()}
					options={[
						{ label: "auto", value: "" },
						...SPEECH_EMOTIONS.map((emotion) => ({ label: emotion, value: emotion })),
					]}
					value={current.defaultEmotion ?? ""}
					onChange={(value) => {
						const next = { ...current };
						if (value.length === 0) delete next.defaultEmotion;
						else next.defaultEmotion = value;
						props.onChange(next);
					}}
				/>

				<label className="flex flex-col gap-1 text-xs">
					<span className="block font-medium text-muted-foreground">{m.persona_voice_speed()}</span>
					<input
						type="number"
						min={0.25}
						max={3}
						step={0.05}
						placeholder="1.0"
						className={inputClass}
						value={current.speed ?? ""}
						onChange={(e) => {
							const parsed = Number.parseFloat(e.target.value);
							const next = { ...current };
							if (!Number.isFinite(parsed)) {
								delete next.speed;
							} else {
								next.speed = parsed;
							}
							props.onChange(next);
						}}
					/>
				</label>
			</div>

			{previewUrl !== null ? (
				<audio controls className="h-8 w-full max-w-sm" preload="metadata" src={previewUrl} />
			) : null}
			{previewError !== null ? (
				<p role="alert" className="text-xs text-destructive">
					{previewError}
				</p>
			) : null}
		</div>
	);
}

export function PersonaIdentityInputs(props: {
	readonly inputClass: string;
	readonly name: string;
	readonly onNameChange: (next: string) => void;
	readonly onSummaryChange: (next: string) => void;
	readonly summary: string;
}) {
	return (
		<div className="grid gap-3 sm:grid-cols-2">
			<label className="flex flex-col gap-1.5 text-xs">
				<span className="block text-xs font-medium text-muted-foreground">
					{m.prompts_persona_name()}
				</span>
				<input
					className={props.inputClass}
					required
					maxLength={120}
					value={props.name}
					onChange={(event) => props.onNameChange(event.target.value)}
				/>
			</label>
			<label className="flex flex-col gap-1.5 text-xs">
				<span className="block text-xs font-medium text-muted-foreground">
					{m.prompts_persona_summary()}
				</span>
				<input
					className={props.inputClass}
					required
					maxLength={1_000}
					value={props.summary}
					onChange={(event) => props.onSummaryChange(event.target.value)}
				/>
			</label>
		</div>
	);
}
