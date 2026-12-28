"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Power, RefreshCw, Rocket, Square } from "lucide-react";
import { useState } from "react";
import { Button, ConfirmDialog, PreferenceRow, SettingsGroup } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import { runningTasksWarning } from "./system-format";

export function RuntimeMaintenanceCard({
	runningTaskCount = 0,
}: {
	readonly runningTaskCount?: number;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const restart = useQuery({
		...orpc.admin.runtime.restartStatus.queryOptions(),
		refetchInterval: (query) =>
			query.state.data?.status === "scheduled" || query.state.data?.status === "executing"
				? 5_000
				: false,
	});
	const schedule = useMutation(
		orpc.admin.runtime.scheduleRestart.mutationOptions({
			onError: (error) =>
				toast.error(m.runtime_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (status) => {
				setPendingMode(null);
				toast.success(
					status.mode === "update" ? m.runtime_update_scheduled() : m.runtime_restart_scheduled(),
				);
				await queryClient.invalidateQueries({ queryKey: orpc.admin.runtime.key() });
			},
		}),
	);
	const cancel = useMutation(
		orpc.admin.runtime.cancelRestart.mutationOptions({
			onError: (error) =>
				toast.error(m.runtime_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.runtime_restart_cancelled());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.runtime.key() });
			},
		}),
	);
	const [pendingMode, setPendingMode] = useState<"restart" | "update" | null>(null);
	const status = restart.data;
	const active = status?.status === "scheduled" || status?.status === "executing";
	const tasksWarn = runningTasksWarning(runningTaskCount);
	const confirmDescription =
		pendingMode === "update"
			? m.runtime_update_confirm_description()
			: m.runtime_restart_confirm_description();

	return (
		<SettingsGroup title={m.runtime_maintenance_title()}>
			{active ? (
				<div className="flex flex-col gap-0.5 border-b border-border px-4 py-3 text-xs text-warning">
					<div className="text-sm font-medium">
						{status.status === "executing"
							? m.settings_system_restarting()
							: status.mode === "update"
								? m.runtime_update_pending()
								: m.runtime_restart_pending()}
					</div>
					<div className="font-mono tabular-nums">
						{m.runtime_scheduled_for({ time: formatDateTime(status.executeAt) })}
					</div>
					<div>{status.reason}</div>
				</div>
			) : null}
			<PreferenceRow
				label={m.settings_system_restart_button()}
				hint={m.settings_system_restart_hint()}
			>
				<Button
					disabled={disconnected || schedule.isPending || active}
					leadingIcon={<Power aria-hidden="true" />}
					size="sm"
					variant="secondary"
					onClick={() => setPendingMode("restart")}
				>
					{m.runtime_restart_in_minute()}
				</Button>
				<Button
					variant="primary"
					disabled={disconnected || schedule.isPending || active}
					leadingIcon={<Rocket aria-hidden="true" />}
					size="sm"
					onClick={() => setPendingMode("update")}
				>
					{m.runtime_update_in_minute()}
				</Button>
				{active ? (
					<Button
						disabled={disconnected || cancel.isPending}
						leadingIcon={
							cancel.isPending ? (
								<RefreshCw aria-hidden="true" className="animate-spin" />
							) : (
								<Square aria-hidden="true" />
							)
						}
						size="sm"
						variant="danger"
						onClick={() => cancel.mutate()}
					>
						{m.runtime_cancel_restart()}
					</Button>
				) : null}
			</PreferenceRow>
			<ConfirmDialog
				open={pendingMode !== null}
				onOpenChange={(open) => {
					if (!open) setPendingMode(null);
				}}
				title={
					pendingMode === "update" ? m.runtime_update_in_minute() : m.runtime_restart_in_minute()
				}
				description={
					<>
						<span className="block">{confirmDescription}</span>
						{tasksWarn === null ? null : (
							<span className="mt-2 block text-warning">{tasksWarn}</span>
						)}
					</>
				}
				confirmLabel={
					pendingMode === "update" ? m.runtime_update_in_minute() : m.runtime_restart_in_minute()
				}
				onConfirm={async () => {
					const mode = pendingMode;
					if (mode === null) return;
					await schedule.mutateAsync({
						delaySeconds: 60,
						mode,
						reason: `${mode} requested from WebUI`,
					});
				}}
			/>
		</SettingsGroup>
	);
}
