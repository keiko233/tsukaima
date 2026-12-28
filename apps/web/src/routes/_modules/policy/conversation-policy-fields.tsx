"use client";

import {
	type ConversationCompactionPreset,
	type ConversationPolicy,
	conversationCompactionPresets,
	type ModelCatalogEntry,
	type ModelSelection,
	NATIVE_DECISION_MODELS,
	type ThinkingLevel,
} from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/button";
import { SelectItem } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { parseAllowedTools, parseStopSequences } from "./policy-draft";
import {
	Field,
	OptionalPolicyNumberField,
	PolicyListTextArea,
	PolicyNumberField,
	PolicySelectField,
	Toggle,
	fieldClass,
	textareaClass,
} from "./policy-field-controls";

export { Field, Toggle, fieldClass, textareaClass };

type DraftChange = (updater: (current: ConversationPolicy) => ConversationPolicy) => void;

/** Sentinel option that clears `sidechat.model` so settings decide the model. */
export const POLICY_DEFAULT_MODEL = "__policy_default__";

/** Human-friendly fallback name when a provider profile has no display name (P-SE-48). */
export function friendlyProviderName(
	providerId: string,
	providerNames?: ReadonlyMap<string, string>,
): string {
	const mapped = providerNames?.get(providerId);
	if (mapped !== undefined && mapped.trim().length > 0) return mapped.trim();
	const colonIndex = providerId.indexOf(":");
	const kind = colonIndex >= 0 ? providerId.slice(0, colonIndex) : providerId;
	const profile = colonIndex >= 0 ? providerId.slice(colonIndex + 1) : "";
	const kindLabel =
		kind === "openai-compatible"
			? "OpenAI"
			: kind === "openai"
				? "OpenAI"
				: kind === "anthropic"
					? "Anthropic"
					: kind === "gemini"
						? "Gemini"
						: kind;
	return profile.length > 0 && profile !== "default" ? `${kindLabel} (${profile})` : kindLabel;
}

/**
 * Label for a model in a select: "{model name} · {provider name}" (P-SE-48).
 * Never exposes raw `openai-compatible:...` identifiers.
 */
export function modelOptionLabel(
	model: ModelCatalogEntry,
	providerNames?: ReadonlyMap<string, string>,
): string {
	const modelName =
		model.name !== undefined && model.name.trim().length > 0 ? model.name.trim() : model.id;
	const providerName = friendlyProviderName(model.providerId, providerNames);
	return `${modelName} · ${providerName}`;
}

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];

export function thinkingLevelLabel(level: ThinkingLevel): string {
	switch (level) {
		case "off":
			return m.effort_off();
		case "minimal":
			return m.effort_minimal();
		case "low":
			return m.effort_low();
		case "medium":
			return m.effort_medium();
		case "high":
			return m.effort_high();
		case "xhigh":
			return m.effort_xhigh();
		case "max":
			return m.effort_max();
	}
}

/** Stable select value for a provider-scoped model. */
export function modelSelectionKey(model: ModelSelection): string {
	return JSON.stringify([model.providerId, model.modelId]);
}

export function parseModelSelectionKey(value: string): ModelSelection | undefined {
	try {
		const parsed: unknown = JSON.parse(value);
		if (
			Array.isArray(parsed) &&
			parsed.length === 2 &&
			typeof parsed[0] === "string" &&
			typeof parsed[1] === "string"
		) {
			return { modelId: parsed[1], providerId: parsed[0] };
		}
	} catch {}
	return undefined;
}

interface PolicyFieldsProps {
	draft: ConversationPolicy;
	onChange: DraftChange;
}

const compactionPresetLabels: Record<ConversationCompactionPreset, () => string> = {
	aggressive: () => m.policy_compaction_preset_aggressive(),
	balanced: () => m.policy_compaction_preset_balanced(),
	conservative: () => m.policy_compaction_preset_conservative(),
};

export function PolicyWorkspaceDelegationField({ draft, onChange }: PolicyFieldsProps) {
	return (
		<div className="flex flex-col gap-1">
			<Toggle
				checked={draft.workspaceDelegationEnabled}
				label={m.policy_workspace_delegation()}
				onChange={(value) =>
					onChange((current) => ({ ...current, workspaceDelegationEnabled: value }))
				}
			/>
			<p className="text-xs text-muted-foreground">{m.policy_workspace_delegation_hint()}</p>
		</div>
	);
}

export function PolicySandboxWorkspaceField({ draft, onChange }: PolicyFieldsProps) {
	return (
		<div className="flex flex-col gap-1">
			<Toggle
				checked={draft.sandboxWorkspaceEnabled}
				label={m.policy_sandbox_workspace()}
				onChange={(value) =>
					onChange((current) => ({ ...current, sandboxWorkspaceEnabled: value }))
				}
			/>
			<p className="text-xs text-muted-foreground">{m.policy_sandbox_workspace_hint()}</p>
		</div>
	);
}

export function PolicyPacingFields({ draft, onChange }: PolicyFieldsProps) {
	const updatePacing = (patch: Partial<ConversationPolicy["pacing"]>) => {
		onChange((current) => ({ ...current, pacing: { ...current.pacing, ...patch } }));
	};

	return (
		<>
			<div className="grid grid-cols-2 items-end gap-x-4">
				<Field label={m.policy_burst_settle()}>
					<PolicyNumberField
						min={1}
						value={draft.pacing.burstSettleMs}
						onChange={(burstSettleMs) => updatePacing({ burstSettleMs })}
					/>
				</Field>
				<Field label={m.policy_burst_max_wait()}>
					<PolicyNumberField
						min={1}
						value={draft.pacing.burstMaxWaitMs}
						onChange={(burstMaxWaitMs) => updatePacing({ burstMaxWaitMs })}
					/>
				</Field>
				<Field label={m.policy_burst_max_messages()}>
					<PolicyNumberField
						min={1}
						value={draft.pacing.burstMaxMessages}
						onChange={(burstMaxMessages) => updatePacing({ burstMaxMessages })}
					/>
				</Field>
				<Field label={m.policy_long_message()}>
					<PolicyNumberField
						min={1}
						value={draft.pacing.burstLongMessageThreshold}
						onChange={(burstLongMessageThreshold) => updatePacing({ burstLongMessageThreshold })}
					/>
				</Field>
				<Field label={m.policy_cooldown()}>
					<PolicyNumberField
						min={0}
						value={draft.pacing.replyCooldownMs}
						onChange={(replyCooldownMs) => updatePacing({ replyCooldownMs })}
					/>
				</Field>
				<Field label={m.policy_rate_limit()}>
					<PolicyNumberField
						min={0}
						value={draft.pacing.maxRepliesPerMinute}
						onChange={(maxRepliesPerMinute) => updatePacing({ maxRepliesPerMinute })}
					/>
				</Field>
				<Field label={m.policy_reply_delay_max()}>
					<PolicyNumberField
						min={0}
						value={draft.pacing.replyDelayMaxMs}
						onChange={(replyDelayMaxMs) => updatePacing({ replyDelayMaxMs })}
					/>
				</Field>
				<Field label={m.policy_send_interval()}>
					<PolicyNumberField
						min={0}
						value={draft.pacing.sendIntervalMs}
						onChange={(sendIntervalMs) => updatePacing({ sendIntervalMs })}
					/>
				</Field>
			</div>

			<div className="grid grid-cols-2 items-end gap-x-4">
				<Field label={m.policy_active_burst_window()}>
					<PolicyNumberField
						min={0}
						value={draft.pacing.activeBurstWindowMs}
						onChange={(activeBurstWindowMs) => updatePacing({ activeBurstWindowMs })}
					/>
				</Field>
				<Field label={m.policy_narration_interval()}>
					<PolicyNumberField
						min={0}
						value={draft.pacing.narrationMinIntervalMs}
						onChange={(narrationMinIntervalMs) => updatePacing({ narrationMinIntervalMs })}
					/>
				</Field>
			</div>

			<Field label={m.policy_max_immediate()}>
				<PolicyNumberField
					min={1}
					value={draft.pacing.maxImmediateOutputMessages}
					onChange={(maxImmediateOutputMessages) => updatePacing({ maxImmediateOutputMessages })}
				/>
			</Field>

			<div className="flex flex-col gap-2 border-t border-border pt-2.5">
				<Toggle
					checked={draft.pacing.directFlushEnabled}
					label={m.policy_direct_flush()}
					onChange={(value) => updatePacing({ directFlushEnabled: value })}
				/>
				<p className="text-xs text-muted-foreground">{m.policy_direct_flush_hint()}</p>
				<Toggle
					checked={draft.pacing.narrationEnabled}
					label={m.policy_narration()}
					onChange={(value) => updatePacing({ narrationEnabled: value })}
				/>
				<Toggle
					checked={draft.pacing.typingEnabled}
					label={m.policy_typing()}
					onChange={(value) => updatePacing({ typingEnabled: value })}
				/>
				<Toggle
					checked={draft.pacing.replyDelayEnabled}
					label={m.policy_reply_delay()}
					onChange={(value) => updatePacing({ replyDelayEnabled: value })}
				/>
				<Toggle
					checked={draft.pacing.stripMarkdown}
					label={m.policy_strip_markdown()}
					onChange={(value) => updatePacing({ stripMarkdown: value })}
				/>
				<PolicySelectField
					label={m.policy_emoji_policy()}
					hint={m.policy_emoji_policy_hint()}
					value={draft.pacing.emojiPolicy}
					onValueChange={(emojiPolicy) => updatePacing({ emojiPolicy })}
				>
					<SelectItem value="forbid">{m.policy_emoji_policy_forbid()}</SelectItem>
					<SelectItem value="allow">{m.policy_emoji_policy_allow()}</SelectItem>
				</PolicySelectField>
			</div>

			<div className="flex flex-col gap-2 border-t border-border pt-2.5">
				<Toggle
					checked={draft.pacing.quietHours?.enabled === true}
					label={m.policy_quiet_hours()}
					onChange={(value) =>
						updatePacing({
							quietHours: {
								enabled: value,
								endHour: draft.pacing.quietHours?.endHour ?? 7,
								startHour: draft.pacing.quietHours?.startHour ?? 22,
							},
						})
					}
				/>
				<div className="grid grid-cols-2 items-end gap-x-4">
					<Field label={m.policy_quiet_start()}>
						<PolicyNumberField
							min={0}
							max={23}
							value={draft.pacing.quietHours?.startHour ?? 22}
							onChange={(startHour) =>
								updatePacing({
									quietHours: {
										enabled: draft.pacing.quietHours?.enabled ?? false,
										endHour: draft.pacing.quietHours?.endHour ?? 7,
										startHour,
									},
								})
							}
						/>
					</Field>
					<Field label={m.policy_quiet_end()}>
						<PolicyNumberField
							min={0}
							max={23}
							value={draft.pacing.quietHours?.endHour ?? 7}
							onChange={(endHour) =>
								updatePacing({
									quietHours: {
										enabled: draft.pacing.quietHours?.enabled ?? false,
										endHour,
										startHour: draft.pacing.quietHours?.startHour ?? 22,
									},
								})
							}
						/>
					</Field>
				</div>
			</div>

			<Field label={m.policy_allowed_tools()} hint={m.policy_allowed_tools_hint()}>
				<PolicyListTextArea
					parse={parseAllowedTools}
					separator=", "
					value={draft.pacing.allowedTools}
					onChange={(allowedTools) => updatePacing({ allowedTools })}
				/>
			</Field>
		</>
	);
}

export function PolicySidechatFields({
	draft,
	models = [],
	onChange,
}: PolicyFieldsProps & { models?: readonly ModelCatalogEntry[] }) {
	const updateSidechat = (patch: Partial<ConversationPolicy["sidechat"]>) => {
		onChange((current) => ({ ...current, sidechat: { ...current.sidechat, ...patch } }));
	};
	const selected = draft.sidechat.model ?? POLICY_DEFAULT_MODEL;
	const missing =
		draft.sidechat.model !== undefined &&
		draft.sidechat.model.length > 0 &&
		!NATIVE_DECISION_MODELS.some((model) => model.id === draft.sidechat.model) &&
		!models.some((model) => model.id === draft.sidechat.model);

	return (
		<>
			<Toggle
				checked={draft.sidechat.enabled}
				label={m.policy_sidechat_enabled()}
				onChange={(value) => updateSidechat({ enabled: value })}
			/>
			<p className="text-xs text-muted-foreground">{m.policy_sidechat_hint()}</p>
			<PolicySelectField
				label={m.policy_sidechat_model()}
				hint={m.policy_sidechat_model_hint()}
				value={selected}
				onValueChange={(value) =>
					updateSidechat({ model: value === POLICY_DEFAULT_MODEL ? undefined : value })
				}
			>
				<SelectItem value={POLICY_DEFAULT_MODEL}>
					{m.policy_sidechat_model_default()}
				</SelectItem>
				{NATIVE_DECISION_MODELS.map((model) => (
					<SelectItem key={model.id} value={model.id}>
						{`${model.label} · ${model.apiKeyEnv}`}
					</SelectItem>
				))}
				{models.map((model) => (
					<SelectItem key={model.id} value={model.id}>
						{modelOptionLabel(model)}
					</SelectItem>
				))}
				{missing ? (
					<SelectItem value={draft.sidechat.model ?? ""}>
						{`${draft.sidechat.model} · ${m.policy_sidechat_model_unavailable()}`}
					</SelectItem>
				) : null}
			</PolicySelectField>
			<div className="grid grid-cols-3">
				<Field label={m.policy_sidechat_timeout()}>
					<PolicyNumberField
						min={100}
						value={draft.sidechat.timeoutMs}
						onChange={(timeoutMs) => updateSidechat({ timeoutMs })}
					/>
				</Field>
				<Field label={m.policy_sidechat_confidence()}>
					<PolicyNumberField
						min={0}
						max={1}
						step={0.05}
						value={draft.sidechat.minConfidence}
						onChange={(minConfidence) => updateSidechat({ minConfidence })}
					/>
				</Field>
				<Field label={m.policy_sidechat_interrupts()}>
					<PolicyNumberField
						min={0}
						value={draft.sidechat.maxInterruptsPerMinute}
						onChange={(maxInterruptsPerMinute) => updateSidechat({ maxInterruptsPerMinute })}
					/>
				</Field>
			</div>
		</>
	);
}

export function PolicyGenerationFields({ draft, onChange }: PolicyFieldsProps) {
	const updateGeneration = (patch: Partial<ConversationPolicy["generation"]>) => {
		onChange((current) => ({
			...current,
			generation: { ...current.generation, ...patch },
		}));
	};
	const updateOptionalNumber = (key: "temperature" | "topP", value: number | undefined) => {
		onChange((current) => {
			const next = { ...current.generation };
			if (value === undefined) delete next[key];
			else next[key] = value;
			return { ...current, generation: next };
		});
	};
	return (
		<>
			<p className="text-xs text-muted-foreground">{m.policy_generation_hint()}</p>
			<div className="grid grid-cols-2 items-end gap-x-4">
				<PolicySelectField
					label={m.policy_length_truncation()}
					value={draft.generation.lengthTruncation}
					onValueChange={(lengthTruncation) => updateGeneration({ lengthTruncation })}
				>
					<SelectItem value="continue">
						{m.policy_length_truncation_continue()}
					</SelectItem>
					<SelectItem value="surface">
						{m.policy_length_truncation_surface()}
					</SelectItem>
				</PolicySelectField>
				<Field label={m.policy_max_length_continuations()}>
					<PolicyNumberField
						min={0}
						max={3}
						value={draft.generation.maxLengthContinuations}
						onChange={(maxLengthContinuations) => updateGeneration({ maxLengthContinuations })}
					/>
				</Field>
			</div>
			<div className="grid grid-cols-2 items-end gap-x-4">
				<Field label={m.policy_temperature()}>
					<OptionalPolicyNumberField
						min={0}
						max={2}
						step={0.05}
						placeholder="0.7"
						value={draft.generation.temperature}
						onChange={(value) => updateOptionalNumber("temperature", value)}
					/>
				</Field>
				<Field label={m.policy_top_p()}>
					<OptionalPolicyNumberField
						min={0.01}
						max={1}
						step={0.01}
						placeholder="1"
						value={draft.generation.topP}
						onChange={(value) => updateOptionalNumber("topP", value)}
					/>
				</Field>
			</div>
			<Field label={m.policy_stop_sequences()} hint={m.policy_stop_sequences_hint()}>
				<PolicyListTextArea
					parse={parseStopSequences}
					separator="\n"
					value={draft.generation.stop}
					onChange={(stop) => updateGeneration({ stop })}
				/>
			</Field>
		</>
	);
}

export function PolicyCompactionFields({ draft, onChange }: PolicyFieldsProps) {
	const updateCompaction = (patch: Partial<ConversationPolicy["compaction"]>) => {
		onChange((current) => ({
			...current,
			compaction: { ...current.compaction, ...patch },
		}));
	};
	const presetActive = (id: ConversationCompactionPreset): boolean => {
		const preset = conversationCompactionPresets[id];
		return (
			draft.compaction.enabled &&
			draft.compaction.triggerTokens === preset.triggerTokens &&
			draft.compaction.reserveTokens === preset.reserveTokens &&
			draft.compaction.keepRecentTokens === preset.keepRecentTokens &&
			draft.compaction.backgroundTokens === preset.backgroundTokens
		);
	};

	return (
		<>
			<Toggle
				checked={draft.compaction.enabled}
				label={m.policy_compaction_enabled()}
				onChange={(value) => updateCompaction({ enabled: value })}
			/>
			<p className="text-xs text-muted-foreground">{m.policy_compaction_hint()}</p>
			<div className="grid grid-cols-2 items-end gap-x-4">
				<Field hint={m.policy_compaction_trigger_hint()} label={m.policy_compaction_trigger()}>
					<PolicyNumberField
						min={0}
						step={1000}
						value={draft.compaction.triggerTokens}
						onChange={(triggerTokens) => updateCompaction({ triggerTokens })}
					/>
				</Field>
				<Field
					hint={
						draft.compaction.triggerTokens > 0 ? m.policy_compaction_reserve_inactive() : undefined
					}
					label={m.policy_compaction_reserve()}
				>
					<PolicyNumberField
						min={0}
						step={1024}
						disabled={draft.compaction.triggerTokens > 0}
						value={draft.compaction.reserveTokens}
						onChange={(reserveTokens) => updateCompaction({ reserveTokens })}
					/>
				</Field>
				<Field label={m.policy_compaction_keep_recent()}>
					<PolicyNumberField
						min={0}
						step={1000}
						value={draft.compaction.keepRecentTokens}
						onChange={(keepRecentTokens) => updateCompaction({ keepRecentTokens })}
					/>
				</Field>
				<Field label={m.policy_compaction_background()}>
					<PolicyNumberField
						min={0}
						step={1024}
						value={draft.compaction.backgroundTokens}
						onChange={(backgroundTokens) => updateCompaction({ backgroundTokens })}
					/>
				</Field>
			</div>
			<div className="preference-row flex flex-col gap-1.5 border-b border-border py-3 last:border-b-0">
				<span className="text-sm text-ink">{m.policy_compaction_preset()}</span>
				<div className="flex flex-wrap gap-1.5">
					{(Object.keys(conversationCompactionPresets) as ConversationCompactionPreset[]).map(
						(id) => (
							<Button key={id} type="button" size="sm" variant={presetActive(id) ? "secondary" : "secondary"} onClick={() =>
									updateCompaction({ ...conversationCompactionPresets[id], enabled: true })
								}>
								{compactionPresetLabels[id]()}
							</Button>
						),
					)}
				</div>
				<p className="text-xs text-muted-foreground">{m.policy_compaction_preset_hint()}</p>
			</div>
		</>
	);
}

export function PolicyCrossSessionFields({ draft, onChange }: PolicyFieldsProps) {
	const updateCrossSession = (patch: Partial<ConversationPolicy["crossSession"]>) => {
		onChange((current) => ({
			...current,
			crossSession: { ...current.crossSession, ...patch },
		}));
	};
	return (
		<>
			<Toggle
				checked={draft.crossSession.enabled}
				label={m.policy_cross_session_enabled()}
				onChange={(value) => updateCrossSession({ enabled: value })}
			/>
			<p className="text-xs text-muted-foreground">{m.policy_cross_session_hint()}</p>
			<div className="grid grid-cols-3">
				<Field label={m.policy_cross_session_window()}>
					<PolicyNumberField
						min={1}
						value={draft.crossSession.windowMinutes}
						onChange={(windowMinutes) => updateCrossSession({ windowMinutes })}
					/>
				</Field>
				<Field label={m.policy_cross_session_entries()}>
					<PolicyNumberField
						min={0}
						value={draft.crossSession.maxEntries}
						onChange={(maxEntries) => updateCrossSession({ maxEntries })}
					/>
				</Field>
				<Field label={m.policy_cross_session_chars()}>
					<PolicyNumberField
						min={0}
						value={draft.crossSession.maxChars}
						onChange={(maxChars) => updateCrossSession({ maxChars })}
					/>
				</Field>
			</div>
			<PolicySelectField
				hint={m.policy_cross_session_private_hint()}
				label={m.policy_cross_session_private()}
				value={draft.crossSession.privateToGroup}
				onValueChange={(privateToGroup) => updateCrossSession({ privateToGroup })}
			>
				<SelectItem value="none">
					{m.policy_cross_session_privacy_none()}
				</SelectItem>
				<SelectItem value="indicator">
					{m.policy_cross_session_privacy_indicator()}
				</SelectItem>
				<SelectItem value="text">
					{m.policy_cross_session_privacy_text()}
				</SelectItem>
			</PolicySelectField>
		</>
	);
}

export function PolicyMemoryConsolidationFields({ draft, onChange }: PolicyFieldsProps) {
	const updateConsolidation = (patch: Partial<ConversationPolicy["memoryConsolidation"]>) => {
		onChange((current) => ({
			...current,
			memoryConsolidation: { ...current.memoryConsolidation, ...patch },
		}));
	};
	return (
		<>
			<p className="text-xs text-muted-foreground">{m.policy_memory_consolidation_hint()}</p>
			<div className="grid grid-cols-2 items-end gap-x-4">
				<Field label={m.policy_memory_consolidation_idle()}>
					<PolicyNumberField
						min={0}
						value={draft.memoryConsolidation.idleMs}
						onChange={(idleMs) => updateConsolidation({ idleMs })}
					/>
				</Field>
				<Field label={m.policy_memory_consolidation_min_messages()}>
					<PolicyNumberField
						min={1}
						value={draft.memoryConsolidation.minNewMessages}
						onChange={(minNewMessages) => updateConsolidation({ minNewMessages })}
					/>
				</Field>
				<Field label={m.policy_memory_consolidation_max_delay()}>
					<PolicyNumberField
						min={0}
						value={draft.memoryConsolidation.maxDelayMs}
						onChange={(maxDelayMs) => updateConsolidation({ maxDelayMs })}
					/>
				</Field>
				<Field label={m.policy_memory_consolidation_batch()}>
					<PolicyNumberField
						min={1}
						value={draft.memoryConsolidation.maxBatchMessages}
						onChange={(maxBatchMessages) => updateConsolidation({ maxBatchMessages })}
					/>
				</Field>
				<Field label={m.policy_memory_consolidation_failures()}>
					<PolicyNumberField
						min={1}
						value={draft.memoryConsolidation.maxFailures}
						onChange={(maxFailures) => updateConsolidation({ maxFailures })}
					/>
				</Field>
				<Field label={m.policy_memory_consolidation_summary()}>
					<PolicyNumberField
						min={100}
						value={draft.memoryConsolidation.summaryMaxChars}
						onChange={(summaryMaxChars) => updateConsolidation({ summaryMaxChars })}
					/>
				</Field>
				<Field label={m.policy_memory_consolidation_people()}>
					<PolicyNumberField
						min={0}
						value={draft.memoryConsolidation.maxPersonCards}
						onChange={(maxPersonCards) => updateConsolidation({ maxPersonCards })}
					/>
				</Field>
			</div>
			<Toggle
				checked={draft.memoryConsolidation.qaRecallEnabled}
				label={m.policy_memory_consolidation_qa()}
				onChange={(value) => updateConsolidation({ qaRecallEnabled: value })}
			/>
		</>
	);
}

export function PolicySocialFields({ draft, onChange }: PolicyFieldsProps) {
	const updateSocial = (patch: Partial<ConversationPolicy["social"]>) => {
		onChange((current) => ({ ...current, social: { ...current.social, ...patch } }));
	};
	return (
		<>
			<Toggle
				checked={draft.social.enabled}
				label={m.policy_social_enabled()}
				onChange={(value) => updateSocial({ enabled: value })}
			/>
			<Toggle
				checked={draft.social.homeChat}
				label={m.policy_social_home_chat()}
				onChange={(value) => updateSocial({ homeChat: value })}
			/>
			<p className="text-xs text-muted-foreground">{m.policy_social_hint()}</p>
			<div className="grid grid-cols-2 items-end gap-x-4">
				<Field label={m.policy_social_refusal_cooldown_hours()}>
					<PolicyNumberField
						min={0}
						max={720}
						value={draft.social.refusalCooldownHours}
						onChange={(refusalCooldownHours) => updateSocial({ refusalCooldownHours })}
					/>
				</Field>
				<Field label={m.policy_social_unanswered_silence_hours()}>
					<PolicyNumberField
						min={0}
						max={720}
						value={draft.social.unansweredSilenceHours}
						onChange={(unansweredSilenceHours) => updateSocial({ unansweredSilenceHours })}
					/>
				</Field>
				<Field label={m.policy_social_unanswered_threshold()}>
					<PolicyNumberField
						min={1}
						max={20}
						value={draft.social.unansweredThreshold}
						onChange={(unansweredThreshold) => updateSocial({ unansweredThreshold })}
					/>
				</Field>
				<Field label={m.policy_social_max_self_ratio()}>
					<PolicyNumberField
						min={0}
						max={1}
						step={0.05}
						value={draft.social.maxSelfMessageRatio}
						onChange={(maxSelfMessageRatio) => updateSocial({ maxSelfMessageRatio })}
					/>
				</Field>
				<Field label={m.policy_social_self_ratio_window()}>
					<PolicyNumberField
						min={4}
						max={100}
						value={draft.social.selfRatioWindowMessages}
						onChange={(selfRatioWindowMessages) => updateSocial({ selfRatioWindowMessages })}
					/>
				</Field>
			</div>
		</>
	);
}

export function PolicyHumanizationFields({ draft, onChange }: PolicyFieldsProps) {
	const updateHumanization = (patch: Partial<ConversationPolicy["humanization"]>) => {
		onChange((current) => ({
			...current,
			humanization: { ...current.humanization, ...patch },
		}));
	};
	return (
		<>
			<Toggle
				checked={draft.humanization.antiRepetitionEnabled}
				label={m.policy_humanization_anti_repetition()}
				onChange={(value) => updateHumanization({ antiRepetitionEnabled: value })}
			/>
			<div className="grid grid-cols-2 items-end gap-x-4">
				<Field label={m.policy_humanization_anti_repetition_window()}>
					<PolicyNumberField
						min={2}
						max={50}
						value={draft.humanization.antiRepetitionWindow}
						onChange={(antiRepetitionWindow) => updateHumanization({ antiRepetitionWindow })}
					/>
				</Field>
				<Field label={m.policy_humanization_anti_repetition_threshold()}>
					<PolicyNumberField
						min={2}
						max={20}
						value={draft.humanization.antiRepetitionThreshold}
						onChange={(antiRepetitionThreshold) =>
							updateHumanization({ antiRepetitionThreshold })
						}
					/>
				</Field>
			</div>
			<Toggle
				checked={draft.humanization.repetitionRewriteEnabled}
				label={m.policy_humanization_repetition_rewrite()}
				onChange={(value) => updateHumanization({ repetitionRewriteEnabled: value })}
			/>
			<Toggle
				checked={draft.humanization.rhythmVarietyEnabled}
				label={m.policy_humanization_rhythm_variety()}
				onChange={(value) => updateHumanization({ rhythmVarietyEnabled: value })}
			/>
			<Field label={m.policy_humanization_rhythm_window()}>
				<PolicyNumberField
					min={2}
					max={20}
					value={draft.humanization.rhythmWindow}
					onChange={(rhythmWindow) => updateHumanization({ rhythmWindow })}
				/>
			</Field>
			<Toggle
				checked={draft.humanization.metaLeakSanitizeEnabled}
				label={m.policy_humanization_meta_leak_sanitize()}
				onChange={(value) => updateHumanization({ metaLeakSanitizeEnabled: value })}
			/>
			<Toggle
				checked={draft.humanization.delayCurveEnabled}
				label={m.policy_humanization_delay_curve()}
				onChange={(value) => updateHumanization({ delayCurveEnabled: value })}
			/>
		</>
	);
}

export function PolicyGateFields({ draft, onChange }: PolicyFieldsProps) {
	const updateGate = (patch: Partial<ConversationPolicy["gate"]>) => {
		onChange((current) => ({ ...current, gate: { ...current.gate, ...patch } }));
	};
	return (
		<>
			<Toggle
				checked={draft.gate.enabled}
				label={m.policy_gate_enabled()}
				onChange={(value) => updateGate({ enabled: value })}
			/>
			<Field label={m.policy_gate_model()}>
				<input
					type="text"
					list="native-decision-models"
					className={fieldClass}
					value={draft.gate.model ?? ""}
					placeholder={m.policy_gate_model_default()}
					onChange={(event) => {
						const value = event.target.value.trim();
						onChange((current) => {
							const gate = { ...current.gate };
							if (value.length === 0) delete gate.model;
							else gate.model = value;
							return { ...current, gate };
						});
					}}
				/>
				<datalist id="native-decision-models">
					{NATIVE_DECISION_MODELS.map((model) => (
						<option key={model.id} value={model.id}>
							{model.label} · {model.apiKeyEnv}
						</option>
					))}
				</datalist>
			</Field>
			<div className="grid grid-cols-3">
				<Field label={m.policy_gate_timeout()}>
					<PolicyNumberField
						min={100}
						max={30_000}
						value={draft.gate.timeoutMs}
						onChange={(timeoutMs) => updateGate({ timeoutMs })}
					/>
				</Field>
				<Field label={m.policy_gate_breaker_threshold()}>
					<PolicyNumberField
						min={1}
						max={20}
						value={draft.gate.circuitBreakerThreshold}
						onChange={(circuitBreakerThreshold) => updateGate({ circuitBreakerThreshold })}
					/>
				</Field>
				<Field label={m.policy_gate_breaker_cooldown()}>
					<PolicyNumberField
						min={1_000}
						max={600_000}
						step={1_000}
						value={draft.gate.circuitBreakerCooldownMs}
						onChange={(circuitBreakerCooldownMs) => updateGate({ circuitBreakerCooldownMs })}
					/>
				</Field>
			</div>
			<Toggle
				checked={draft.gate.burstCompletion}
				label={m.policy_gate_burst_completion()}
				onChange={(value) => updateGate({ burstCompletion: value })}
			/>
			<Toggle
				checked={draft.gate.undirectedGroupReply}
				label={m.policy_gate_undirected_group()}
				onChange={(value) => updateGate({ undirectedGroupReply: value })}
			/>
			<Toggle
				checked={draft.gate.ambientGroupReply}
				label={m.policy_gate_ambient_group()}
				onChange={(value) => updateGate({ ambientGroupReply: value })}
			/>
			<Toggle
				checked={draft.gate.proactiveBubble}
				label={m.policy_gate_proactive_bubble()}
				onChange={(value) => updateGate({ proactiveBubble: value })}
			/>
		</>
	);
}
