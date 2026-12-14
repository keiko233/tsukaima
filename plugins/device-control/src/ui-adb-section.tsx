"use client";

import type {
	AdbConnectResult,
	AdbDisconnectResult,
	AdbHostStatus,
	AdbPairResult,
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
import { Link2, Radar, RefreshCw, Smartphone, Trash2, Unplug, Wifi } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import {
	DEVICE_ADB_CONNECT_RPC,
	DEVICE_ADB_DISCONNECT_RPC,
	DEVICE_ADB_PAIR_RPC,
	DEVICE_ADB_STATUS_RPC,
} from "./manifest.ts";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

type AdbRpcWithSnapshot<T> = T & { readonly snapshot?: DeviceControlSnapshot };

export function DeviceHostAdbSection(props: {
	readonly onSnapshotChange?: (snapshot: DeviceControlSnapshot) => void;
}) {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();

	const [status, setStatus] = useState<AdbHostStatus | null>(null);
	const [loadingStatus, setLoadingStatus] = useState(false);

	const [pairEndpoint, setPairEndpoint] = useState("");
	const [pairingCode, setPairingCode] = useState("");
	const [pairConnectEndpoint, setPairConnectEndpoint] = useState("");
	const [pairingBusy, setPairingBusy] = useState(false);

	const [connectEndpoint, setConnectEndpoint] = useState("");
	const [connectLabel, setConnectLabel] = useState("");
	const [rememberEndpoint, setRememberEndpoint] = useState(true);
	const [connectingBusy, setConnectingBusy] = useState(false);

	const feedbackRef = useRef({ t, toast });
	feedbackRef.current = { t, toast };
	const loadStatus = useCallback(
		async (notifyOnError = false) => {
			setLoadingStatus(true);
			try {
				const res = await rpc.call<AdbHostStatus>(DEVICE_ADB_STATUS_RPC);
				if (res !== null && typeof res === "object" && Array.isArray(res.devices)) {
					setStatus(res);
				}
			} catch (error) {
				if (notifyOnError) {
					feedbackRef.current.toast.error(feedbackRef.current.t.t("action_failed"), errorMessage(error));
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

	const handlePair = async () => {
		const ep = pairEndpoint.trim();
		const code = pairingCode.trim();
		if (ep.length === 0 || code.length === 0) return;
		setPairingBusy(true);
		try {
			const optionalConnect = pairConnectEndpoint.trim();
			const res = await rpc.call<AdbRpcWithSnapshot<AdbPairResult>>(DEVICE_ADB_PAIR_RPC, {
				...(optionalConnect.length > 0 ? { connectEndpoint: optionalConnect } : {}),
				endpoint: ep,
				...(connectLabel.trim().length > 0 ? { label: connectLabel.trim() } : {}),
				pairingCode: code,
				remember: rememberEndpoint,
			});
			if (res?.status !== undefined) setStatus(res.status);
			if (res?.snapshot !== undefined) props.onSnapshotChange?.(res.snapshot);
			if (res?.paired) {
				setPairingCode("");
				toast.success(t.t("adb_pair_success"), res.connectMessage ?? res.message);
			} else {
				toast.error(t.t("adb_pair_failed"), res?.message ?? "");
			}
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		} finally {
			setPairingBusy(false);
		}
	};

	const handleConnect = async (overrideEndpoint?: string, overrideLabel?: string) => {
		const ep = (overrideEndpoint ?? connectEndpoint).trim();
		if (ep.length === 0) return;
		setConnectingBusy(true);
		try {
			const label = (overrideLabel ?? connectLabel).trim();
			const res = await rpc.call<AdbRpcWithSnapshot<AdbConnectResult>>(DEVICE_ADB_CONNECT_RPC, {
				endpoint: ep,
				...(label.length > 0 ? { label } : {}),
				remember: rememberEndpoint,
			});
			if (res?.status !== undefined) setStatus(res.status);
			if (res?.snapshot !== undefined) props.onSnapshotChange?.(res.snapshot);
			if (res?.connected) {
				if (overrideEndpoint === undefined) {
					setConnectEndpoint("");
					setConnectLabel("");
				}
				toast.success(t.t("adb_connect_success"), res.message);
			} else {
				toast.error(t.t("adb_connect_failed"), res?.message ?? "");
			}
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		} finally {
			setConnectingBusy(false);
		}
	};

	const handleDisconnect = async (endpoint: string, forget: boolean) => {
		try {
			const res = await rpc.call<AdbRpcWithSnapshot<AdbDisconnectResult>>(
				DEVICE_ADB_DISCONNECT_RPC,
				{ endpoint, forget },
			);
			if (res?.status !== undefined) setStatus(res.status);
			if (res?.snapshot !== undefined) props.onSnapshotChange?.(res.snapshot);
			toast.info(forget ? t.t("adb_endpoint_forgotten") : t.t("adb_disconnect_done"));
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		}
	};

	const mdnsServices = status?.mdnsServices ?? [];
	const liveDevices = status?.devices ?? [];
	const savedByEndpoint = new Map((status?.savedEndpoints ?? []).map((s) => [s.endpoint, s]));
	const disconnectedSaved = (status?.savedEndpoints ?? []).filter(
		(saved) => !liveDevices.some((dev) => dev.serial === saved.endpoint),
	);

	return (
		<PluginSection title={t.t("section_host_adb")}>
			<div className="space-y-4">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<p className="text-xs text-muted-foreground">{t.t("host_adb_description")}</p>
					<Button
						disabled={loadingStatus}
						size="sm"
						variant="ghost"
						onClick={() => void loadStatus(true)}
					>
						<RefreshCw className="size-3.5" />
						{t.t("adb_scan_refresh")}
					</Button>
				</div>

				{status !== null ? (
					status.enabled ? (
						status.available ? (
							<div className="flex flex-wrap items-center gap-2 rounded-md bg-muted/40 px-3 py-2 text-xs">
								<Smartphone className="size-3.5 text-primary" />
								<span className="font-medium">
									ADB {status.adbVersion ?? t.t("adb_ready")}
								</span>
								<span className="text-muted-foreground">·</span>
								<span className="text-muted-foreground">
									{status.keyPersisted
										? t.t("adb_key_persisted")
										: t.t("adb_key_pending")}
								</span>
								<code className="font-mono text-[11px] text-muted-foreground">
									({status.keyDir})
								</code>
							</div>
						) : (
							<Alert tone="warning">
								<span className="text-xs">
									{t.t("adb_binary_missing")}
									{status.error ? ` (${status.error})` : ""}
								</span>
							</Alert>
						)
					) : (
						<Alert tone="warning">
							<span className="text-xs">{t.t("adb_disabled_notice")}</span>
						</Alert>
					)
				) : null}

				{mdnsServices.length > 0 ? (
					<div className="space-y-1.5 rounded-lg border border-border/60 p-3">
						<div className="flex items-center gap-1.5 text-xs font-medium">
							<Radar className="size-3.5 text-primary" />
							{t.t("adb_mdns_discovered")}
						</div>
						<div className="space-y-1.5">
							{mdnsServices.map((svc) => (
								<div
									key={`${svc.kind}:${svc.endpoint}`}
									className="flex flex-wrap items-center justify-between gap-2 rounded bg-muted/40 px-2.5 py-1.5 text-xs"
								>
									<div>
										<span className="font-medium">{svc.serviceName}</span>{" "}
										<code className="font-mono text-[11px] text-muted-foreground">
											({svc.endpoint} ·{" "}
											{svc.kind === "pairing"
												? t.t("adb_mdns_kind_pair")
												: t.t("adb_mdns_kind_connect")}
											)
										</code>
									</div>
									{svc.kind === "pairing" ? (
										<Button
											size="sm"
											variant="ghost"
											onClick={() => setPairEndpoint(svc.endpoint)}
										>
											<Wifi className="size-3.5" />
											{t.t("adb_use_pair_port")}
										</Button>
									) : (
										<Button
											disabled={connectingBusy}
											size="sm"
											variant="ghost"
											onClick={() => void handleConnect(svc.endpoint, svc.serviceName)}
										>
											<Link2 className="size-3.5" />
											{t.t("adb_connect_button")}
										</Button>
									)}
								</div>
							))}
						</div>
					</div>
				) : null}

				<div className="grid gap-3 md:grid-cols-2">
					<div className="space-y-2.5 rounded-lg border border-border/60 p-3">
						<div className="text-xs font-medium">{t.t("adb_pair_card_title")}</div>
						<p className="text-[11px] text-muted-foreground">{t.t("adb_pair_card_hint")}</p>
						<div className="space-y-2">
							<Input
								className="text-xs"
								placeholder={t.t("adb_pair_endpoint_placeholder")}
								value={pairEndpoint}
								onChange={setPairEndpoint}
							/>
							<Input
								className="text-xs"
								placeholder={t.t("adb_pair_code_placeholder")}
								value={pairingCode}
								onChange={setPairingCode}
							/>
							<Input
								className="text-xs"
								placeholder={t.t("adb_pair_connect_optional_placeholder")}
								value={pairConnectEndpoint}
								onChange={setPairConnectEndpoint}
							/>
							<Button
								disabled={
									pairingBusy ||
									pairEndpoint.trim().length === 0 ||
									pairingCode.trim().length === 0
								}
								size="sm"
								onClick={() => void handlePair()}
							>
								<Wifi className="size-3.5" />
								{t.t("adb_pair_button")}
							</Button>
						</div>
					</div>

					<div className="space-y-2.5 rounded-lg border border-border/60 p-3">
						<div className="text-xs font-medium">{t.t("adb_connect_card_title")}</div>
						<p className="text-[11px] text-muted-foreground">{t.t("adb_connect_card_hint")}</p>
						<div className="space-y-2">
							<Input
								className="text-xs"
								placeholder={t.t("adb_connect_endpoint_placeholder")}
								value={connectEndpoint}
								onChange={setConnectEndpoint}
							/>
							<Input
								className="text-xs"
								placeholder={t.t("adb_connect_label_placeholder")}
								value={connectLabel}
								onChange={setConnectLabel}
							/>
							<div className="flex items-center justify-between gap-2 py-0.5 text-xs">
								<span className="text-muted-foreground">{t.t("adb_remember_toggle")}</span>
								<Switch
									aria-label={t.t("adb_remember_toggle")}
									checked={rememberEndpoint}
									onCheckedChange={(checked) => setRememberEndpoint(Boolean(checked))}
								/>
							</div>
							<Button
								disabled={connectingBusy || connectEndpoint.trim().length === 0}
								size="sm"
								onClick={() => void handleConnect()}
							>
								<Link2 className="size-3.5" />
								{t.t("adb_connect_button")}
							</Button>
						</div>
					</div>
				</div>

				{liveDevices.length > 0 || disconnectedSaved.length > 0 ? (
					<div className="space-y-1.5">
						<div className="text-xs font-medium">{t.t("adb_devices_list_title")}</div>
						{liveDevices.map((dev) => {
							const saved = savedByEndpoint.get(dev.serial);
							const isTcpEndpoint = dev.serial.includes(":");
							return (
								<div
									key={dev.serial}
									className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/60 px-2.5 py-1.5 text-xs"
								>
									<div className="space-y-0.5">
										<div>
											<span className="font-medium">
												{saved?.label ?? dev.model ?? dev.serial}
											</span>{" "}
											<code className="font-mono text-[11px] text-muted-foreground">
												({dev.serial} · {dev.state}
												{saved ? ` · ${t.t("adb_auto_reconnect_badge")}` : ""})
											</code>
										</div>
										{dev.state === "unauthorized" ? (
											<div className="text-[11px] text-amber-600 dark:text-amber-400">
												{t.t("adb_unauthorized_hint")}
											</div>
										) : null}
									</div>
									<div className="flex flex-wrap items-center gap-1">
										{dev.state !== "device" && isTcpEndpoint ? (
											<Button
												disabled={connectingBusy}
												size="sm"
												variant="ghost"
												onClick={() => void handleConnect(dev.serial, saved?.label)}
											>
												<RefreshCw className="size-3.5" />
												{t.t("adb_reconnect_button")}
											</Button>
										) : null}
										{isTcpEndpoint ? (
											<Button
												size="sm"
												variant="ghost"
												onClick={() => void handleDisconnect(dev.serial, false)}
											>
												<Unplug className="size-3.5" />
												{t.t("adb_disconnect_button")}
											</Button>
										) : null}
										{saved ? (
											<Button
												size="sm"
												variant="ghost"
												onClick={() => void handleDisconnect(dev.serial, true)}
											>
												<Trash2 className="size-3.5" />
												{t.t("adb_forget_button")}
											</Button>
										) : null}
									</div>
								</div>
							);
						})}

						{disconnectedSaved.map((saved) => (
							<div
								key={saved.endpoint}
								className="flex flex-wrap items-center justify-between gap-2 rounded border border-dashed border-border/60 px-2.5 py-1.5 text-xs"
							>
								<div className="space-y-0.5">
									<div>
										<span className="font-medium">{saved.label ?? saved.endpoint}</span>{" "}
										<code className="font-mono text-[11px] text-muted-foreground">
											({saved.endpoint} · {t.t("adb_saved_offline")})
										</code>
									</div>
									{saved.lastError ? (
										<div className="text-[11px] text-muted-foreground">
											{saved.lastError}
										</div>
									) : null}
								</div>
								<div className="flex flex-wrap items-center gap-1">
									<Button
										disabled={connectingBusy}
										size="sm"
										variant="ghost"
										onClick={() => void handleConnect(saved.endpoint, saved.label)}
									>
										<RefreshCw className="size-3.5" />
										{t.t("adb_reconnect_button")}
									</Button>
									<Button
										size="sm"
										variant="ghost"
										onClick={() => void handleDisconnect(saved.endpoint, true)}
									>
										<Trash2 className="size-3.5" />
										{t.t("adb_forget_button")}
									</Button>
								</div>
							</div>
						))}
					</div>
				) : null}
			</div>
		</PluginSection>
	);
}
