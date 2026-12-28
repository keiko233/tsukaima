"use client";

import type {
	DeviceSshAgentAction,
	DeviceSshAgentManageResult,
	SshTrackedHostEntry,
	SshWaydroidAction,
} from "@tsukaima/contracts";
import {
	Button,
	ConfirmDialog,
	SettingsGroup,
	StatusBadge,
	Tag,
	usePluginConnection,
	usePluginI18n,
} from "@tsukaima/sdk/ui";
import { Play, RefreshCw, Smartphone, Square, Trash2, Unplug } from "lucide-react";
import { useState } from "react";
import { LinuxSshAgentRow } from "./ui-linux-ssh-agent-row.tsx";

export function LinuxSshHostsList(props: {
	readonly agentStates: Readonly<Record<string, DeviceSshAgentManageResult>>;
	readonly busyHostAction: string | null;
	readonly connectingBusy: boolean;
	readonly hosts: readonly SshTrackedHostEntry[];
	readonly onAgentAction: (host: SshTrackedHostEntry, action: DeviceSshAgentAction) => Promise<void>;
	readonly onDisconnect: (hostId: string, forget: boolean) => Promise<void>;
	readonly onReconnect: (host: SshTrackedHostEntry) => void;
	readonly onRunHostAction: (key: string, errKey: string, task: () => Promise<void>) => void;
	readonly onWaydroidAction: (hostId: string, action: SshWaydroidAction) => void;
}) {
	const t = usePluginI18n();
	const disconnected = usePluginConnection()?.disconnected === true;
	const {
		agentStates,
		busyHostAction,
		connectingBusy,
		hosts,
		onAgentAction,
		onDisconnect,
		onReconnect,
		onRunHostAction,
		onWaydroidAction,
	} = props;
	const [forgetTarget, setForgetTarget] = useState<SshTrackedHostEntry | null>(null);
	const [uninstallTarget, setUninstallTarget] = useState<SshTrackedHostEntry | null>(null);

	if (hosts.length === 0) return null;

	return (
		<>
			<SettingsGroup title={t.t("ssh_hosts_list_title")}>
				<div className="divide-y divide-border">
					{hosts.map((host) => {
						const rowBusy = disconnected || busyHostAction?.startsWith(`${host.hostId}:`) === true;
						const agent = agentStates[host.hostId];
						return (
							<div key={host.hostId} className="flex flex-col gap-3 p-4 text-sm">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex flex-col gap-1">
										<div className="flex flex-wrap items-center gap-2">
											<span className="font-medium text-ink">{host.label ?? host.hostId}</span>
											<Tag mono>
												{host.username}@{host.endpoint}
											</Tag>
											<StatusBadge label={host.state} state={host.connected ? "on" : "pause"} />
											{host.desktopSession ? (
												<Tag mono>
													{host.desktopSession}
													{host.desktopDisplay ? `:${host.desktopDisplay}` : ""}
												</Tag>
											) : null}
											{host.waydroid?.available ? (
												<Tag mono>
													<span className="inline-flex items-center gap-1">
														<Smartphone aria-hidden="true" className="size-3" />
														Waydroid:{host.waydroid.sessionState}
														{host.waydroid.containerIp ? ` (${host.waydroid.containerIp})` : ""}
													</span>
												</Tag>
											) : null}
										</div>
										{host.lastError ? (
											<div className="text-xs text-destructive">{host.lastError}</div>
										) : null}
									</div>
									<div className="flex flex-wrap items-center gap-1.5">
										{host.connected && host.waydroid?.available ? (
											<Button
												disabled={rowBusy}
												leadingIcon={
													host.waydroid.sessionState === "running" ? <Square /> : <Play />
												}
												size="sm"
												variant="secondary"
												onClick={() =>
													onWaydroidAction(
														host.hostId,
														host.waydroid?.sessionState === "running"
															? "stop_session"
															: "start_headless",
													)
												}
											>
												{t.t(
													host.waydroid.sessionState === "running"
														? "ssh_waydroid_stop"
														: "ssh_waydroid_start_headless",
												)}
											</Button>
										) : null}
										{host.connected ? (
											<Button
												disabled={rowBusy}
												leadingIcon={<Unplug />}
												size="sm"
												variant="ghost"
												onClick={() =>
													onRunHostAction(`${host.hostId}:disconnect`, "action_failed", () =>
														onDisconnect(host.hostId, false),
													)
												}
											>
												{t.t("adb_disconnect_button")}
											</Button>
										) : (
											<Button
												disabled={connectingBusy || rowBusy}
												leadingIcon={<RefreshCw />}
												size="sm"
												variant="secondary"
												onClick={() => onReconnect(host)}
											>
												{t.t("adb_reconnect_button")}
											</Button>
										)}
										{host.saved ? (
											<Button
												disabled={rowBusy}
												leadingIcon={<Trash2 />}
												size="sm"
												variant="danger"
												onClick={() => setForgetTarget(host)}
											>
												{t.t("adb_forget_button")}
											</Button>
										) : null}
									</div>
								</div>
								{host.connected ? (
									<LinuxSshAgentRow
										agent={agent}
										busy={rowBusy}
										onAction={(action) =>
											onRunHostAction(
												`${host.hostId}:agent:${action}`,
												"ssh_agent_action_failed",
												() => onAgentAction(host, action),
											)
										}
										onUninstallRequest={() => setUninstallTarget(host)}
									/>
								) : null}
							</div>
						);
					})}
				</div>
			</SettingsGroup>

			<ConfirmDialog
				confirmLabel={t.t("confirm_ssh_forget_button")}
				description={t.t("confirm_ssh_forget_body")}
				labels={{ cancel: t.t("confirm_cancel") }}
				open={forgetTarget !== null}
				title={t.t("confirm_ssh_forget_title", {
					name: forgetTarget?.label ?? forgetTarget?.hostId ?? "",
				})}
				onConfirm={async () => {
					if (forgetTarget === null) return;
					await onDisconnect(forgetTarget.hostId, true);
					setForgetTarget(null);
				}}
				onOpenChange={(open) => {
					if (!open) setForgetTarget(null);
				}}
			/>

			<ConfirmDialog
				confirmLabel={t.t("confirm_agent_uninstall_button")}
				description={t.t("confirm_agent_uninstall_body")}
				labels={{ cancel: t.t("confirm_cancel") }}
				open={uninstallTarget !== null}
				title={t.t("confirm_agent_uninstall_title", {
					name: uninstallTarget?.label ?? uninstallTarget?.hostId ?? "",
				})}
				onConfirm={async () => {
					if (uninstallTarget === null) return;
					await onAgentAction(uninstallTarget, "uninstall");
					setUninstallTarget(null);
				}}
				onOpenChange={(open) => {
					if (!open) setUninstallTarget(null);
				}}
			/>
		</>
	);
}
