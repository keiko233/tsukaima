"use client";

import type { DeviceSshAgentAction, DeviceSshAgentManageResult } from "@tsukaima/contracts";
import { Button, usePluginI18n } from "@tsukaima/sdk/ui";
import { Download, RefreshCw, Trash2 } from "lucide-react";

export function LinuxSshAgentRow(props: {
	readonly agent?: DeviceSshAgentManageResult | undefined;
	readonly busy: boolean;
	readonly onAction: (action: DeviceSshAgentAction) => void;
}) {
	const t = usePluginI18n();
	const { agent, busy, onAction } = props;

	return (
		<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
			<div className="flex flex-wrap items-center gap-1.5 text-[11px]">
				<span className="font-medium text-muted-foreground">{t.t("ssh_agent_label")}</span>
				{agent ? (
					<>
						<span className="rounded bg-sunk px-1.5 py-0.5 font-mono text-[10px]">
							{agent.installed ? `v${agent.version ?? "?"}` : t.t("ssh_agent_not_installed")}
						</span>
						<span
							className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
								agent.serviceActive
									? "bg-accent-soft text-accent-ink"
									: "bg-sunk text-muted-foreground"
							}`}
						>
							{t.t(agent.serviceActive ? "ssh_agent_systemd_active" : "ssh_agent_systemd_inactive")}
						</span>
						{agent.connectedNodeOnline ? (
							<span className="rounded bg-accent-soft px-1.5 py-0.5 font-mono text-[10px] text-accent-ink">
								{t.t("ssh_agent_node_online")}
							</span>
						) : null}
					</>
				) : null}
			</div>
			<div className="flex flex-wrap items-center gap-1.5">
				<Button
					disabled={busy}
					size="sm"
					variant="secondary"
					onClick={() => onAction(agent?.installed ? "upgrade" : "install")}
				>
					<Download className="size-3" />
					{t.t(agent?.installed ? "ssh_agent_upgrade" : "ssh_agent_install_upgrade")}
				</Button>
				<Button disabled={busy} size="sm" variant="ghost" onClick={() => onAction("status")}>
					<RefreshCw className="size-3" />
					{t.t("ssh_agent_check")}
				</Button>
				<Button disabled={busy} size="sm" variant="ghost" onClick={() => onAction("uninstall")}>
					<Trash2 className="size-3" />
					{t.t("ssh_agent_uninstall")}
				</Button>
			</div>
		</div>
	);
}
