import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { RotateCcw, Search, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
	defaultConversationPolicy,
	type ConversationPolicy,
	type QuietHoursPolicy,
} from "@tsukaima/contracts";
import {
	Button,
	Chip,
	ConfirmDialog,
	EmptyState,
	ErrorState,
	Input,
	PageHeader,
	SaveBar,
	Skeleton,
	useUnsavedChanges,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../_modules/hooks/use-media-query";
import {
	diffPolicies,
	fieldsForGroup,
	getPolicyPath,
	POLICY_FIELD_CATALOG,
	POLICY_GROUPS,
	policyValuesEqual,
	setPolicyPath,
	type PolicyCatalogField,
	type PolicyGroupId,
} from "../_modules/policy/field-catalog";
import { hasInvalidPolicyDraft } from "../_modules/policy/policy-draft";
import { toPolicyPatch } from "../_modules/policy/policy-patch";
import { Inspector, useInspectorToggle } from "../_modules/shell/inspector-frame";
import {
	countChangedAgainstBuiltin,
	formatBuiltinValue,
	isInterruptionField,
	matchesPolicySearch,
} from "./_modules/policy-defaults-helpers";
import { PolicyGroupCard } from "./_modules/policy-group-card";
import { PolicyPreviewPanel } from "./_modules/policy-preview-panel";

type PolicyFilter = "all" | "changed" | PolicyGroupId;

function SettingsSessionsPage() {
	const navigate = useNavigate();
	const toast = useToast();
	const queryClient = useQueryClient();
	const compact = useMediaQuery("(max-width: 767px)");
	const { disconnected } = useConnection();
	const inspectorToggle = useInspectorToggle();

	const [draft, setDraft] = useState<ConversationPolicy | undefined>();
	const [filter, setFilter] = useState<PolicyFilter>("all");
	const [query, setQuery] = useState("");
	const [overrideOpen, setOverrideOpen] = useState(false);

	const policyQuery = useQuery(orpc.admin.policies.get.queryOptions());
	const savedPolicy = policyQuery.data?.policy;
	const overridden = policyQuery.data?.overridden ?? [];

	useEffect(() => {
		if (savedPolicy !== undefined && draft === undefined) {
			setDraft(structuredClone(savedPolicy));
		}
	}, [draft, savedPolicy]);

	const invalidate = useCallback(async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.policies.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
		]);
	}, [queryClient]);

	const savePolicy = useMutation(
		orpc.admin.policies.update.mutationOptions({
			onError: (error) =>
				toast.error(m.settings_policy_defaults_save_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async (view) => {
				setDraft(structuredClone(view.policy));
				toast.success(m.settings_policy_defaults_saved());
				await invalidate();
			},
		}),
	);

	const switchMutation = useMutation(
		orpc.admin.policies.update.mutationOptions({
			onError: (error) =>
				toast.error(m.settings_policy_defaults_save_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async (view) => {
				queryClient.setQueryData(orpc.admin.policies.get.queryKey(), view);
				await invalidate();
			},
		}),
	);

	const overrideAll = useMutation(
		orpc.admin.policies.overrideAll.mutationOptions({
			onError: (error) =>
				toast.error(m.settings_policy_override_all_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async (result) => {
				setDraft(structuredClone(result.view.policy));
				setOverrideOpen(false);
				toast.success(m.settings_policy_override_all_done({ count: String(result.updated) }));
				await invalidate();
			},
		}),
	);

	const dirtyCount = useMemo(
		() =>
			draft === undefined || savedPolicy === undefined
				? 0
				: diffPolicies(savedPolicy, draft).length,
		[draft, savedPolicy],
	);
	const dirty = dirtyCount > 0;
	const invalid = draft !== undefined && hasInvalidPolicyDraft(draft);
	const builtinChangedCount = useMemo(
		() => (draft === undefined ? 0 : countChangedAgainstBuiltin(draft)),
		[draft],
	);

	const handleSave = useCallback(async (): Promise<boolean> => {
		if (draft === undefined || invalid) return false;
		try {
			await savePolicy.mutateAsync({ policy: toPolicyPatch(draft), scope: "global" });
			return true;
		} catch {
			return false;
		}
	}, [draft, invalid, savePolicy]);

	const handleDiscard = useCallback(() => {
		if (savedPolicy !== undefined) setDraft(structuredClone(savedPolicy));
	}, [savedPolicy]);

	useUnsavedChanges({
		dirty,
		name: m.settings_sessions_unsaved_name(),
		count: dirtyCount,
		save: handleSave,
		discard: handleDiscard,
	});

	// Switches apply immediately without marking the draft dirty (SAVE-02, P-SE-18).
	const handleSwitchImmediate = useCallback(
		(path: string, value: boolean | QuietHoursPolicy) => {
			if (savedPolicy === undefined) return;
			const nextSaved = setPolicyPath(savedPolicy, path, value);
			setDraft((current) =>
				current === undefined ? current : setPolicyPath(current, path, value),
			);
			switchMutation.mutate({ policy: toPolicyPatch(nextSaved), scope: "global" });
		},
		[savedPolicy, switchMutation],
	);

	const modifiedText = useCallback(
		(field: PolicyCatalogField, baselineValue: unknown) =>
			m.settings_sessions_builtin_value({ value: formatBuiltinValue(field, baselineValue) }),
		[],
	);

	const trimmedQuery = query.trim();
	const searching = trimmedQuery.length > 0;

	const visibleGroups = useMemo(() => {
		if (draft === undefined) return [];
		return POLICY_GROUPS.filter(
			(group) => filter === "all" || filter === "changed" || filter === group.id,
		)
			.map((group) => {
				const allGroupFields = fieldsForGroup(group.id).filter((field) => {
					if (
						filter === "changed" &&
						policyValuesEqual(
							getPolicyPath(draft, field.key),
							getPolicyPath(defaultConversationPolicy, field.key),
						)
					) {
						return false;
					}
					return matchesPolicySearch(field, trimmedQuery);
				});
				const common = allGroupFields.filter((field) => field.common === true);
				const rest = allGroupFields.filter((field) => field.common !== true);
				const morePace =
					group.id === "pace" ? rest.filter((field) => !isInterruptionField(field)) : rest;
				const interruptions =
					group.id === "pace" ? rest.filter((field) => isInterruptionField(field)) : [];
				return { group, common, morePace, interruptions, total: allGroupFields.length };
			})
			.filter((entry) => entry.total > 0);
	}, [draft, filter, trimmedQuery]);

	const meta =
		overridden.length === 0
			? [m.settings_sessions_meta()]
			: [
					overridden.length === 1
						? m.settings_sessions_meta_except_one({ count: "1" })
						: m.settings_sessions_meta_except_other({ count: String(overridden.length) }),
				];

	const saveMessage =
		dirtyCount === 1
			? m.settings_sessions_unsaved_plain_one({ count: "1" })
			: m.settings_sessions_unsaved_plain_other({ count: String(dirtyCount) });

	return (
		<div className="flex min-h-0 flex-1 overflow-hidden">
			<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
				<PageHeader
					title={m.shell_settings_sessions()}
					meta={meta}
					back={
						compact
							? { label: m.shell_nav_settings(), onBack: () => void navigate({ to: "/settings" }) }
							: undefined
					}
					extra={
						<Input
							type="search"
							size="sm"
							value={query}
							onValueChange={setQuery}
							aria-label={m.settings_sessions_search_placeholder({
								count: String(POLICY_FIELD_CATALOG.length),
							})}
							placeholder={m.settings_sessions_search_placeholder({
								count: String(POLICY_FIELD_CATALOG.length),
							})}
							leadingIcon={<Search aria-hidden="true" />}
							className="w-52 max-md:w-full"
						/>
					}
					actions={[
						{
							id: "use-builtin",
							label: m.settings_sessions_use_builtin(),
							icon: <RotateCcw aria-hidden="true" />,
							overflow: true,
							disabled: draft === undefined,
							onSelect: () => setDraft(structuredClone(defaultConversationPolicy)),
						},
						{
							id: "override-all",
							label: m.settings_sessions_override_every(),
							icon: <ShieldAlert aria-hidden="true" />,
							destructive: true,
							overflow: true,
							disabled: disconnected || dirty || invalid || draft === undefined,
							onSelect: () => setOverrideOpen(true),
						},
						inspectorToggle,
					]}
				/>

				<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-md:px-4">
					<div className="mx-auto flex w-full max-w-form flex-col gap-6 pb-8">
						<div role="group" aria-label={m.shell_settings_sessions()} className="flex flex-wrap gap-1.5 touch:gap-2">
							<Chip selected={filter === "all"} onSelectedChange={() => setFilter("all")}>
								{m.settings_sessions_filter_all()}
							</Chip>
							<Chip
								selected={filter === "changed"}
								count={builtinChangedCount}
								onSelectedChange={() => setFilter("changed")}
							>
								{m.settings_sessions_filter_changed()}
							</Chip>
							{POLICY_GROUPS.map((group) => (
								<Chip
									key={group.id}
									selected={filter === group.id}
									onSelectedChange={() => setFilter(group.id)}
								>
									{group.label()}
								</Chip>
							))}
						</div>

						{policyQuery.isError ? (
							<div className="rounded-xl border border-border bg-card">
								<ErrorState
									variant="block"
									title={policyQuery.error.message}
									onRetry={() => void policyQuery.refetch()}
								/>
							</div>
						) : policyQuery.isPending || draft === undefined ? (
							<Skeleton variant="form" count={6} />
						) : visibleGroups.length === 0 ? (
							<div className="rounded-xl border border-border bg-card">
								<EmptyState
									title={
										filter === "changed" && !searching
											? m.settings_sessions_filter_empty()
											: m.settings_search_empty()
									}
									action={
										searching || filter !== "all" ? (
											<Button
												size="sm"
												variant="secondary"
												onClick={() => {
													setQuery("");
													setFilter("all");
												}}
											>
												{m.settings_search_clear()}
											</Button>
										) : undefined
									}
								/>
							</div>
						) : (
							visibleGroups.map(({ group, common, morePace, interruptions }) => (
								<PolicyGroupCard
									key={group.id}
									group={group}
									common={common}
									morePace={morePace}
									interruptions={interruptions}
									draft={draft}
									showCompactionPreset={
										group.id === "memoryContext" && filter !== "changed" && !searching
									}
									forceOpen={searching || filter === "changed"}
									disabled={disconnected || savePolicy.isPending}
									onChange={setDraft}
									onSwitchImmediate={handleSwitchImmediate}
									modifiedText={modifiedText}
								/>
							))
						)}
					</div>
				</div>

				<SaveBar
					dirtyCount={dirtyCount}
					message={saveMessage}
					invalid={invalid || disconnected}
					saving={savePolicy.isPending}
					onSave={() => void handleSave()}
					onDiscard={handleDiscard}
				/>
			</div>

			{draft !== undefined && savedPolicy !== undefined ? (
				<Inspector title={m.settings_sessions_preview_title()}>
					<PolicyPreviewPanel
						draft={draft}
						saved={savedPolicy}
						overridden={overridden}
						dirty={dirty}
					/>
				</Inspector>
			) : null}

			<ConfirmDialog
				open={overrideOpen}
				onOpenChange={setOverrideOpen}
				title={m.settings_policy_override_all_title()}
				description={
					<>
						<span className="block">{m.settings_policy_override_all_description()}</span>
						<span className="mt-1 block text-xs">{m.settings_policy_override_all_warning()}</span>
					</>
				}
				confirmLabel={m.settings_policy_override_all_action()}
				onConfirm={async () => {
					if (draft === undefined || invalid) return;
					await overrideAll.mutateAsync({ policy: toPolicyPatch(draft) });
				}}
			/>
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/sessions")({
	component: SettingsSessionsPage,
});
