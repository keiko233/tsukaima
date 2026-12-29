"use client";

import {
	SPEECH_DRIVER_KINDS,
	SPEECH_EMOTIONS,
	SPEECH_LANGUAGES,
	type SpeechDriverKind,
	type SpeechLanguage,
	type VoiceProfile,
	type VoiceReferenceClip,
} from "@tsukaima/contracts";
import {
	Button,
	ConfirmDialog,
	EmptyState,
	Field,
	IconButton,
	Input,
	PluginSection,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Edit3, Mic, Play, Plus, Trash2, Volume2, X } from "lucide-react";
import { useState } from "react";
import {
	SPEECH_PROFILES_DELETE_RPC,
	SPEECH_PROFILES_UPSERT_RPC,
	SPEECH_SYNTHESIZE_PREVIEW_RPC,
} from "./manifest.ts";
import type { SpeechGenerationSnapshot } from "./rpc.ts";
import { SpeechClipTrimmer, type ClipSlotTarget } from "./ui-clip-trimmer.tsx";

interface PreviewResult {
	readonly backendId: string;
	readonly emotion?: string | undefined;
	readonly mediaId: string;
	readonly mediaUrl: string;
	readonly mimeType: string;
	readonly modelId: string;
	readonly sanitizedText: string;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function SpeechProfilesSection(props: {
	readonly onSnapshotChange: (snapshot: SpeechGenerationSnapshot) => void;
	readonly profiles: readonly VoiceProfile[];
}) {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();

	const [name, setName] = useState("");
	const [profileId, setProfileId] = useState("");
	const [description, setDescription] = useState("");
	const [preferredDriver, setPreferredDriver] = useState<SpeechDriverKind | "">("");
	const [defaultSpeed, setDefaultSpeed] = useState("1.0");
	const [primaryRef, setPrimaryRef] = useState<VoiceReferenceClip | undefined>();
	const [emotionRefs, setEmotionRefs] = useState<Record<string, VoiceReferenceClip>>({});
	const [refPromptText, setRefPromptText] = useState("");
	const [refLanguage, setRefLanguage] = useState<SpeechLanguage>("auto");
	const [fishRefId, setFishRefId] = useState("");
	const [openAiVoice, setOpenAiVoice] = useState("");
	const [saving, setSaving] = useState(false);

	const [previewProfileId, setPreviewProfileId] = useState("");
	const [previewEmotion, setPreviewEmotion] = useState("happy");
	const [previewText, setPreviewText] = useState("");
	const [previewing, setPreviewing] = useState(false);
	const [previewResult, setPreviewResult] = useState<PreviewResult | null>(null);
	const [deleteTarget, setDeleteTarget] = useState<VoiceProfile | null>(null);

	const handleLoadProfileForEdit = (profile: VoiceProfile) => {
		setName(profile.name);
		setProfileId(profile.id);
		setDescription(profile.description);
		setPreferredDriver(profile.preferredDriver ?? "");
		setDefaultSpeed(String(profile.defaultSpeed));
		setPrimaryRef(profile.primaryRef);
		setEmotionRefs({ ...profile.emotionRefs });
		setRefPromptText(profile.primaryRef?.promptText ?? "");
		setRefLanguage(profile.primaryRef?.language ?? "auto");
		setFishRefId(profile.providerBindings.fishAudio?.referenceId ?? "");
		setOpenAiVoice(profile.providerBindings.openai?.voice ?? "");
		setPreviewProfileId(profile.id);
	};

	const handleClipUploaded = (slot: ClipSlotTarget, clip: VoiceReferenceClip) => {
		if (slot === "primary") {
			setPrimaryRef(clip);
			setRefPromptText(clip.promptText);
			setRefLanguage(clip.language);
			return;
		}
		setEmotionRefs((prev) => ({ ...prev, [slot]: clip }));
	};

	const handleSaveProfile = async () => {
		if (name.trim().length === 0) return;
		setSaving(true);
		try {
			const effectivePrimary: VoiceReferenceClip | undefined =
				primaryRef === undefined
					? undefined
					: {
							...primaryRef,
							language: refLanguage,
							promptText: refPromptText.trim(),
						};
			const speedNum = Number.parseFloat(defaultSpeed);
			const res = await rpc.call<{
				readonly profile: VoiceProfile;
				readonly snapshot: SpeechGenerationSnapshot;
			}>(SPEECH_PROFILES_UPSERT_RPC, {
				defaultSpeed: Number.isFinite(speedNum) ? Math.min(3, Math.max(0.25, speedNum)) : 1,
				description: description.trim(),
				emotionRefs,
				...(profileId.trim().length > 0 ? { id: profileId.trim() } : {}),
				name: name.trim(),
				preferredDriver: preferredDriver === "" ? null : preferredDriver,
				...(effectivePrimary === undefined ? {} : { primaryRef: effectivePrimary }),
				providerBindings: {
					...(fishRefId.trim().length > 0 ? { fishAudio: { referenceId: fishRefId.trim() } } : {}),
					...(openAiVoice.trim().length > 0 ? { openai: { voice: openAiVoice.trim() } } : {}),
				},
			});
			props.onSnapshotChange(res.snapshot);
			setPreviewProfileId(res.profile.id);
			setName("");
			setProfileId("");
			setDescription("");
			setPrimaryRef(undefined);
			setEmotionRefs({});
		} catch (error) {
			toast.error("Save failed", errorMessage(error));
		} finally {
			setSaving(false);
		}
	};

	const handleDeleteProfile = async (id: string) => {
		const res = await rpc.call<{ readonly snapshot: SpeechGenerationSnapshot }>(
			SPEECH_PROFILES_DELETE_RPC,
			{ id },
		);
		props.onSnapshotChange(res.snapshot);
	};

	const handleRunPreview = async () => {
		const script = previewText.trim() || t.t("preview_text_placeholder");
		setPreviewing(true);
		try {
			const res = await rpc.call<PreviewResult>(SPEECH_SYNTHESIZE_PREVIEW_RPC, {
				emotion: previewEmotion,
				text: script,
				...(previewProfileId.length > 0 ? { voiceProfileId: previewProfileId } : {}),
			});
			setPreviewResult(res);
		} catch (error) {
			toast.error("Synthesis preview failed", errorMessage(error));
		} finally {
			setPreviewing(false);
		}
	};

	return (
		<div className="space-y-6">
			<PluginSection description={t.t("profiles_subheading")} title={t.t("profiles_heading")}>
				<div className="space-y-4 p-4">
				{props.profiles.length === 0 ? (
					<EmptyState
						description={t.t("profiles_empty")}
						icon={<Mic className="size-6" />}
						title={t.t("profiles_heading")}
					/>
				) : (
					<div className="space-y-2">
						{props.profiles.map((profile) => {
							const emoKeys = Object.keys(profile.emotionRefs);
							return (
								<div
									key={profile.id}
									className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3"
								>
									<div>
										<div className="text-base font-medium">
											{profile.name}{" "}
											<code className="font-mono text-xs text-muted-foreground">
												({profile.id})
											</code>
										</div>
										<div className="text-xs text-muted-foreground">
											{profile.preferredDriver ?? "auto"} · {profile.defaultSpeed}x
											{profile.primaryRef
												? ` · ref:${profile.primaryRef.mediaId.slice(0, 10)}`
												: ""}
											{emoKeys.length > 0 ? ` · emo:[${emoKeys.join(", ")}]` : ""}
											{profile.description ? ` · ${profile.description}` : ""}
										</div>
									</div>
									<div className="flex items-center gap-1.5 touch:gap-2">
										<Button size="sm" variant="ghost" onClick={() => handleLoadProfileForEdit(profile)}>
											<Edit3 className="size-3.5" />
											{t.t("profiles_edit")}
										</Button>
										<Button size="sm" variant="ghost" onClick={() => setPreviewProfileId(profile.id)}>
											<Volume2 className="size-3.5" />
											{profile.id}
										</Button>
										<Button size="sm" variant="ghost" onClick={() => setDeleteTarget(profile)}>
											<Trash2 className="size-3.5" />
											{t.t("profiles_delete")}
										</Button>
									</div>
								</div>
							);
						})}
					</div>
				)}

				<div className="mt-4 space-y-3 rounded-lg border border-border p-3">
					<div className="grid gap-3 sm:grid-cols-2">
						<Field label={t.t("profiles_name")}>
							<Input value={name} onValueChange={setName} />
						</Field>
						<Field label={t.t("profiles_id")}>
							<Input placeholder="auto-slug" value={profileId} onValueChange={setProfileId} />
						</Field>
						<Field label={t.t("profiles_driver")}>
							<Select value={preferredDriver} onValueChange={(value) => setPreferredDriver(value as SpeechDriverKind | "")}>
								<SelectTrigger aria-label={t.t("profiles_driver")}>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{([
									{ label: "auto", value: "" },
									...SPEECH_DRIVER_KINDS.map((kind) => ({ label: kind, value: kind })),
								]).map((option) => (
										<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
											{option.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</Field>
						<Field label={t.t("profiles_speed")}>
							<Input value={defaultSpeed} onValueChange={setDefaultSpeed} />
						</Field>
						<Field label={t.t("profiles_ref_prompt")}>
							<Input value={refPromptText} onValueChange={setRefPromptText} />
						</Field>
						<Field label={t.t("profiles_ref_lang")}>
							<Select value={refLanguage} onValueChange={(value) => setRefLanguage(value as SpeechLanguage)}>
								<SelectTrigger aria-label={t.t("profiles_ref_lang")}>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{(SPEECH_LANGUAGES.map((lang) => ({ label: lang, value: lang }))).map((option) => (
										<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
											{option.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</Field>
						<Field label={t.t("profiles_fish_ref_id")}>
							<Input value={fishRefId} onValueChange={setFishRefId} />
						</Field>
						<Field label={t.t("profiles_openai_voice")}>
							<Input placeholder="alloy" value={openAiVoice} onValueChange={setOpenAiVoice} />
						</Field>
					</div>

					<SpeechClipTrimmer
						defaultLanguage={refLanguage}
						defaultPromptText={refPromptText}
						onClipUploaded={handleClipUploaded}
					/>

					<div className="flex flex-wrap items-center gap-2">
						{primaryRef ? (
							<span className="inline-flex items-center gap-1 rounded-md border border-border bg-sunk ps-2 pe-0.5 py-0.5 font-mono text-xs">
								{t.t("profiles_ref_bound", { mediaId: primaryRef.mediaId.slice(0, 12) })}
								<IconButton
									size="sm"
									label={t.t("profiles_remove_clip")}
									icon={<X className="size-3" />}
									onClick={() => setPrimaryRef(undefined)}
								/>
							</span>
						) : null}
						{Object.entries(emotionRefs).map(([emo, clip]) => (
							<span
								key={emo}
								className="inline-flex items-center gap-1 rounded-md border border-border bg-sunk ps-2 pe-0.5 py-0.5 font-mono text-xs"
							>
								{emo}:{clip.mediaId.slice(0, 8)}
								<IconButton
									size="sm"
									label={t.t("profiles_remove_clip")}
									icon={<X className="size-3" />}
									onClick={() =>
										setEmotionRefs((prev) => {
											const next = { ...prev };
											delete next[emo];
											return next;
										})
									}
								/>
							</span>
						))}
						<div className="ml-auto">
							<Button variant="primary" disabled={saving || name.trim().length === 0} size="sm" onClick={() => void handleSaveProfile()}>
								<Plus className="size-3.5" />
								{t.t("profiles_save")}
							</Button>
						</div>
					</div>
				</div>
				</div>
			</PluginSection>

			<PluginSection title={t.t("preview_heading")}>
				<div className="p-4">
				<div className="grid gap-3 sm:grid-cols-3">
					<Field label={t.t("profiles_id")}>
						<Select value={previewProfileId} onValueChange={setPreviewProfileId}>
							<SelectTrigger aria-label={t.t("profiles_id")}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: "default", value: "" },
								...props.profiles.map((profile) => ({
									label: `${profile.name} (${profile.id})`,
									value: profile.id,
								})),
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</Field>
					<Field label={t.t("preview_emotion_label")}>
						<Select value={previewEmotion} onValueChange={setPreviewEmotion}>
							<SelectTrigger aria-label={t.t("preview_emotion_label")}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{(SPEECH_EMOTIONS.map((emotion) => ({ label: emotion, value: emotion }))).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</Field>
					<Field label={t.t("preview_text_label")}>
						<Input placeholder={t.t("preview_text_placeholder")} value={previewText} onValueChange={setPreviewText} />
					</Field>
				</div>
				<div className="mt-3 flex flex-wrap items-center gap-3">
					<Button variant="primary" disabled={previewing} size="sm" onClick={() => void handleRunPreview()}>
						<Play className="size-3.5" />
						{previewing ? t.t("preview_running") : t.t("preview_run")}
					</Button>
					{previewResult ? (
						<div className="flex flex-wrap items-center gap-2">
							<audio controls className="h-8" preload="metadata" src={previewResult.mediaUrl} />
							<span className="font-mono text-xs text-muted-foreground">
								{previewResult.backendId}/{previewResult.modelId} · &ldquo;
								{previewResult.sanitizedText}&rdquo;
							</span>
						</div>
					) : null}
				</div>
				</div>
			</PluginSection>
			<ConfirmDialog
				open={deleteTarget !== null}
				onOpenChange={(open) => {
					if (!open) setDeleteTarget(null);
				}}
				title={t.t("profiles_delete_title", { name: deleteTarget?.name ?? "" })}
				description={t.t("profiles_delete_description")}
				confirmLabel={t.t("profiles_delete_confirm")}
				confirmIcon={<Trash2 />}
				labels={{ cancel: t.t("profiles_delete_cancel") }}
				onConfirm={async () => {
					if (deleteTarget === null) return;
					await handleDeleteProfile(deleteTarget.id);
				}}
			/>
		</div>
	);
}
