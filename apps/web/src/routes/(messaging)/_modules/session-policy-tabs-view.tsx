"use client";

import type {
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@tsukaima/ui";
	ConversationPolicy,
	ModelCatalogEntry,
	PersonaSummary,
	PolicyRevision,
} from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/motion/button";
import { m } from "@/paraglide/messages";
import {
	Field,
	PolicyCompactionFields,
	PolicyCrossSessionFields,
	PolicyGateFields,
	PolicyGenerationFields,
	PolicyHumanizationFields,
	PolicyMemoryConsolidationFields,
	PolicyPacingFields,
	PolicySandboxWorkspaceField,
	PolicySidechatFields,
	PolicySocialFields,
	PolicyWorkspaceDelegationField,
	Toggle,
	fieldClass,
	textareaClass,
} from "../../_modules/policy/conversation-policy-fields";
import { hasInvalidPolicyDraft } from "../../_modules/policy/policy-draft";
import { InlineError } from "../../_modules/shell/primitives";
import { PolicyRevisionHistorySection, SessionVoiceOverrideCard } from "./session-voice-card";

export const listValue = (values: readonly string[]): string => values.join(", ");
export const splitValue = (value: string): string[] =>
	value
		.split(/[,\n]/u)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);

function PolicyTabShell({
	children,
	dirty,
	errorMessage,
	isError,
	isPending,
	onDiscard,
	onRetry,
	onSave,
	saveDisabled = false,
	saving,
}: {
	children: React.ReactNode;
	dirty: boolean;
	errorMessage?: string;
	isError?: boolean;
	isPending?: boolean;
	onDiscard?: () => void;
	onRetry?: () => void;
	onSave?: () => void;
	saveDisabled?: boolean;
	saving?: boolean;
}) {
	if (isPending) {
		return (
			<div className="px-3 py-6 text-center text-xs text-muted-foreground">
				{m.policy_loading()}
			</div>
		);
	}
	if (isError) {
		return (
			<div className="px-3 py-4">
				<InlineError
					message={errorMessage ?? m.error_generic()}
					onRetry={onRetry ?? (() => {})}
					retryLabel={m.retry()}
				/>
			</div>
		);
	}
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 pt-2.5 pb-3">{children}</div>
			{onSave ? (
				<div className="shrink-0 border-t border-border bg-background px-3 py-2">
					<div className="flex items-center justify-between gap-2">
						<span className="text-xs text-muted-foreground">
							{dirty ? m.policy_unsaved() : ""}
						</span>
						<div className="flex items-center gap-1.5">
							{dirty && onDiscard ? (
								<Button
									type="button"
									variant="ghost"
									size="sm"
									disabled={saving}
									onClick={onDiscard}
								>
									{m.policy_reset_draft()}
								</Button>
							) : null}
							<Button type="button" size="sm" disabled={saving || saveDisabled} onClick={onSave}>
								{m.policy_save()}
							</Button>
						</div>
					</div>
				</div>
			) : null}
		</div>
	);
}

export interface PolicyDraftTabProps {
	dirty: boolean;
	draft: ConversationPolicy | undefined;
	errorMessage?: string;
	isError?: boolean;
	isPending?: boolean;
	onChange: (updater: (current: ConversationPolicy) => ConversationPolicy) => void;
	onDiscard: () => void;
	onRetry: () => void;
	onSave: () => void;
	saving?: boolean;
	/** Models plugins advertise for sidechat; the policy editor offers them as overrides. */
	sidechatModels?: readonly ModelCatalogEntry[];
}

export function PolicyTriggerTabView({
	dirty,
	draft,
	errorMessage,
	isError = false,
	isPending = false,
	onChange,
	onDiscard,
	onRetry,
	onSave,
	saving = false,
}: PolicyDraftTabProps) {
	const updateTrigger = (patch: Partial<ConversationPolicy["trigger"]>) => {
		onChange((current) => ({ ...current, trigger: { ...current.trigger, ...patch } }));
	};
	const updateNotices = (patch: Partial<ConversationPolicy["notices"]>) => {
		onChange((current) => ({ ...current, notices: { ...current.notices, ...patch } }));
	};

	return (
		<PolicyTabShell
			dirty={dirty}
			errorMessage={errorMessage}
			isError={isError}
			isPending={isPending || draft === undefined}
			onDiscard={onDiscard}
			onRetry={onRetry}
			onSave={onSave}
			saveDisabled={draft !== undefined && hasInvalidPolicyDraft(draft)}
			saving={saving}
		>
			{draft === undefined ? null : (
				<>
					<div className="flex flex-col gap-0.5">
						<h3 className="text-xs font-semibold text-ink">{m.policy_section_trigger()}</h3>
					</div>

					<div className="grid grid-cols-2 gap-2.5">
						<Select value={draft.trigger.privateAccess} onValueChange={(value) =>
								updateTrigger({
									privateAccess: value as ConversationPolicy["trigger"]["privateAccess"],
								})}>
							<SelectTrigger aria-label={m.policy_private_access()}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: m.access_open(), value: "open" },
								{ label: m.access_allowlist(), value: "allowlist" },
								{ label: m.access_disabled(), value: "disabled" },
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Select value={draft.trigger.groupAccess} onValueChange={(value) =>
								updateTrigger({
									groupAccess: value as ConversationPolicy["trigger"]["groupAccess"],
								})}>
							<SelectTrigger aria-label={m.policy_group_access()}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: m.access_open(), value: "open" },
								{ label: m.access_allowlist(), value: "allowlist" },
								{ label: m.access_disabled(), value: "disabled" },
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>

					<Select value={draft.trigger.groupMentionMode} onValueChange={(value) =>
							updateTrigger({
								groupMentionMode: value as ConversationPolicy["trigger"]["groupMentionMode"],
							})}>
						<SelectTrigger aria-label={m.policy_group_mentions()}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{([
							{ label: m.mention_always(), value: "always" },
							{ label: m.mention_smart(), value: "smart" },
							{ label: m.mention_disabled(), value: "disabled" },
						]).map((option) => (
								<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>

					<div className="grid grid-cols-2 gap-2.5">
						<Select value={draft.trigger.stickerOnly} onValueChange={(value) =>
								updateTrigger({
									stickerOnly: value as ConversationPolicy["trigger"]["stickerOnly"],
								})}>
							<SelectTrigger aria-label={m.policy_sticker_only()}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: m.media_wake(), value: "wake" },
								{ label: m.media_text_only(), value: "text-only" },
								{ label: m.media_lurk(), value: "lurk" },
								{ label: m.media_ignore(), value: "ignore" },
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Select value={draft.trigger.imageOnly} onValueChange={(value) =>
								updateTrigger({
									imageOnly: value as ConversationPolicy["trigger"]["imageOnly"],
								})}>
							<SelectTrigger aria-label={m.policy_image_only()}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: m.media_wake(), value: "wake" },
								{ label: m.media_text_only(), value: "text-only" },
								{ label: m.media_lurk(), value: "lurk" },
								{ label: m.media_ignore(), value: "ignore" },
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>

					<Toggle
						checked={draft.trigger.replyToBotCounts}
						label={m.policy_reply_to_bot()}
						onChange={(value) => updateTrigger({ replyToBotCounts: value })}
					/>

					<div className="grid grid-cols-2 gap-2.5">
						<Select value={draft.trigger.recentActivityEscalation} onValueChange={(value) =>
								updateTrigger({
									recentActivityEscalation: value as ConversationPolicy["trigger"]["recentActivityEscalation"],
								})}>
							<SelectTrigger aria-label={m.policy_recent_activity()}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								{([
								{ label: m.recent_activity_off(), value: "off" },
								{ label: m.recent_activity_throttled(), value: "throttled" },
								{ label: m.recent_activity_always(), value: "always" },
							]).map((option) => (
									<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
										{option.label}
									</SelectItem>
								))}
							</SelectContent>
						</Select>
						<Field label={m.policy_recent_activity_interval()}>
							<input
								type="number"
								min={0}
								className={fieldClass}
								value={draft.trigger.recentActivityMinIntervalMs}
								onChange={(event) =>
									updateTrigger({ recentActivityMinIntervalMs: Number(event.target.value) })
								}
							/>
						</Field>
					</div>

					<div className="flex flex-col gap-2 border-t border-border pt-2.5">
						<Toggle
							checked={draft.notices.pokeObserve}
							label={m.policy_poke_observe()}
							onChange={(value) => updateNotices({ pokeObserve: value })}
						/>
						<Toggle
							checked={draft.notices.pokeWake}
							label={m.policy_poke_wake()}
							onChange={(value) => updateNotices({ pokeWake: value })}
						/>
						<Field label={m.policy_poke_cooldown()}>
							<input
								type="number"
								min={0}
								className={fieldClass}
								value={draft.notices.pokeWakeCooldownMs}
								onChange={(event) =>
									updateNotices({ pokeWakeCooldownMs: Number(event.target.value) })
								}
							/>
						</Field>
					</div>

					<div className="border-t border-border pt-2.5">
						<PolicyWorkspaceDelegationField draft={draft} onChange={onChange} />
						<PolicySandboxWorkspaceField draft={draft} onChange={onChange} />
					</div>

					<Field label={m.policy_allowlist()} hint={m.policy_allowlist_hint()}>
						<textarea
							className={textareaClass}
							value={listValue(draft.trigger.allowlist)}
							onChange={(event) => updateTrigger({ allowlist: splitValue(event.target.value) })}
						/>
					</Field>
					<Field label={m.policy_keywords()} hint={m.policy_keywords_hint()}>
						<textarea
							className={textareaClass}
							value={listValue(draft.trigger.keywords)}
							onChange={(event) => updateTrigger({ keywords: splitValue(event.target.value) })}
						/>
					</Field>
					<Field label={m.policy_self_aliases()} hint={m.policy_self_aliases_hint()}>
						<textarea
							className={textareaClass}
							value={listValue(draft.trigger.selfAliases)}
							onChange={(event) => updateTrigger({ selfAliases: splitValue(event.target.value) })}
						/>
					</Field>
					<Field label={m.policy_peer_bots()} hint={m.policy_allowlist_hint()}>
						<textarea
							className={textareaClass}
							value={listValue(draft.trigger.peerBotIds)}
							onChange={(event) => updateTrigger({ peerBotIds: splitValue(event.target.value) })}
						/>
					</Field>
				</>
			)}
		</PolicyTabShell>
	);
}

export function PolicyPacingTabView({
	dirty,
	draft,
	errorMessage,
	isError = false,
	isPending = false,
	onChange,
	onDiscard,
	onRetry,
	onSave,
	saving = false,
	sidechatModels,
}: PolicyDraftTabProps) {
	return (
		<PolicyTabShell
			dirty={dirty}
			errorMessage={errorMessage}
			isError={isError}
			isPending={isPending || draft === undefined}
			onDiscard={onDiscard}
			onRetry={onRetry}
			onSave={onSave}
			saveDisabled={draft !== undefined && hasInvalidPolicyDraft(draft)}
			saving={saving}
		>
			{draft === undefined ? null : (
				<>
					<h3 className="text-xs font-semibold text-ink">{m.policy_section_pacing()}</h3>
					<PolicyPacingFields draft={draft} onChange={onChange} />

					<div className="flex flex-col gap-2 border-t border-border pt-2.5">
						<h3 className="text-xs font-semibold text-ink">{m.policy_section_sidechat()}</h3>
						<PolicySidechatFields draft={draft} models={sidechatModels} onChange={onChange} />
					</div>

					<div className="flex flex-col gap-2 border-t border-border pt-2.5">
						<h3 className="text-xs font-semibold text-ink">
							{m.policy_section_compaction()}
						</h3>
						<PolicyCompactionFields draft={draft} onChange={onChange} />
					</div>

					<div className="flex flex-col gap-2 border-t border-border pt-2.5">
						<h3 className="text-xs font-semibold text-ink">
							{m.policy_section_generation()}
						</h3>
						<PolicyGenerationFields draft={draft} onChange={onChange} />
					</div>

					<div className="flex flex-col gap-2 border-t border-border pt-2.5">
						<h3 className="text-xs font-semibold text-ink">
							{m.policy_section_cross_session()}
						</h3>
						<PolicyCrossSessionFields draft={draft} onChange={onChange} />
					</div>

					<div className="flex flex-col gap-2 border-t border-border pt-2.5">
						<h3 className="text-xs font-semibold text-ink">
							{m.policy_section_memory_consolidation()}
						</h3>
						<PolicyMemoryConsolidationFields draft={draft} onChange={onChange} />
					</div>

					<div className="flex flex-col gap-2 border-t border-border pt-2.5">
						<h3 className="text-xs font-semibold text-ink">{m.policy_section_social()}</h3>
						<PolicySocialFields draft={draft} onChange={onChange} />
					</div>

					<div className="flex flex-col gap-2 border-t border-border pt-2.5">
						<h3 className="text-xs font-semibold text-ink">
							{m.policy_section_humanization()}
						</h3>
						<PolicyHumanizationFields draft={draft} onChange={onChange} />
					</div>

					<div className="flex flex-col gap-2 border-t border-border pt-2.5">
						<h3 className="text-xs font-semibold text-ink">{m.policy_section_gate()}</h3>
						<PolicyGateFields draft={draft} onChange={onChange} />
					</div>
				</>
			)}
		</PolicyTabShell>
	);
}

export interface PolicyPersonaTabViewProps {
	binding?: boolean;
	errorMessage?: string;
	history: readonly PolicyRevision[] | undefined;
	isError?: boolean;
	isPending?: boolean;
	onBindPersona: () => void;
	onChangePersonaAliases: (value: string) => void;
	onChangePersonaId: (value: string) => void;
	onRetry: () => void;
	onSavePersona: () => void;
	personaAliases: string;
	personaId: string;
	personas: readonly PersonaSummary[];
	savingPersona?: boolean;
	sessionId?: string;
}

export function PolicyPersonaTabView({
	binding = false,
	errorMessage,
	history,
	isError = false,
	isPending = false,
	onBindPersona,
	onChangePersonaAliases,
	onChangePersonaId,
	onRetry,
	onSavePersona,
	personaAliases,
	personaId,
	personas,
	savingPersona = false,
	sessionId,
}: PolicyPersonaTabViewProps) {
	const selectedPersona = personas.find((entry) => entry.id === personaId);

	return (
		<PolicyTabShell
			dirty={false}
			errorMessage={errorMessage}
			isError={isError}
			isPending={isPending}
			onRetry={onRetry}
		>
			<section className="flex flex-col gap-3">
				<h3 className="text-xs font-semibold text-ink">{m.policy_section_persona()}</h3>
				<Select value={personaId} onValueChange={(value) => onChangePersonaId(value)}>
					<SelectTrigger aria-label={m.policy_persona()}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{([
						{ label: m.policy_no_persona(), value: "" },
						...personas.map((persona) => ({ label: persona.name, value: persona.id })),
					]).map((option) => (
							<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
								{option.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<Field label={m.policy_persona_aliases()} hint={m.policy_self_aliases_hint()}>
					<textarea
						className={textareaClass}
						value={personaAliases}
						disabled={selectedPersona === undefined}
						onChange={(event) => onChangePersonaAliases(event.target.value)}
					/>
				</Field>
				<div className="flex flex-wrap gap-2">
					<Button
						type="button"
						variant="outline"
						size="sm"
						disabled={selectedPersona === undefined || savingPersona}
						onClick={onSavePersona}
					>
						{m.policy_save_persona()}
					</Button>
					<Button
						type="button"
						size="sm"
						disabled={personaId.length === 0 || binding}
						onClick={onBindPersona}
					>
						{m.policy_bind_persona()}
					</Button>
				</div>
			</section>

			{sessionId ? (
				<SessionVoiceOverrideCard selectedPersona={selectedPersona} sessionId={sessionId} />
			) : null}
			<PolicyRevisionHistorySection history={history} />
		</PolicyTabShell>
	);
}
