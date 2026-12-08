"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
	type ModelCatalogEntry,
	type ModelRoleRouting,
	type ModelRoutingSource,
	type ModelSelection,
	type ThinkingLevel,
} from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/motion/button";
import {
	EditorialGroup,
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
	PreferenceRow,
} from "@tsukaima/ui";
import { Plus, Trash2 } from "lucide-react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import {
	modelOptionLabel,
	modelSelectionKey,
	parseModelSelectionKey,
	THINKING_LEVELS,
	thinkingLevelLabel,
} from "../../_modules/policy/conversation-policy-fields";

const NONE = "__none__";

/** Roles rendered as `modelPolicies` capabilities, grouped the way an operator thinks about them. */
export const ROLE_GROUPS: readonly {
	readonly id: string;
	readonly title: () => string;
	readonly roles: readonly { readonly capability: string; readonly label: () => string }[];
}[] = [
	{
		id: "decision",
		roles: [
			{ capability: "decision.choice", label: () => m.settings_models_role_decision() },
			{ capability: "chat.sidechat", label: () => m.settings_models_role_sidechat() },
			{ capability: "memory.extract", label: () => m.settings_models_role_memory() },
		],
		title: () => m.settings_models_group_decision(),
	},
	{
		id: "vector",
		roles: [
			{ capability: "embedding", label: () => m.settings_models_role_embedding() },
			{ capability: "image.generate", label: () => m.settings_models_role_image_generate() },
			{ capability: "image.edit", label: () => m.settings_models_role_image_edit() },
			{ capability: "video.generate", label: () => m.settings_models_role_video_generate() },
			{
				capability: "video.image2video",
				label: () => m.settings_models_role_video_image2video(),
			},
			{
				capability: "audio.transcribe",
				label: () => m.settings_models_role_audio_transcribe(),
			},
			{
				capability: "media.understand",
				label: () => m.settings_models_role_media_understand(),
			},
		],
		title: () => m.settings_models_group_vector(),
	},
];

function sourceLabel(source: ModelRoutingSource): string {
	switch (source) {
		case "policy":
			return m.settings_models_source_policy();
		case "policy-fallback":
			return m.settings_models_source_policy_fallback();
		case "runtime-setting":
			return m.settings_models_source_runtime_setting();
		case "catalog":
			return m.settings_models_source_catalog();
		case "active":
			return m.settings_models_source_active();
		case "native":
			return m.settings_models_source_native();
		default:
			return m.settings_models_unresolved();
	}
}

function ModelSelect({
	disabled,
	label,
	models,
	onChange,
	value,
}: {
	readonly disabled: boolean;
	readonly label: string;
	readonly models: readonly ModelCatalogEntry[];
	readonly onChange: (value: ModelSelection | undefined) => void;
	readonly value: ModelSelection | undefined;
}) {
	const selected = value === undefined ? NONE : modelSelectionKey(value);
	const missing =
		value !== undefined &&
		!models.some((model) => model.id === value.modelId && model.providerId === value.providerId);
	return (
		<PreferenceRow label={label}>
			<EditorialSelect
				disabled={disabled}
				value={selected}
				onValueChange={(next) => onChange(next === NONE ? undefined : parseModelSelectionKey(next))}
			>
				<EditorialSelectTrigger aria-label={label} className="w-full">
					<EditorialSelectValue />
				</EditorialSelectTrigger>
				<EditorialSelectContent>
					<EditorialSelectItem value={NONE}>{m.settings_models_clear()}</EditorialSelectItem>
					{models.map((model) => (
						<EditorialSelectItem
							key={`${model.providerId}:${model.id}`}
							value={modelSelectionKey({ modelId: model.id, providerId: model.providerId })}
						>
							{modelOptionLabel(model)}
						</EditorialSelectItem>
					))}
					{missing && value !== undefined ? (
						<EditorialSelectItem value={modelSelectionKey(value)}>
							{`${value.modelId} · ${m.settings_models_unavailable()}`}
						</EditorialSelectItem>
					) : null}
				</EditorialSelectContent>
			</EditorialSelect>
		</PreferenceRow>
	);
}

export function RoleCard({
	catalog,
	disabled,
	label,
	role,
	onClear,
	onSave,
}: {
	readonly catalog: readonly ModelCatalogEntry[];
	readonly disabled: boolean;
	readonly label: string;
	readonly role: ModelRoleRouting;
	readonly onClear: () => void;
	readonly onSave: (primary: ModelSelection, fallbacks: readonly ModelSelection[]) => void;
}) {
	const [showAll, setShowAll] = useState(false);
	const offered = showAll ? catalog : role.eligible;
	const resolved = role.resolved;
	const fallbacks = role.fallbacks;
	return (
		<EditorialGroup title={label}>
			<div className="space-y-2">
				<div className="flex flex-wrap items-center gap-2 text-xs">
					<span className="text-muted-foreground">{m.settings_models_resolved()}:</span>
					{resolved === undefined ? (
						<span className="text-muted-foreground">{m.settings_models_unresolved()}</span>
					) : (
						<>
							<span className="font-mono">
								{resolved.providerId}/{resolved.modelId}
							</span>
							<span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
								{sourceLabel(resolved.source)}
							</span>
							{role.unavailable ? (
								<span className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-destructive">
									{m.settings_models_unavailable()}
								</span>
							) : null}
						</>
					)}
					<span className="ms-auto text-[11px] text-muted-foreground">
						{m.settings_models_usage({
							calls: String(role.usage.calls),
							input: String(role.usage.inputTokens),
							output: String(role.usage.outputTokens),
						})}
					</span>
				</div>
				{role.eligible.length === 0 && !showAll ? (
					<p className="text-xs text-muted-foreground">{m.settings_models_no_eligible()}</p>
				) : null}
				<ModelSelect
					disabled={disabled}
					label={m.settings_models_primary()}
					models={offered}
					value={role.primary}
					onChange={(value) => {
						if (value === undefined) {
							onClear();
							return;
						}
						onSave(value, fallbacks);
					}}
				/>
				{fallbacks.map((fallback, index) => (
					<ModelSelect
						key={`${fallback.providerId}:${fallback.modelId}:${index}`}
						disabled={disabled}
						label={`${m.settings_models_fallbacks()} ${index + 1}`}
						models={offered}
						value={fallback}
						onChange={(value) => {
							if (role.primary === undefined) return;
							if (value === undefined) {
								onSave(role.primary, fallbacks.filter((_, position) => position !== index));
								return;
							}
							onSave(
								role.primary,
								fallbacks.map((entry, position) => (position === index ? value : entry)),
							);
						}}
					/>
				))}
				<div className="flex flex-wrap justify-end gap-1">
					<Button
						size="xs"
						variant="ghost"
						disabled={disabled || role.primary === undefined}
						leadingIcon={<Plus />}
						onClick={() => {
							if (role.primary === undefined) return;
							const next = offered[0];
							if (next === undefined) return;
							onSave(role.primary, [
								...fallbacks,
								{ modelId: next.id, providerId: next.providerId },
							]);
						}}
					>
						{m.settings_models_add_fallback()}
					</Button>
					<Button
						size="xs"
						variant="ghost"
						disabled={disabled || role.primary === undefined}
						leadingIcon={<Trash2 />}
						onClick={onClear}
					>
						{m.settings_models_clear()}
					</Button>
					<Button size="xs" variant="ghost" onClick={() => setShowAll((current) => !current)}>
						{showAll ? m.settings_models_matching_only() : m.settings_models_show_all()}
					</Button>
				</div>
			</div>
		</EditorialGroup>
	);
}

export function ModelRoleCards() {
	const toast = useToast();
	const queryClient = useQueryClient();
	const routingQuery = useQuery(orpc.admin.modelRouting.get.queryOptions());
	const invalidate = async () => {
		toast.success(m.toast_settings_saved());
		await queryClient.invalidateQueries({ queryKey: orpc.admin.key() });
	};
	const onError = (error: unknown) =>
		toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) });
	const setPolicy = useMutation(
		orpc.admin.modelPolicies.set.mutationOptions({ onError, onSuccess: invalidate }),
	);
	const deletePolicy = useMutation(
		orpc.admin.modelPolicies.delete.mutationOptions({ onError, onSuccess: invalidate }),
	);
	const disabled = setPolicy.isPending || deletePolicy.isPending;
	const roles = useMemo(
		() => new Map((routingQuery.data?.roles ?? []).map((role) => [role.capability, role])),
		[routingQuery.data],
	);
	const catalog = routingQuery.data?.catalog ?? [];
	if (routingQuery.isError) {
		return (
			<p role="alert" className="text-sm text-destructive">
				{m.settings_models_error()}
			</p>
		);
	}
	if (catalog.length === 0) {
		return <p className="text-sm text-muted-foreground">{m.settings_models_empty()}</p>;
	}
	return (
		<div className="space-y-7">
			{ROLE_GROUPS.map((group) => (
				<section key={group.id} className="space-y-3">
					<h3 className="text-[11px] font-medium tracking-[0.14em] text-muted-foreground uppercase">
						{group.title()}
					</h3>
					{group.roles.map((entry) => {
						const role = roles.get(entry.capability);
						if (role === undefined) return null;
						return (
							<RoleCard
								key={entry.capability}
								catalog={catalog}
								disabled={disabled}
								label={entry.label()}
								role={role}
								onClear={() => deletePolicy.mutate({ capability: entry.capability })}
								onSave={(primary, fallbacks) =>
									setPolicy.mutate({
										capability: entry.capability,
										fallbacks: fallbacks.map((fallback) => ({
											modelId: fallback.modelId,
											providerId: fallback.providerId,
										})),
										primaryModel: primary.modelId,
										primaryProvider: primary.providerId,
									})
								}
							/>
						);
					})}
				</section>
			))}
		</div>
	);
}

/**
 * Chat, workspace, and hygiene defaults live in runtime settings rather than `modelPolicies`,
 * so they are rendered here as the same kind of card with the same resolved-model badge.
 */
export function ConversationModelCards() {
	const toast = useToast();
	const queryClient = useQueryClient();
	const settingsQuery = useQuery(orpc.admin.settings.get.queryOptions());
	const updateSettings = useMutation(
		orpc.admin.settings.update.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_settings_saved());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.key() });
			},
		}),
	);
	const settings = settingsQuery.data;
	const models = settings?.availableModels ?? [];
	const active = models[0];
	return (
		<EditorialGroup title={m.settings_models_group_conversation()}>
			<ModelSelect
				disabled={updateSettings.isPending}
				label={m.settings_models_role_chat()}
				models={models}
				value={settings?.chatModel}
				onChange={(value) => updateSettings.mutate({ chatModel: value ?? null })}
			/>
			<PreferenceRow label={m.settings_models_thinking()}>
				<EditorialSelect
					disabled={updateSettings.isPending}
					value={settings?.chatThinking ?? NONE}
					onValueChange={(next) =>
						updateSettings.mutate({ chatThinking: next === NONE ? null : (next as ThinkingLevel) })
					}
				>
					<EditorialSelectTrigger aria-label={m.settings_models_thinking()} className="w-full">
						<EditorialSelectValue />
					</EditorialSelectTrigger>
					<EditorialSelectContent>
						<EditorialSelectItem value={NONE}>{m.effort_default()}</EditorialSelectItem>
						{THINKING_LEVELS.map((level) => (
							<EditorialSelectItem key={level} value={level}>
								{thinkingLevelLabel(level)}
							</EditorialSelectItem>
						))}
					</EditorialSelectContent>
				</EditorialSelect>
			</PreferenceRow>
			<ModelSelect
				disabled={updateSettings.isPending}
				label={m.settings_models_role_workspace()}
				models={models}
				value={settings?.workspaceModel}
				onChange={(value) => updateSettings.mutate({ workspaceModel: value ?? null })}
			/>
			<PreferenceRow label={m.settings_models_thinking()}>
				<EditorialSelect
					disabled={updateSettings.isPending}
					value={settings?.workspaceThinking ?? NONE}
					onValueChange={(next) =>
						updateSettings.mutate({
							workspaceThinking: next === NONE ? null : (next as ThinkingLevel),
						})
					}
				>
					<EditorialSelectTrigger aria-label={m.settings_models_thinking()} className="w-full">
						<EditorialSelectValue />
					</EditorialSelectTrigger>
					<EditorialSelectContent>
						<EditorialSelectItem value={NONE}>{m.effort_default()}</EditorialSelectItem>
						{THINKING_LEVELS.map((level) => (
							<EditorialSelectItem key={level} value={level}>
								{thinkingLevelLabel(level)}
							</EditorialSelectItem>
						))}
					</EditorialSelectContent>
				</EditorialSelect>
			</PreferenceRow>
			<ModelSelect
				disabled={updateSettings.isPending}
				label={m.settings_models_role_hygiene()}
				models={models}
				value={settings?.hygieneModel}
				onChange={(value) => updateSettings.mutate({ hygieneModel: value ?? null })}
			/>
			{active === undefined ? null : (
				<p className="py-2 text-xs text-muted-foreground">{m.settings_models_cross_link()}</p>
			)}
		</EditorialGroup>
	);
}
