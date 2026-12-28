"use client";

import type { DeviceSshAgentAction, DeviceSshAgentManageResult } from "@tsukaima/contracts";
import { Button, StatusBadge, Tag, usePluginI18n } from "@tsukaima/sdk/ui";
import { Download, RefreshCw, Trash2 } from "lucide-react";

export function LinuxSshAgentRow(props: {
	readonly agent?: DeviceSshAgentManageResult | undefined;
	readonly busy: boolean;
	readonly onAction: (action: DeviceSshAgentAction) => void;
	readonly onUninstallRequest: () => void;
}) {
	const t = usePluginI18n();
	const { agent, busy, onAction, onUninstallRequest } = props;

	return (
		<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
			<div className="flex flex-wrap items-center gap-2 text-xs">
				<span className="font-medium text-muted-foreground">{t.t("ssh_agent_label")}</span>
				{agent ? (
					<>
						<Tag mono>
							{agent.installed ? `v${agent.version ?? "?"}` : t.t("ssh_agent_not_installed")}
						</Tag>
						<StatusBadge
							label={t.t(
								agent.serviceActive ? "ssh_agent_systemd_active" : "ssh_agent_systemd_inactive",
							)}
							state={agent.serviceActive ? "on" : "pause"}
						/>
						{agent.connectedNodeOnline ? (
							<StatusBadge label={t.t("ssh_agent_node_online")} state="on" />
						) : null}
					</>
				) : null}
			</div>
			<div className="flex flex-wrap items-center gap-1.5">
				<Button
					disabled={busy}
					leadingIcon={<Download />}
					size="sm"
					variant="secondary"
					onClick={() => onAction(agent?.installed ? "upgrade" : "install")}
				>
					{t.t(agent?.installed ? "ssh_agent_upgrade" : "ssh_agent_install_upgrade")}
				</Button>
				<Button
					disabled={busy}
					leadingIcon={<RefreshCw />}
					size="sm"
					variant="ghost"
					onClick={() => onAction("status")}
				>
					{t.t("ssh_agent_check")}
				</Button>
				<Button
					disabled={busy}
					leadingIcon={<Trash2 />}
					size="sm"
					variant="danger"
					onClick={onUninstallRequest}
				>
					{t.t("ssh_agent_uninstall")}
				</Button>
			</div>
		</div>
	);
}
