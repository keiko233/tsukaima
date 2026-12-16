"use client";

import type {
	DeviceSshAgentAction,
	DeviceSshAgentManageResult,
	SshConnectResult,
	SshDisconnectResult,
	SshHostStatus,
	SshTrackedHostEntry,
	SshWaydroidAction,
	SshWaydroidActionResult,
} from "@tsukaima/contracts";
import {
	Alert,
	Button,
	Input,
	PluginSection,
	Switch,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import {
	Copy,
	KeyRound,
	Play,
	RefreshCw,
	Server,
	Smartphone,
	Square,
	Trash2,
	Unplug,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import { LinuxAgentInstallCard } from "./ui-linux-agent-install-card.tsx";
import { LinuxSshAgentRow } from "./ui-linux-ssh-agent-row.tsx";
import {
	DEVICE_SSH_AGENT_RPC,
	DEVICE_SSH_CONNECT_RPC,
	DEVICE_SSH_DISCONNECT_RPC,
	DEVICE_SSH_STATUS_RPC,
	DEVICE_SSH_WAYDROID_RPC,
} from "./manifest.ts";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type SshRpcWithSnapshot<T> = T & { readonly snapshot?: DeviceControlSnapshot };

export function DeviceHostLinuxSshSection(props: {
	readonly onSnapshotChange?: (snapshot: DeviceControlSnapshot) => void;
}) {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();

	const [status, setStatus] = useState<SshHostStatus | null>(null);
	const [loadingStatus, setLoadingStatus] = useState(false);
	const [endpoint, setEndpoint] = useState("");
	const [username, setUsername] = useState("");
	const [label, setLabel] = useState("");
	const [discoverWaydroid, setDiscoverWaydroid] = useState(true);
	const [rememberHost, setRememberHost] = useState(true);
	const [connectingBusy, setConnectingBusy] = useState(false);
	const [busyHostAction, setBusyHostAction] = useState<string | null>(null);
	const [agentStates, setAgentStates] = useState<Record<string, DeviceSshAgentManageResult>>({});

	const feedbackRef = useRef({ t, toast });
	feedbackRef.current = { t, toast };

	const loadStatus = useCallback(
		async (notifyOnError = false) => {
			setLoadingStatus(true);
			try {
				const res = await rpc.call<SshHostStatus>(DEVICE_SSH_STATUS_RPC);
				if (res !== null && typeof res === "object" && Array.isArray(res.hosts)) setStatus(res);
			} catch (error) {
				if (notifyOnError) {
					feedbackRef.current.toast.error(
						feedbackRef.current.t.t("action_failed"),
						errorMessage(error),
					);
				}
			} finally {
				setLoadingStatus(false);
			}
		},
		[rpc],
	);

	useEffect(() => {
		void loadStatus(false);
	}, [loadStatus]);

	const runHostAction = async (key: string, errKey: string, task: () => Promise<void>) => {
		setBusyHostAction(key);
		try {
			await task();
		} catch (error) {
			toast.error(t.t(errKey), errorMessage(error));
		} finally {
			setBusyHostAction(null);
		}
	};

	const copyPublicKey = async () => {
		const pub = status?.publicKey;
		if (!pub || typeof navigator === "undefined" || !navigator.clipboard) return;
		try {
			await navigator.clipboard.writeText(pub);
			toast.success(t.t("ssh_pubkey_copied"));
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		}
	};

	const handleConnect = async (overrideHost?: SshTrackedHostEntry) => {
		const ep = (overrideHost?.endpoint ?? endpoint).trim();
		const user = (overrideHost?.username ?? username).trim();
		if (ep.length === 0 || user.length === 0) return;
		setConnectingBusy(true);
		try {
			const cleanLabel = (overrideHost?.label ?? label).trim();
			const res = await rpc.call<SshRpcWithSnapshot<SshConnectResult>>(DEVICE_SSH_CONNECT_RPC, {
				discoverWaydroid: overrideHost?.discoverWaydroid ?? discoverWaydroid,
				endpoint: ep,
				...(overrideHost === undefined ? {} : { hostId: overrideHost.hostId }),
				...(cleanLabel.length > 0 ? { label: cleanLabel } : {}),
				remember: overrideHost === undefined ? rememberHost : overrideHost.saved,
				username: user,
			});
			if (res?.status !== undefined) setStatus(res.status);
			if (res?.snapshot !== undefined) props.onSnapshotChange?.(res.snapshot);
			if (res?.connected) {
				if (overrideHost === undefined) {
					setEndpoint("");
					setLabel("");
				}
				toast.success(t.t("ssh_connect_success"), res.message);
			} else {
				toast.error(t.t("ssh_connect_failed"), res?.message ?? "");
			}
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		} finally {
			setConnectingBusy(false);
		}
	};

	const handleDisconnect = (hostId: string, forget: boolean) =>
		runHostAction(`${hostId}:disconnect`, "action_failed", async () => {
			const res = await rpc.call<SshRpcWithSnapshot<SshDisconnectResult>>(
				DEVICE_SSH_DISCONNECT_RPC,
				{ forget, hostId },
			);
			if (res?.status !== undefined) setStatus(res.status);
			if (res?.snapshot !== undefined) props.onSnapshotChange?.(res.snapshot);
			toast.info(forget ? t.t("ssh_host_forgotten") : t.t("ssh_disconnect_done"), res?.message);
		});

	const handleWaydroidAction = (hostId: string, action: SshWaydroidAction) =>
		runHostAction(`${hostId}:${action}`, "action_failed", async () => {
			const res = await rpc.call<SshRpcWithSnapshot<SshWaydroidActionResult>>(
				DEVICE_SSH_WAYDROID_RPC,
				{ action, hostId },
			);
			if (res?.status !== undefined) setStatus(res.status);
			if (res?.snapshot !== undefined) props.onSnapshotChange?.(res.snapshot);
			if (res?.ok) toast.success(t.t("ssh_waydroid_action_done"), res.message);
			else toast.error(t.t("ssh_waydroid_action_failed"), res?.message ?? "");
		});

	const handleAgentAction = (host: SshTrackedHostEntry, action: DeviceSshAgentAction) =>
		runHostAction(`${host.hostId}:agent:${action}`, "ssh_agent_action_failed", async () => {
			const res = await rpc.call<SshRpcWithSnapshot<DeviceSshAgentManageResult>>(
				DEVICE_SSH_AGENT_RPC,
				{ action, targetId: host.linuxTargetId ?? `linux:${host.hostId}` },
			);
			if (res !== null && typeof res === "object") {
				setAgentStates((prev) => ({ ...prev, [host.hostId]: res }));
				if (res.snapshot !== undefined) props.onSnapshotChange?.(res.snapshot);
				if (res.ok) toast.success(t.t("ssh_agent_action_done"), res.detail ?? res.version ?? "");
				else toast.error(t.t("ssh_agent_action_failed"), res.detail ?? "");
			}
		});

	const hosts = status?.hosts ?? [];

	return (
		<PluginSection
			title={t.t("section_host_ssh")}
			actions={
				<Button
					disabled={loadingStatus}
					size="sm"
					variant="ghost"
					onClick={() => void loadStatus(true)}
				>
					<RefreshCw className={`size-3.5 ${loadingStatus ? "animate-spin" : ""}`} />
					{t.t("ssh_refresh_status")}
				</Button>
			}
		>
			<div className="space-y-4">
				<p className="text-xs text-muted-foreground">{t.t("host_ssh_description")}</p>

				{status && !status.enabled ? (
					<Alert tone="warning">{t.t("ssh_disabled_notice")}</Alert>
				) : status && !status.available ? (
					<Alert tone="warning">
						<div className="space-y-1 text-xs">
							<div className="font-medium">{t.t("ssh_binary_missing")}</div>
							{status.error ? (
								<div className="font-mono text-[11px] opacity-80">{status.error}</div>
							) : null}
						</div>
					</Alert>
				) : status ? (
					<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
						<span className="inline-flex items-center gap-1 rounded bg-primary/10 px-2 py-0.5 font-medium text-primary">
							<Server className="size-3" />
							{status.sshVersion ?? "OpenSSH"} · {t.t("adb_ready")}
						</span>
						<span className="rounded bg-muted px-2 py-0.5 font-mono text-[11px]">
							{t.t(
								status.allowRemoteShell ? "ssh_shell_enabled_badge" : "ssh_shell_disabled_badge",
							)}
						</span>
					</div>
				) : null}

				{status?.publicKey ? (
					<div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<div className="flex items-center gap-1.5 text-xs font-medium">
								<KeyRound className="size-3.5 text-primary" />
								{t.t("ssh_pubkey_title")}
							</div>
							<Button size="sm" variant="secondary" onClick={() => void copyPublicKey()}>
								<Copy className="size-3.5" />
								{t.t("ssh_copy_pubkey")}
							</Button>
						</div>
						<p className="text-[11px] text-muted-foreground">{t.t("ssh_pubkey_hint")}</p>
						<code className="block break-all rounded bg-background/80 p-2 font-mono text-[11px]">
							{status.publicKey}
						</code>
					</div>
				) : null}

				<LinuxAgentInstallCard enabled={status?.enabled !== false} />

				<div className="space-y-2.5 rounded-lg border border-border/70 p-3">
					<div>
						<div className="text-xs font-medium">{t.t("ssh_connect_card_title")}</div>
						<p className="text-[11px] text-muted-foreground">{t.t("ssh_connect_card_hint")}</p>
					</div>
					<div className="grid gap-2 sm:grid-cols-3">
						<Input
							placeholder={t.t("ssh_endpoint_placeholder")}
							value={endpoint}
							onChange={setEndpoint}
						/>
						<Input
							placeholder={t.t("ssh_username_placeholder")}
							value={username}
							onChange={setUsername}
						/>
						<Input placeholder={t.t("ssh_label_placeholder")} value={label} onChange={setLabel} />
					</div>
					<div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
						<div className="flex flex-wrap items-center gap-4">
							<label className="flex items-center gap-2 text-xs text-muted-foreground">
								<Switch checked={discoverWaydroid} onCheckedChange={setDiscoverWaydroid} />
								<span>{t.t("ssh_discover_waydroid_toggle")}</span>
							</label>
							<label className="flex items-center gap-2 text-xs text-muted-foreground">
								<Switch checked={rememberHost} onCheckedChange={setRememberHost} />
								<span>{t.t("adb_remember_toggle")}</span>
							</label>
						</div>
						<Button
							disabled={
								connectingBusy ||
								endpoint.trim().length === 0 ||
								username.trim().length === 0 ||
								status?.available === false
							}
							size="sm"
							onClick={() => void handleConnect()}
						>
							<Server className="size-3.5" />
							{t.t("ssh_connect_button")}
						</Button>
					</div>
				</div>

				{hosts.length > 0 ? (
					<div className="space-y-2">
						<div className="text-xs font-medium">{t.t("ssh_hosts_list_title")}</div>
						<div className="space-y-2">
							{hosts.map((host) => {
								const rowBusy = busyHostAction?.startsWith(`${host.hostId}:`) === true;
								const agent = agentStates[host.hostId];
								return (
									<div
										key={host.hostId}
										className="space-y-2 rounded-lg border border-border/70 px-3 py-2.5 text-xs"
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div className="space-y-0.5">
												<div className="flex flex-wrap items-center gap-1.5">
													<span className="font-medium">{host.label ?? host.hostId}</span>
													<code className="font-mono text-[11px] text-muted-foreground">
														({host.username}@{host.endpoint})
													</code>
													<span
														className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${host.connected ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground"}`}
													>
														{host.state}
													</span>
													{host.desktopSession ? (
														<span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]">
															{host.desktopSession}
															{host.desktopDisplay ? `:${host.desktopDisplay}` : ""}
														</span>
													) : null}
													{host.waydroid?.available ? (
														<span className="inline-flex items-center gap-1 rounded bg-primary/10 px-1.5 py-0.5 font-mono text-[10px] text-primary">
															<Smartphone className="size-2.5" />
															Waydroid:{host.waydroid.sessionState}
															{host.waydroid.containerIp ? ` (${host.waydroid.containerIp})` : ""}
														</span>
													) : null}
												</div>
												{host.lastError ? (
													<div className="text-[11px] text-destructive">{host.lastError}</div>
												) : null}
											</div>
											<div className="flex flex-wrap items-center gap-1.5">
												{host.connected && host.waydroid?.available ? (
													<Button
														disabled={rowBusy}
														size="sm"
														variant={
															host.waydroid.sessionState === "running" ? "ghost" : "secondary"
														}
														onClick={() =>
															void handleWaydroidAction(
																host.hostId,
																host.waydroid?.sessionState === "running"
																	? "stop_session"
																	: "start_headless",
															)
														}
													>
														{host.waydroid.sessionState === "running" ? (
															<Square className="size-3" />
														) : (
															<Play className="size-3" />
														)}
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
														size="sm"
														variant="ghost"
														onClick={() => void handleDisconnect(host.hostId, false)}
													>
														<Unplug className="size-3.5" />
														{t.t("adb_disconnect_button")}
													</Button>
												) : (
													<Button
														disabled={connectingBusy || rowBusy}
														size="sm"
														variant="secondary"
														onClick={() => void handleConnect(host)}
													>
														<RefreshCw className="size-3" />
														{t.t("adb_reconnect_button")}
													</Button>
												)}
												{host.saved ? (
													<Button
														disabled={rowBusy}
														size="sm"
														variant="ghost"
														onClick={() => void handleDisconnect(host.hostId, true)}
													>
														<Trash2 className="size-3.5" />
														{t.t("adb_forget_button")}
													</Button>
												) : null}
											</div>
										</div>
										{host.connected ? (
											<LinuxSshAgentRow
												agent={agent}
												busy={rowBusy}
												onAction={(action) => void handleAgentAction(host, action)}
											/>
										) : null}
									</div>
								);
							})}
						</div>
					</div>
				) : null}
			</div>
		</PluginSection>
	);
}
