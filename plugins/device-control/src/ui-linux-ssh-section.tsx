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
	Banner,
	Button,
	CodeBlock,
	Field,
	Input,
	PreferenceRow,
	SettingsGroup,
	StatusBadge,
	Switch,
	Tag,
	usePluginConnection,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Copy, KeyRound, RefreshCw, Server } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import { errorMessage } from "./ui-device-data.ts";
import { publishDeviceMetadata } from "./ui-device-hooks.tsx";
import { LinuxAgentInstallCard } from "./ui-linux-agent-install-card.tsx";
import { LinuxSshHostsList } from "./ui-linux-ssh-hosts-list.tsx";
import {
	DEVICE_SSH_AGENT_RPC,
	DEVICE_SSH_CONNECT_RPC,
	DEVICE_SSH_DISCONNECT_RPC,
	DEVICE_SSH_STATUS_RPC,
	DEVICE_SSH_WAYDROID_RPC,
} from "./manifest.ts";

type SshRpcWithSnapshot<T> = T & { readonly snapshot?: DeviceControlSnapshot };

export function DeviceHostLinuxSshSection(props: {
	readonly onSnapshotChange?: (snapshot: DeviceControlSnapshot) => void;
}) {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const disconnected = usePluginConnection()?.disconnected === true;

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
				if (res !== null && typeof res === "object" && Array.isArray(res.hosts)) {
					setStatus(res);
					publishDeviceMetadata({ sshStatus: res });
				}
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
			if (res?.status !== undefined) {
			setStatus(res.status);
			publishDeviceMetadata({ sshStatus: res.status });
		}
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

	const executeDisconnect = async (hostId: string, forget: boolean) => {
		const res = await rpc.call<SshRpcWithSnapshot<SshDisconnectResult>>(
			DEVICE_SSH_DISCONNECT_RPC,
			{ forget, hostId },
		);
		if (res?.status !== undefined) {
			setStatus(res.status);
			publishDeviceMetadata({ sshStatus: res.status });
		}
		if (res?.snapshot !== undefined) props.onSnapshotChange?.(res.snapshot);
		toast.info(forget ? t.t("ssh_host_forgotten") : t.t("ssh_disconnect_done"), res?.message);
	};

	const handleWaydroidAction = (hostId: string, action: SshWaydroidAction) =>
		runHostAction(`${hostId}:${action}`, "action_failed", async () => {
			const res = await rpc.call<SshRpcWithSnapshot<SshWaydroidActionResult>>(
				DEVICE_SSH_WAYDROID_RPC,
				{ action, hostId },
			);
			if (res?.status !== undefined) {
			setStatus(res.status);
			publishDeviceMetadata({ sshStatus: res.status });
		}
			if (res?.snapshot !== undefined) props.onSnapshotChange?.(res.snapshot);
			if (res?.ok) toast.success(t.t("ssh_waydroid_action_done"), res.message);
			else toast.error(t.t("ssh_waydroid_action_failed"), res?.message ?? "");
		});

	const executeAgentAction = async (host: SshTrackedHostEntry, action: DeviceSshAgentAction) => {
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
	};

	const hosts = status?.hosts ?? [];

	return (
		<div className="flex flex-col gap-5">
			<SettingsGroup
				actions={
					<Button
						disabled={loadingStatus}
						leadingIcon={<RefreshCw />}
						loading={loadingStatus}
						size="sm"
						variant="secondary"
						onClick={() => void loadStatus(true)}
					>
						{t.t("ssh_refresh_status")}
					</Button>
				}
				description={t.t("host_ssh_description")}
				title={t.t("section_host_ssh")}
			>
				{status && !status.enabled ? (
					<div className="p-4">
						<Banner title={t.t("ssh_disabled_notice")} tone="warning" />
					</div>
				) : status && !status.available ? (
					<div className="p-4">
						<Banner title={t.t("ssh_binary_missing")} tone="warning">
							{status.error ? <span className="font-mono text-xs">{status.error}</span> : null}
						</Banner>
					</div>
				) : status ? (
					<div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3 text-sm">
						<Server aria-hidden="true" className="size-4 text-accent-ink" />
						<StatusBadge label={`${status.sshVersion ?? "OpenSSH"} · ${t.t("adb_ready")}`} state="on" />
						<Tag mono>
							{t.t(
								status.allowRemoteShell ? "ssh_shell_enabled_badge" : "ssh_shell_disabled_badge",
							)}
						</Tag>
					</div>
				) : null}

				{status?.publicKey ? (
					<div className="flex flex-col gap-2 border-b border-border p-4">
						<div className="flex flex-wrap items-center justify-between gap-2">
							<span className="inline-flex items-center gap-1.5 text-sm font-medium text-ink">
								<KeyRound aria-hidden="true" className="size-4 text-accent-ink" />
								{t.t("ssh_pubkey_title")}
							</span>
							<Button
								leadingIcon={<Copy />}
								size="sm"
								variant="secondary"
								onClick={() => void copyPublicKey()}
							>
								{t.t("ssh_copy_pubkey")}
							</Button>
						</div>
						<p className="text-xs text-muted-foreground">{t.t("ssh_pubkey_hint")}</p>
						<CodeBlock>{status.publicKey}</CodeBlock>
					</div>
				) : null}

				<div className="flex flex-col gap-3 p-4">
					<div>
						<div className="text-sm font-semibold text-ink">{t.t("ssh_connect_card_title")}</div>
						<p className="mt-1 text-xs text-muted-foreground">{t.t("ssh_connect_card_hint")}</p>
					</div>
					<div className="grid gap-3 sm:grid-cols-3">
						<Field label={t.t("ssh_field_endpoint")}>
							<Input
								placeholder={t.t("ssh_endpoint_placeholder")}
								value={endpoint}
								onValueChange={setEndpoint}
							/>
						</Field>
						<Field label={t.t("ssh_field_username")}>
							<Input
								placeholder={t.t("ssh_username_placeholder")}
								value={username}
								onValueChange={setUsername}
							/>
						</Field>
						<Field label={t.t("ssh_field_label")}>
							<Input
								placeholder={t.t("ssh_label_placeholder")}
								value={label}
								onValueChange={setLabel}
							/>
						</Field>
					</div>
				</div>

				<PreferenceRow label={t.t("ssh_discover_waydroid_toggle")}>
					<Switch
						aria-label={t.t("ssh_discover_waydroid_toggle")}
						checked={discoverWaydroid}
						onCheckedChange={setDiscoverWaydroid}
					/>
				</PreferenceRow>
				<PreferenceRow label={t.t("adb_remember_toggle")}>
					<Switch
						aria-label={t.t("adb_remember_toggle")}
						checked={rememberHost}
						onCheckedChange={setRememberHost}
					/>
				</PreferenceRow>
				<div className="flex justify-end px-4 py-3">
					<Button
						disabled={
							disconnected ||
							connectingBusy ||
							endpoint.trim().length === 0 ||
							username.trim().length === 0 ||
							status?.available === false
						}
						leadingIcon={<Server />}
						loading={connectingBusy}
						size="md"
						variant="primary"
						onClick={() => void handleConnect()}
					>
						{t.t("ssh_connect_button")}
					</Button>
				</div>
			</SettingsGroup>

			<LinuxAgentInstallCard enabled={status?.enabled !== false && !disconnected} />

			<LinuxSshHostsList
				agentStates={agentStates}
				busyHostAction={busyHostAction}
				connectingBusy={connectingBusy || disconnected}
				hosts={hosts}
				onAgentAction={executeAgentAction}
				onDisconnect={executeDisconnect}
				onReconnect={(host) => void handleConnect(host)}
				onRunHostAction={(key, errKey, task) => void runHostAction(key, errKey, task)}
				onWaydroidAction={(hostId, action) => void handleWaydroidAction(hostId, action)}
			/>
		</div>
	);
}
