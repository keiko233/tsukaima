"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import {
	type ModelCatalogEntry,
	type ModelRoleRouting,
	type ModelRoutingSource,
	type ModelSelection,
} from "@tsukaima/contracts";
import { EditorialGroup, PreferenceRow } from "@tsukaima/ui";
import { Button } from "@tsukaima/ui/components/motion/button";
import { Plus, Trash2 } from "lucide-react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { Modal, ModalActions } from "../../_modules/ui/modal";
import { SelectionPicker } from "./model-controls";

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
		id: "device",
		roles: [{ capability: "decision.fast", label: () => m.settings_models_role_decision_fast() }],
		title: () => m.settings_models_group_device(),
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
				capability: "audio.tts",
				label: () => m.settings_models_role_audio_tts(),
			},
			{
				capability: "audio.live_interactive",
				label: () => m.settings_models_role_audio_live_interactive(),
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

function RoleModelRow({
	disabled,
	hint,
	label,
	models,
	noneLabel,
	onChange,
	children,
	value,
}: {
	readonly children?: React.ReactNode;
	readonly disabled: boolean;
	readonly hint?: React.ReactNode;
	readonly label: string;
	readonly models: readonly ModelCatalogEntry[];
	readonly noneLabel: string;
	readonly onChange: (value: ModelSelection | undefined) => void;
	readonly value: ModelSelection | undefined;
}) {
	return (
		<PreferenceRow align="start" label={label} {...(hint === undefined ? {} : { hint })}>
			<div className="flex min-w-0 flex-col gap-1.5">
				<SelectionPicker
					ariaLabel={label}
					disabled={disabled}
					models={models}
					noneLabel={noneLabel}
					unavailableLabel={m.settings_models_unavailable()}
					value={value}
					onChange={onChange}
				/>
				{children}
			</div>
		</PreferenceRow>
	);
}

/** Primary + fallback rows for one routing role, rendered flat so they join the parent group. */
export function RoleRows({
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
	const [confirmClear, setConfirmClear] = useState(false);
	const offered = showAll ? catalog : role.eligible;
	const resolved = role.resolved;
	const fallbacks = role.fallbacks;
	const noEligible = role.eligible.length === 0 && !showAll;
	const fastNotVision =
		role.capability === "decision.fast" &&
		resolved !== undefined &&
		(resolved.visionCapable === false ||
			(resolved.source === "active" && resolved.visionCapable !== true));
	const isTaken = (model: ModelCatalogEntry) =>
		(role.primary?.providerId === model.providerId && role.primary.modelId === model.id) ||
		fallbacks.some(
			(fallback) => fallback.providerId === model.providerId && fallback.modelId === model.id,
		);
	// A fallback that repeats the primary or another fallback is rejected by the host,
	// so the button only ever offers a model the role is not already using.
	const nextFallback = offered.find((model) => !isTaken(model));
	return (
		<>
			<RoleModelRow
				disabled={disabled}
				hint={
					<>
						{resolved === undefined ? (
							<span className="text-warning">{m.settings_models_unresolved()}</span>
						) : (
							<span className="font-mono">
								{resolved.providerId}/{resolved.modelId} · {sourceLabel(resolved.source)}
							</span>
						)}
						{role.unavailable ? (
							<span className="text-warning"> · {m.settings_models_unavailable()}</span>
						) : null}
						{fastNotVision ? (
							<span className="block text-warning">{m.settings_models_fast_not_vision()}</span>
						) : null}
						<span className="font-mono">
							{" · "}
							{m.settings_models_usage({
								calls: String(role.usage.calls),
								input: String(role.usage.inputTokens),
								output: String(role.usage.outputTokens),
							})}
						</span>
						{role.usage.costUsd === undefined ? null : (
							<span className="font-mono">
								{" · "}
								{m.settings_models_usage_cost({ cost: role.usage.costUsd.toFixed(2) })}
							</span>
						)}
						{noEligible ? (
							<span className="block text-warning">{m.settings_models_no_eligible()}</span>
						) : null}
					</>
				}
				label={label}
				models={offered}
				noneLabel={m.settings_models_clear()}
				value={role.primary}
				onChange={(value) => {
					if (value === undefined) {
						setConfirmClear(true);
						return;
					}
					onSave(value, fallbacks);
				}}
			>
				<div className="flex flex-wrap gap-1">
					<Button
						size="xs"
						variant="ghost"
						disabled={disabled || role.primary === undefined || nextFallback === undefined}
						leadingIcon={<Plus />}
						onClick={() => {
							if (role.primary === undefined || nextFallback === undefined) return;
							onSave(role.primary, [
								...fallbacks,
								{ modelId: nextFallback.id, providerId: nextFallback.providerId },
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
						onClick={() => setConfirmClear(true)}
					>
						{m.settings_models_clear()}
					</Button>
					<Button size="xs" variant="ghost" onClick={() => setShowAll((current) => !current)}>
						{showAll ? m.settings_models_matching_only() : m.settings_models_show_all()}
					</Button>
				</div>
			</RoleModelRow>
			{fallbacks.map((fallback, index) => (
				<RoleModelRow
					key={`${fallback.providerId}:${fallback.modelId}:${index}`}
					disabled={disabled}
					label={`${m.settings_models_fallbacks()} ${index + 1}`}
					models={offered}
					noneLabel={m.settings_models_remove_fallback()}
					value={fallback}
					onChange={(value) => {
						if (role.primary === undefined || value === undefined) return;
						onSave(
							role.primary,
							fallbacks.map((entry, position) => (position === index ? value : entry)),
						);
					}}
				>
					<div className="flex flex-wrap gap-1">
						<Button
							size="xs"
							variant="ghost"
							disabled={disabled || role.primary === undefined}
							leadingIcon={<Trash2 />}
							onClick={() => {
								if (role.primary === undefined) return;
								onSave(
									role.primary,
									fallbacks.filter((_, position) => position !== index),
								);
							}}
						>
							{m.settings_models_remove_fallback()}
						</Button>
					</div>
				</RoleModelRow>
			))}
			<Modal
				open={confirmClear}
				onOpenChange={setConfirmClear}
				title={m.settings_models_clear()}
				description={m.settings_models_clear_confirm({ role: label })}
			>
				<ModalActions>
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={disabled}
						onClick={() => setConfirmClear(false)}
					>
						{m.cancel()}
					</Button>
					<Button
						type="button"
						variant="danger"
						size="sm"
						disabled={disabled}
						onClick={() => {
							setConfirmClear(false);
							onClear();
						}}
					>
						{m.settings_models_clear()}
					</Button>
				</ModalActions>
			</Modal>
		</>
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
			<p role="alert" className="text-base text-destructive">
				{m.settings_models_error()}
			</p>
		);
	}
	if (catalog.length === 0) {
		return <p className="text-base text-muted-foreground">{m.settings_models_empty()}</p>;
	}
	return (
		<>
			{ROLE_GROUPS.map((group) => (
				<EditorialGroup key={group.id} framed title={group.title()}>
					{group.roles.map((entry) => {
						const role = roles.get(entry.capability);
						if (role === undefined) return null;
						return (
							<RoleRows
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
				</EditorialGroup>
			))}
		</>
	);
}
