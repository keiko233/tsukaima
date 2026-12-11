"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { AiProviderProfilePublic } from "@tsukaima/contracts";
import { EditorialGroup, PreferenceRow } from "@tsukaima/ui";
import { Button } from "@tsukaima/ui/components/motion/button";
import { Plus } from "lucide-react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { providerKindLabel } from "./provider-draft";
import { ProviderEditor } from "./provider-editor";

type ProviderHealth = Pick<AiProviderProfilePublic, "configured" | "enabled" | "hasApiKey">;

/** Healthy providers return null: only a problem is worth a word on the row. */
export function providerProblem(
	profile: ProviderHealth,
): { readonly label: string; readonly tone: "amber" | "terra" | "muted" } | null {
	if (!profile.enabled) return { label: m.settings_ai_providers_status_disabled(), tone: "muted" };
	if (profile.configured) return null;
	if (!profile.hasApiKey) {
		return { label: m.settings_ai_providers_status_missing_key(), tone: "terra" };
	}
	return { label: m.settings_ai_providers_status_no_enabled_models(), tone: "amber" };
}

const TONE_CLASS = {
	amber: "text-amber",
	muted: "text-muted-foreground",
	terra: "text-terra",
} as const;

export function ProviderRow({
	disabled,
	onManage,
	profile,
}: {
	readonly disabled: boolean;
	readonly onManage: () => void;
	readonly profile: AiProviderProfilePublic;
}) {
	const problem = providerProblem(profile);
	const name =
		profile.name !== undefined && profile.name.trim().length > 0
			? profile.name
			: providerKindLabel(profile.kind);
	return (
		<PreferenceRow
			label={name}
			hint={
				<span className="font-mono">
					{m.settings_ai_providers_enabled_models_count({
						count: String(profile.enabledModelCount),
					})}
				</span>
			}
		>
			<div className="flex items-center justify-end gap-3">
				{problem === null ? null : (
					<span className={`text-xs ${TONE_CLASS[problem.tone]}`}>{problem.label}</span>
				)}
				<Button size="sm" variant="outline" disabled={disabled} onClick={onManage}>
					{m.settings_ai_providers_manage()}
				</Button>
			</div>
		</PreferenceRow>
	);
}

type Editing = { readonly kind: "new" } | { readonly kind: "edit"; readonly id: string };

export function AiProviderCards() {
	const toast = useToast();
	const queryClient = useQueryClient();
	const [editing, setEditing] = useState<Editing | null>(null);

	const providersQuery = useQuery(orpc.admin.aiProviders.list.queryOptions());

	const invalidateAll = async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.aiProviders.list.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.settings.get.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.modelRouting.get.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.key() }),
		]);
	};

	const upsert = useMutation(
		orpc.admin.aiProviders.upsert.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_settings_saved());
				setEditing((current) => (current?.kind === "new" ? null : current));
				await invalidateAll();
			},
		}),
	);

	const remove = useMutation(
		orpc.admin.aiProviders.delete.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_settings_saved());
				setEditing(null);
				await invalidateAll();
			},
		}),
	);

	const discover = useMutation(orpc.admin.aiProviders.discoverModels.mutationOptions());

	const profiles = providersQuery.data ?? [];
	const busy = upsert.isPending || remove.isPending;
	const editedProfile =
		editing?.kind === "edit"
			? profiles.find((profile) => profile.providerId === editing.id)
			: undefined;

	if (editing !== null && (editing.kind === "new" || editedProfile !== undefined)) {
		return (
			<ProviderEditor
				key={editing.kind === "new" ? "new" : editing.id}
				busy={busy}
				isNew={editing.kind === "new"}
				onCancel={() => setEditing(null)}
				onDiscover={(input) => discover.mutateAsync(input)}
				onSave={async (input) => {
					await upsert.mutateAsync(input);
				}}
				{...(editedProfile === undefined
					? {}
					: {
							onDelete: () => remove.mutate({ id: editedProfile.providerId }),
							profile: editedProfile,
						})}
			/>
		);
	}

	return (
		<div className="space-y-2">
			{providersQuery.isError ? (
				<p role="alert" className="text-sm text-destructive">
					{m.settings_ai_providers_error()}
				</p>
			) : null}
			<EditorialGroup framed title={m.settings_models_group_providers()}>
				{!providersQuery.isError && profiles.length === 0 ? (
					<p className="border-b border-border px-4 py-3 text-muted-foreground">
						{m.settings_ai_providers_empty()}
					</p>
				) : null}
				{profiles.map((profile) => (
					<ProviderRow
						key={profile.providerId}
						disabled={busy}
						profile={profile}
						onManage={() => setEditing({ id: profile.providerId, kind: "edit" })}
					/>
				))}
				<PreferenceRow
					label={
						<Button
							size="sm"
							variant="ghost"
							className="-ms-2"
							leadingIcon={<Plus />}
							onClick={() => setEditing({ kind: "new" })}
						>
							{m.settings_ai_providers_add()}
						</Button>
					}
				>
					{null}
				</PreferenceRow>
			</EditorialGroup>
		</div>
	);
}
