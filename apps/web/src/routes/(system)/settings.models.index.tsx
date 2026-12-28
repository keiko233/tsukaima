import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Check, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ModelSelection, ThinkingLevel } from "@tsukaima/contracts";
import {
	EmptyState,
	ErrorState,
	ListRow,
	PageHeader,
	SettingsGroup,
	Skeleton,
	Spinner,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../_modules/hooks/use-media-query";
import { DetailPanelShell } from "../_modules/shell/detail-panel-shell";
import { useInspectorToggle } from "../_modules/shell/inspector-frame";
import { buildModelUseGroups, indexSavedPolicies } from "./_modules/build-model-use-rows";
import type { ModelUseRow } from "./_modules/model-routing-types";
import { ModelUseInspector } from "./_modules/model-use-inspector";
import { ModelUseTable } from "./_modules/model-use-table";
import { ProviderCardsGrid } from "./_modules/provider-cards-grid";

const MULTIMODAL_PLUGIN_IDS = new Set([
	"image-generation",
	"media-understanding",
	"speech-generation",
	"video-generation",
]);

function MultimodalPluginLinks() {
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const plugins = (pluginsQuery.data ?? []).filter((plugin) =>
		MULTIMODAL_PLUGIN_IDS.has(plugin.id),
	);
	if (plugins.length === 0) return null;
	return (
		<SettingsGroup title={m.settings_models_plugins_section()}>
			<ul>
				{plugins.map((plugin) => (
					<ListRow
						key={plugin.id}
						variant="page"
						title={plugin.name}
						description={<span className="font-mono">{plugin.id}</span>}
						meta={
							<span className="text-xs font-medium text-accent-ink">
								{m.settings_models_plugins_open()} →
							</span>
						}
						render={<Link to="/plugins/$pluginId" params={{ pluginId: plugin.id }} />}
					/>
				))}
			</ul>
		</SettingsGroup>
	);
}

function SettingsModelsPage() {
	const toast = useToast();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const compact = useMediaQuery("(max-width: 767px)");
	const { disconnected } = useConnection();
	const inspectorToggle = useInspectorToggle();
	const [selectedId, setSelectedId] = useState<string | null>("chat");
	const [sheetOpen, setSheetOpen] = useState(false);
	const [savedFlash, setSavedFlash] = useState(false);
	const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(
		() => () => {
			if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
		},
		[],
	);

	const providersQuery = useQuery(orpc.admin.aiProviders.list.queryOptions());
	const settingsQuery = useQuery(orpc.admin.settings.get.queryOptions());
	const routingQuery = useQuery(orpc.admin.modelRouting.get.queryOptions());
	const policiesQuery = useQuery(orpc.admin.modelPolicies.list.queryOptions());

	const markSaved = async () => {
		setSavedFlash(true);
		if (savedTimerRef.current !== null) clearTimeout(savedTimerRef.current);
		savedTimerRef.current = setTimeout(() => setSavedFlash(false), 2500);
		await queryClient.invalidateQueries({ queryKey: orpc.admin.key() });
	};

	const onSaveError = (error: unknown) => {
		toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) });
	};

	const updateSettings = useMutation(
		orpc.admin.settings.update.mutationOptions({ onError: onSaveError, onSuccess: markSaved }),
	);
	const setPolicy = useMutation(
		orpc.admin.modelPolicies.set.mutationOptions({ onError: onSaveError, onSuccess: markSaved }),
	);
	const deletePolicy = useMutation(
		orpc.admin.modelPolicies.delete.mutationOptions({ onError: onSaveError }),
	);

	const busy = updateSettings.isPending || setPolicy.isPending || deletePolicy.isPending;
	const settings = settingsQuery.data;
	const catalog = routingQuery.data?.catalog ?? [];
	const available = settings?.availableModels ?? [];

	const policyMetaByCapability = useMemo(
		() => indexSavedPolicies(policiesQuery.data),
		[policiesQuery.data],
	);

	const providerNames = useMemo(() => {
		const map = new Map<string, string>();
		for (const profile of providersQuery.data ?? []) {
			if (profile.name && profile.name.trim().length > 0) {
				map.set(profile.providerId, profile.name.trim());
			}
		}
		return map;
	}, [providersQuery.data]);

	const { talkingRows, backgroundRows, mediaRows, allRows } = useMemo(
		() =>
			buildModelUseGroups({
				settings,
				routing: routingQuery.data,
				policyMetaByCapability,
				providerNames,
			}),
		[policyMetaByCapability, providerNames, routingQuery.data, settings],
	);

	const selectedRow = useMemo(
		() => allRows.find((item) => item.id === selectedId) ?? allRows[0] ?? null,
		[allRows, selectedId],
	);

	// Clear a routing role with real server-side undo (P-SE-06, P-SE-11).
	const handleClearRole = (row: Extract<ModelUseRow, { kind: "role" }>) => {
		const previousPrimary = row.role.primary;
		const previousFallbacks = [...row.role.fallbacks];
		const previousThinking = row.policyMeta?.thinking;
		const previousMaxOutputTokens = row.policyMeta?.maxOutputTokens;
		deletePolicy.mutate(
			{ capability: row.capability },
			{
				onSuccess: async () => {
					await markSaved();
					if (previousPrimary === undefined) return;
					toast.show({
						title: m.settings_models_panel_cleared({ role: row.label }),
						undo: async () => {
							await setPolicy.mutateAsync({
								capability: row.capability,
								primaryModel: previousPrimary.modelId,
								primaryProvider: previousPrimary.providerId,
								fallbacks: previousFallbacks.map((entry) => ({
									modelId: entry.modelId,
									providerId: entry.providerId,
								})),
								...(previousThinking === undefined ? {} : { thinking: previousThinking }),
								...(previousMaxOutputTokens === undefined
									? {}
									: { maxOutputTokens: previousMaxOutputTokens }),
							});
						},
					});
				},
			},
		);
	};

	const handleSaveRolePolicy = (input: {
		readonly capability: string;
		readonly primary: ModelSelection;
		readonly fallbacks: readonly ModelSelection[];
		readonly thinking?: "off" | "low" | "medium" | "high" | undefined;
		readonly maxOutputTokens?: number | undefined;
	}) => {
		setPolicy.mutate({
			capability: input.capability,
			primaryModel: input.primary.modelId,
			primaryProvider: input.primary.providerId,
			fallbacks: input.fallbacks.map((entry) => ({
				modelId: entry.modelId,
				providerId: entry.providerId,
			})),
			...(input.thinking === undefined ? {} : { thinking: input.thinking }),
			...(input.maxOutputTokens === undefined
				? {}
				: { maxOutputTokens: input.maxOutputTokens }),
		});
	};

	const saveMark = busy ? (
		<span role="status" className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
			<Spinner size={14} label={m.settings_saving()} />
			<span>{m.settings_saving()}</span>
		</span>
	) : savedFlash ? (
		<span role="status" className="inline-flex items-center gap-1 text-xs font-medium text-success">
			<Check aria-hidden="true" className="size-3.5" />
			<span>{m.settings_saved()}</span>
		</span>
	) : null;

	const usesError = settingsQuery.isError && routingQuery.isError;
	const usesLoading = settingsQuery.isLoading || routingQuery.isLoading;
	const handleSelectRow = (id: string) => {
		setSelectedId(id);
		if (compact) setSheetOpen(true);
	};

	const sharedTableProps = {
		catalog,
		providerNames,
		selectedId: selectedRow?.id ?? null,
		disabled: disconnected || busy,
		compact,
		onSelectRow: handleSelectRow,
		onChangeSettingsSelection: (
			field: "chatModel" | "workspaceModel" | "hygieneModel",
			value: ModelSelection | null,
		) => updateSettings.mutate({ [field]: value }),
		onChangeSettingsId: (
			field: "gateModelId" | "sidechatModelId" | "memoryModelId",
			value: string | null,
		) => updateSettings.mutate({ [field]: value }),
		onSaveRolePrimary: (row: Extract<ModelUseRow, { kind: "role" }>, primary: ModelSelection) =>
			handleSaveRolePolicy({
				capability: row.capability,
				primary,
				fallbacks: row.role.fallbacks,
				thinking: row.policyMeta?.thinking,
				maxOutputTokens: row.policyMeta?.maxOutputTokens,
			}),
		onClearRole: handleClearRole,
	};

	return (
		<div className="flex min-h-0 flex-1 overflow-hidden">
			<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
				<PageHeader
					title={m.shell_settings_models()}
					meta={[m.settings_applies_at_once(), m.settings_since_start()]}
					extra={saveMark}
					back={
						compact
							? { label: m.shell_nav_settings(), onBack: () => void navigate({ to: "/settings" }) }
							: undefined
					}
					actions={[
						{
							id: "add-provider",
							label: m.settings_ai_providers_add(),
							icon: <Plus aria-hidden="true" />,
							primary: true,
							disabled: disconnected,
							render: (
								<Link
									to="/settings/models/providers/$providerId"
									params={{ providerId: "new" }}
								/>
							),
						},
						{
							...inspectorToggle,
							...(compact
								? {
										pressed: sheetOpen,
										onSelect: () => setSheetOpen((open) => !open),
									}
								: {}),
						},
					]}
				/>

				<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-md:px-4">
					<div className="mx-auto flex w-full max-w-wide flex-col gap-7 pb-8">
						<ProviderCardsGrid
							profiles={providersQuery.data ?? []}
							isLoading={providersQuery.isLoading}
							isError={providersQuery.isError}
							onRetry={() => void providersQuery.refetch()}
						/>

						{usesError ? (
							<div className="rounded-xl border border-border bg-card">
								<ErrorState
									variant="block"
									title={m.settings_models_error()}
									onRetry={() => {
										void settingsQuery.refetch();
										void routingQuery.refetch();
									}}
								/>
							</div>
						) : usesLoading ? (
							<Skeleton variant="rows" count={6} />
						) : (
							<>
								{routingQuery.isError ? (
									<div className="rounded-xl border border-border bg-card">
										<ErrorState
											variant="row"
											title={m.settings_models_error()}
											onRetry={() => void routingQuery.refetch()}
										/>
									</div>
								) : null}
								{available.length === 0 && catalog.length === 0 ? (
									<div className="rounded-xl border border-border bg-card">
										<EmptyState
											title={m.settings_models_empty()}
											action={
												<Link
													to="/settings/models/providers/$providerId"
													params={{ providerId: "new" }}
													className="text-sm font-medium text-accent-ink hover:underline"
												>
													{m.settings_ai_providers_add()}
												</Link>
											}
										/>
									</div>
								) : (
									<>
										<ModelUseTable
											title={m.settings_models_group_talking()}
											rows={talkingRows}
											{...sharedTableProps}
										/>
										<ModelUseTable
											title={m.settings_models_group_background()}
											rows={backgroundRows}
											{...sharedTableProps}
										/>
										<ModelUseTable
											title={m.settings_models_group_media()}
											rows={mediaRows}
											{...sharedTableProps}
										/>
									</>
								)}
							</>
						)}

						<MultimodalPluginLinks />
					</div>
				</div>
			</div>

			<DetailPanelShell
				open={compact ? sheetOpen : inspectorToggle.pressed === true}
				dockedOpen={inspectorToggle.pressed === true}
				title={
					selectedRow === null
						? m.shell_settings_models()
						: m.settings_models_panel_title({ role: selectedRow.label })
				}
				closeLabel={m.close()}
				onClose={() => {
					if (compact) setSheetOpen(false);
					else inspectorToggle.onSelect?.();
				}}
			>
				<ModelUseInspector
					row={selectedRow}
					catalog={catalog}
					providerNames={providerNames}
					disabled={disconnected || busy}
					onUpdateSettingsThinking={(field, value: ThinkingLevel | null) =>
						updateSettings.mutate({ [field]: value })
					}
					onSaveRolePolicy={handleSaveRolePolicy}
					onClearRole={handleClearRole}
				/>
			</DetailPanelShell>
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/models/")({
	component: SettingsModelsPage,
});
