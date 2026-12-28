"use client";

import { useQuery } from "@tanstack/react-query";
import { ErrorState, PreferenceRow, SettingsGroup, Skeleton, StatusBadge } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { healthLifecycleStatusKey } from "./system-format";

function lifecycleLabel(state: string): string {
	switch (state) {
		case "ready":
			return m.ui_status_on();
		case "starting":
			return m.ui_status_run();
		case "maintenance":
			return m.ui_status_label_maintenance();
		case "degraded":
			return m.ui_status_label_degraded();
		case "failed":
		default:
			return m.ui_status_bad();
	}
}

export function SystemHealthGroup() {
	const diagnostics = useQuery(orpc.admin.diagnostics.status.queryOptions());

	if (diagnostics.isError) {
		return (
			<SettingsGroup title={m.settings_system_health_title()}>
				<ErrorState
					variant="row"
					title={diagnostics.error.message}
					onRetry={() => void diagnostics.refetch()}
				/>
			</SettingsGroup>
		);
	}

	if (diagnostics.data === undefined) {
		return (
			<SettingsGroup title={m.settings_system_health_title()}>
				<div className="p-4">
					<Skeleton variant="rows" count={2} />
				</div>
			</SettingsGroup>
		);
	}

	const raw = diagnostics.data as {
		lifecycle?: { state?: string; message?: string };
		channels?: readonly {
			id: string;
			displayName?: string;
			connected?: boolean;
			reconnectAttempts?: number;
			restartRequired?: boolean;
		}[];
	};
	const lifecycleState = raw.lifecycle?.state ?? "ready";
	const channels = raw.channels ?? [];

	return (
		<SettingsGroup title={m.settings_system_health_title()}>
			<PreferenceRow
				label={m.settings_system_health_service()}
				hint={raw.lifecycle?.message}
			>
				<StatusBadge
					state={healthLifecycleStatusKey(lifecycleState)}
					label={lifecycleLabel(lifecycleState)}
				/>
			</PreferenceRow>

			{channels.map((channel) => {
				const hints: string[] = [];
				if (channel.reconnectAttempts !== undefined && channel.reconnectAttempts > 0) {
					hints.push(
						channel.reconnectAttempts === 1
							? m.settings_system_health_reconnects_one({ count: "1" })
							: m.settings_system_health_reconnects_other({
									count: String(channel.reconnectAttempts),
								}),
					);
				}
				if (channel.restartRequired) {
					hints.push(m.settings_system_health_restart_needed());
				}
				return (
					<PreferenceRow
						key={channel.id}
						label={channel.displayName ?? channel.id}
						hint={hints.length > 0 ? hints.join(" · ") : undefined}
					>
						<StatusBadge
							state={channel.connected ? "on" : "off"}
							label={
								channel.connected ? m.ui_status_on() : m.ui_status_label_disconnected()
							}
						/>
					</PreferenceRow>
				);
			})}
		</SettingsGroup>
	);
}
