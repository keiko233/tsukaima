"use client";

import type {
	ConversationPolicy,
	ConversationVoiceBinding,
	ModelCatalogEntry,
	PersonaAutoVoiceMode,
	PersonaSummary,
	ThinkingLevel,
	VoiceProfile,
} from "@tsukaima/contracts";
import {
	SegmentedControl,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Switch,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import {
	modelOptionLabel,
	modelSelectionKey,
	parseModelSelectionKey,
	THINKING_LEVELS,
	thinkingLevelLabel,
} from "../../../_modules/policy/conversation-policy-fields";
import {
	detectPacePreset,
	PACE_PRESETS,
	policyValuesEqual,
	type PacePresetId,
} from "../../../_modules/policy/field-catalog";
import { BehaviourRow, INHERIT_VALUE, PersonaVoiceRow } from "./persona-voice-row";

export { INHERIT_VALUE };

function speakLabel(value: ConversationPolicy["trigger"]["recentActivityEscalation"]): string {
	if (value === "off") return m.chats_behaviour_speak_off();
	if (value === "always") return m.chats_behaviour_speak_always();
	return m.chats_behaviour_speak_throttled();
}

function formatInterval(ms: number): string {
	const seconds = Math.max(1, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}${m.chats_policy_unit_seconds()}`;
	const minutes = Math.round(seconds / 60);
	return `${minutes}${m.chats_policy_unit_minutes()}`;
}

export function BehaviourCommonRows({
	draft,
	baseline,
	isGroup,
	surface = "chat",
	models,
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
	memorySaving,
	memorySaved,
	onlyModified,
	onChange,
	onPersonaChange,
	onVoiceProfileChange,
	onVoiceModeChange,
	onMemoryToggleImmediate,
}: {
	readonly draft: ConversationPolicy;
	readonly baseline: ConversationPolicy;
	readonly isGroup: boolean;
	readonly surface?: "chat" | "workspace";
	readonly models: readonly ModelCatalogEntry[];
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
	readonly memorySaving: boolean;
	readonly memorySaved: boolean;
	readonly onlyModified: boolean;
	readonly onChange: (next: ConversationPolicy) => void;
	readonly onPersonaChange: (next: string) => void;
	readonly onVoiceProfileChange: (next: string) => void;
	readonly onVoiceModeChange: (next: PersonaAutoVoiceMode) => void;
	readonly onMemoryToggleImmediate: (checked: boolean) => void;
}) {
	const speakValue = draft.trigger.recentActivityEscalation;
	const speakModified = speakValue !== baseline.trigger.recentActivityEscalation;
	const modelKey = draft.model ? modelSelectionKey(draft.model) : INHERIT_VALUE;
	const baseModelKey = baseline.model ? modelSelectionKey(baseline.model) : INHERIT_VALUE;
	const thinkingValue = draft.thinking ?? INHERIT_VALUE;
	const baseThinkingValue = baseline.thinking ?? INHERIT_VALUE;
	const modelModified = modelKey !== baseModelKey || thinkingValue !== baseThinkingValue;
	const pacePreset = detectPacePreset(draft);
	const paceModified =
		draft.pacing.burstSettleMs !== baseline.pacing.burstSettleMs ||
		draft.pacing.burstMaxWaitMs !== baseline.pacing.burstMaxWaitMs ||
		draft.pacing.replyDelayEnabled !== baseline.pacing.replyDelayEnabled ||
		draft.pacing.replyDelayMaxMs !== baseline.pacing.replyDelayMaxMs;
	const busyModified = draft.sidechat.enabled !== baseline.sidechat.enabled;
	const memoryModified = !policyValuesEqual(
		draft.memoryCompactionEnabled,
		baseline.memoryCompactionEnabled,
	);

	const speakHint = [
		m.chats_behaviour_speak_hint({
			value: speakLabel(baseline.trigger.recentActivityEscalation),
		}),
		...(speakValue === "throttled"
			? [
					m.chats_behaviour_speak_throttled_extra({
						interval: formatInterval(draft.trigger.recentActivityMinIntervalMs),
					}),
				]
			: []),
	].join(" ");

	const show = (modified: boolean) => !onlyModified || modified;
	const isWorkspace = surface === "workspace";

	return (
		<div className="w-full">
			{!isWorkspace && isGroup && show(speakModified) ? (
				<BehaviourRow
					label={m.chats_behaviour_when_to_speak()}
					hint={speakHint}
					modified={speakModified}
					onReset={() =>
						onChange({
							...draft,
							trigger: {
								...draft.trigger,
								recentActivityEscalation: baseline.trigger.recentActivityEscalation,
							},
						})
					}
				>
					<SegmentedControl
						aria-label={m.chats_behaviour_when_to_speak()}
						fullWidth
						size="sm"
						disabled={disabled}
						value={speakValue}
						onValueChange={(next) =>
							onChange({
								...draft,
								trigger: { ...draft.trigger, recentActivityEscalation: next },
							})
						}
						options={[
							{ value: "off", label: m.chats_behaviour_speak_off() },
							{ value: "throttled", label: m.chats_behaviour_speak_throttled() },
							{ value: "always", label: m.chats_behaviour_speak_always() },
						]}
					/>
				</BehaviourRow>
			) : null}

			{show(modelModified) ? (
				<BehaviourRow
					label={m.chats_fact_model()}
					modified={modelModified}
					onReset={() => {
						const next: ConversationPolicy = { ...draft };
						if (baseline.model) next.model = baseline.model;
						else delete next.model;
						if (baseline.thinking) next.thinking = baseline.thinking;
						else delete next.thinking;
						onChange(next);
					}}
				>
					<div className="flex w-full flex-col gap-2">
						<Select
							value={modelKey}
							disabled={disabled}
							onValueChange={(value) => {
								const next: ConversationPolicy = { ...draft };
								if (value === INHERIT_VALUE) delete next.model;
								else next.model = parseModelSelectionKey(value);
								onChange(next);
							}}
						>
							<SelectTrigger aria-label={m.model_choice_label()} size="sm" className="w-full">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={INHERIT_VALUE} label={m.chats_behaviour_following_default()}>
									{m.chats_behaviour_following_default()}
								</SelectItem>
								{models.map((model) => (
									<SelectItem
										key={`${model.providerId}:${model.id}`}
										value={modelSelectionKey({ modelId: model.id, providerId: model.providerId })}
										label={modelOptionLabel(model)}
									>
										{modelOptionLabel(model)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Select
							value={thinkingValue}
							disabled={disabled}
							onValueChange={(value) => {
								const next: ConversationPolicy = { ...draft };
								if (value === INHERIT_VALUE) delete next.thinking;
								else next.thinking = value as ThinkingLevel;
								onChange(next);
							}}
						>
							<SelectTrigger aria-label={m.model_effort_label()} size="sm" className="w-full">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value={INHERIT_VALUE} label={m.effort_default()}>
									{m.effort_default()}
								</SelectItem>
								{THINKING_LEVELS.map((level) => (
									<SelectItem key={level} value={level} label={thinkingLevelLabel(level)}>
										{thinkingLevelLabel(level)}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>
				</BehaviourRow>
			) : null}

			{!isWorkspace && show(paceModified) ? (
				<BehaviourRow
					label={m.chats_behaviour_reply_pace()}
					hint={pacePreset === null ? m.chats_behaviour_pace_custom() : undefined}
					modified={paceModified}
					onReset={() =>
						onChange({
							...draft,
							pacing: {
								...draft.pacing,
								burstSettleMs: baseline.pacing.burstSettleMs,
								burstMaxWaitMs: baseline.pacing.burstMaxWaitMs,
								replyDelayEnabled: baseline.pacing.replyDelayEnabled,
								replyDelayMaxMs: baseline.pacing.replyDelayMaxMs,
							},
						})
					}
				>
					<SegmentedControl
						aria-label={m.chats_behaviour_reply_pace()}
						fullWidth
						size="sm"
						disabled={disabled}
						value={pacePreset ?? ("" as PacePresetId)}
						onValueChange={(next) => {
							const preset = PACE_PRESETS[next as PacePresetId];
							if (!preset) return;
							onChange({
								...draft,
								pacing: { ...draft.pacing, ...preset },
							});
						}}
						options={[
							{ value: "fast", label: m.chats_behaviour_pace_fast() },
							{ value: "natural", label: m.chats_behaviour_pace_natural() },
							{ value: "measured", label: m.chats_behaviour_pace_measured() },
						]}
					/>
				</BehaviourRow>
			) : null}

			{show(busyModified) ? (
				<BehaviourRow
					label={m.chats_behaviour_busy_messages()}
					modified={busyModified}
					onReset={() =>
						onChange({
							...draft,
							sidechat: { ...draft.sidechat, enabled: baseline.sidechat.enabled },
						})
					}
				>
					<Select
						value={draft.sidechat.enabled ? "auto" : "queue"}
						disabled={disabled}
						onValueChange={(value) =>
							onChange({
								...draft,
								sidechat: { ...draft.sidechat, enabled: value === "auto" },
							})
						}
					>
						<SelectTrigger
							aria-label={m.chats_behaviour_busy_messages()}
							size="sm"
							className="w-full"
						>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="auto" label={m.chats_behaviour_busy_auto()}>
								{m.chats_behaviour_busy_auto()}
							</SelectItem>
							<SelectItem value="queue" label={m.chats_behaviour_busy_queue()}>
								{m.chats_behaviour_busy_queue()}
							</SelectItem>
						</SelectContent>
					</Select>
				</BehaviourRow>
			) : null}

			<PersonaVoiceRow
				personas={personas}
				personaDraft={personaDraft}
				personaBaseline={personaBaseline}
				voiceProfiles={voiceProfiles}
				voiceProfileDraft={voiceProfileDraft}
				voiceModeDraft={voiceModeDraft}
				voiceExisting={voiceExisting}
				voiceError={voiceError}
				onRetryVoice={onRetryVoice}
				disabled={disabled}
				onlyModified={onlyModified}
				onPersonaChange={onPersonaChange}
				onVoiceProfileChange={onVoiceProfileChange}
				onVoiceModeChange={onVoiceModeChange}
			/>

			{show(memoryModified) ? (
				<BehaviourRow
					label={m.chats_behaviour_memory_group()}
					hint={
						!draft.memoryEnabled
							? m.chats_behaviour_memory_off()
							: memorySaving
								? m.chats_behaviour_saving()
								: memorySaved
									? m.chats_behaviour_saved()
									: undefined
					}
					modified={memoryModified}
				>
					<div className="flex items-center justify-between gap-3">
						<span className="text-sm text-ink-soft">{m.chats_behaviour_memory_learn()}</span>
						<Switch
							aria-label={m.chats_behaviour_memory_learn()}
							checked={draft.memoryCompactionEnabled}
							disabled={disabled || !draft.memoryEnabled || memorySaving}
							onCheckedChange={onMemoryToggleImmediate}
						/>
					</div>
				</BehaviourRow>
			) : null}
		</div>
	);
}
