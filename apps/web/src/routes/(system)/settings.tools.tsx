import { useMutation, useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { RefreshCw, Sparkles } from "lucide-react";
import { useMemo, useState } from "react";
import { ErrorState, PageHeader, Skeleton, useUnsavedGuard } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../_modules/hooks/use-media-query";
import { DetailPanelShell } from "../_modules/shell/detail-panel-shell";
import { useInspectorToggle } from "../_modules/shell/inspector-frame";
import { ToolCatalog } from "./_modules/tool-catalog";
import {
	CompressionSettingsForm,
	ToolCompressionBanner,
	ToolCompressionFigures,
} from "./_modules/tool-compression-settings";
import { SpawnNotice, useToolInvalidation } from "./_modules/tool-compression-shared";
import { ToolDetailInspector } from "./_modules/tool-detail-inspector";

function SettingsToolsPage() {
	const navigate = useNavigate();
	const toast = useToast();
	const guard = useUnsavedGuard();
	const compact = useMediaQuery("(max-width: 767px)");
	const { disconnected } = useConnection();
	const inspectorToggle = useInspectorToggle();
	const invalidate = useToolInvalidation();
	const [selectedName, setSelectedName] = useState<string | null>(null);
	const [sheetOpen, setSheetOpen] = useState(false);

	const state = useQuery(orpc.admin.tools.list.queryOptions());

	const check = useMutation(
		orpc.admin.tools.checkUpdates.mutationOptions({
			onError: (error) =>
				toast.error(m.tools_compression_check_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.tools_compression_check_complete());
				await invalidate();
			},
		}),
	);

	const spawn = useMutation(
		orpc.admin.tools.spawnCompress.mutationOptions({
			onError: (error) =>
				toast.error(m.tools_compression_spawn_failed(), { description: errorMessage(error) }),
			onSuccess: async (output) => {
				toast.success(m.tools_compression_spawned(), {
					description: <SpawnNotice output={output} />,
				});
				await invalidate();
			},
		}),
	);

	const saveRewrite = useMutation(
		orpc.admin.tools.saveOverride.mutationOptions({
			onError: (error) =>
				toast.error(m.tools_compression_rewrite_save_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async () => {
				toast.success(m.tools_compression_rewrite_saved());
				await invalidate();
			},
		}),
	);

	const resetRewrite = useMutation(
		orpc.admin.tools.resetOverride.mutationOptions({
			onError: (error) =>
				toast.error(m.tools_compression_rewrite_reset_failed(), {
					description: errorMessage(error),
				}),
		}),
	);

	const toggleOverride = useMutation(
		orpc.admin.tools.toggleOverride.mutationOptions({
			onError: (error) =>
				toast.error(m.tools_compression_override_failed(), { description: errorMessage(error) }),
			onSuccess: invalidate,
		}),
	);

	const tools = state.data?.tools ?? [];
	const selectedTool = useMemo(
		() => tools.find((item) => item.name === selectedName) ?? tools[0] ?? null,
		[selectedName, tools],
	);

	const selectTool = (name: string) => {
		if (name === selectedName) {
			if (compact) setSheetOpen(true);
			return;
		}
		guard.run(() => {
			setSelectedName(name);
			if (compact) setSheetOpen(true);
		});
	};

	const handleResetRewrite = (toolName: string, previousText: string) => {
		resetRewrite.mutate(
			{ toolName },
			{
				onSuccess: async () => {
					await invalidate();
					toast.show({
						title: m.settings_tools_reset_done({ name: toolName }),
						undo: async () => {
							await saveRewrite.mutateAsync({
								compressedDescription: previousText,
								toolName,
							});
						},
					});
				},
			},
		);
	};

	const spawnDisabled = disconnected || spawn.isPending;

	return (
		<div className="flex min-h-0 flex-1 overflow-hidden">
			<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
				<PageHeader
					title={m.shell_settings_tools()}
					meta={[m.settings_tools_meta()]}
					back={
						compact
							? { label: m.shell_nav_settings(), onBack: () => void navigate({ to: "/settings" }) }
							: undefined
					}
					actions={[
						{
							id: "check-updates",
							label: check.isPending
								? m.tools_compression_checking_updates()
								: m.tools_compression_check_updates(),
							icon: <RefreshCw aria-hidden="true" />,
							disabled: disconnected || check.isPending,
							loading: check.isPending,
							onSelect: () => check.mutate(),
						},
						{
							id: "compress-agent",
							label: spawn.isPending
								? m.settings_tools_spawn_pending()
								: m.tools_compression_compress_agent(),
							icon: <Sparkles aria-hidden="true" />,
							primary: true,
							disabled: spawnDisabled,
							loading: spawn.isPending,
							onSelect: () => spawn.mutate({ onlyPending: true }),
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
						{state.isError ? (
							<div className="rounded-xl border border-border bg-card">
								<ErrorState
									variant="block"
									title={state.error.message}
									onRetry={() => void state.refetch()}
								/>
							</div>
						) : state.isPending ? (
							<Skeleton variant="form" count={6} />
						) : (
							<>
								<ToolCompressionBanner alert={state.data.alert} />
								<ToolCompressionFigures alert={state.data.alert} />
								<CompressionSettingsForm settings={state.data.settings} />
								<ToolCatalog
									tools={tools}
									selectedName={selectedTool?.name ?? null}
									compact={compact}
									disabled={disconnected || toggleOverride.isPending}
									onSelectTool={selectTool}
									onToggleOverride={(toolName, enabled) =>
										toggleOverride.mutate({ toolName, enabled })
									}
								/>
							</>
						)}
					</div>
				</div>
			</div>

			<DetailPanelShell
				open={compact ? sheetOpen : inspectorToggle.pressed === true}
				dockedOpen={inspectorToggle.pressed === true}
				title={selectedTool?.name ?? m.shell_settings_tools()}
				closeLabel={m.close()}
				onClose={() => {
					if (compact) setSheetOpen(false);
					else inspectorToggle.onSelect?.();
				}}
			>
				<ToolDetailInspector
					tool={selectedTool}
					savingRewrite={saveRewrite.isPending}
					resettingRewrite={resetRewrite.isPending}
					togglingOverride={toggleOverride.isPending}
					spawning={spawn.isPending}
					onSaveRewrite={async (toolName, text) => {
						try {
							await saveRewrite.mutateAsync({ compressedDescription: text, toolName });
							return true;
						} catch {
							return false;
						}
					}}
					onResetRewrite={handleResetRewrite}
					onToggleOverride={(toolName, enabled) => toggleOverride.mutate({ toolName, enabled })}
					onSpawnCompress={(toolName) => spawn.mutate({ toolNames: [toolName] })}
				/>
			</DetailPanelShell>
		</div>
	);
}

export const Route = createFileRoute("/(system)/settings/tools")({
	component: SettingsToolsPage,
});
