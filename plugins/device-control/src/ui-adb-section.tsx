"use client";

import type {
	AdbConnectResult,
	AdbDisconnectResult,
	AdbHostStatus,
	AdbPairResult,
} from "@tsukaima/contracts";
import {
	Banner,
	Button,
	Field,
	Input,
	SettingsGroup,
	StatusBadge,
	Switch,
	Tag,
	usePluginConnection,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Link2, Radar, RefreshCw, Smartphone, Wifi } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import {
	DEVICE_ADB_CONNECT_RPC,
	DEVICE_ADB_DISCONNECT_RPC,
	DEVICE_ADB_PAIR_RPC,
	DEVICE_ADB_STATUS_RPC,
} from "./manifest.ts";
import { AdbDevicesList } from "./ui-adb-devices-list.tsx";
import { errorMessage } from "./ui-device-data.ts";
import { publishDeviceMetadata } from "./ui-device-hooks.tsx";

type AdbRpcWithSnapshot<T> = T & { readonly snapshot?: DeviceControlSnapshot };

export function DeviceHostAdbSection(props: {
	readonly onSnapshotChange?: (snapshot: DeviceControlSnapshot) => void;
}) {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const disconnected = usePluginConnection()?.disconnected === true;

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
					publishDeviceMetadata({ adbStatus: res });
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
			if (res?.status !== undefined) {
			setStatus(res.status);
			publishDeviceMetadata({ adbStatus: res.status });
		}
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
			if (res?.status !== undefined) {
			setStatus(res.status);
			publishDeviceMetadata({ adbStatus: res.status });
		}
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
		const res = await rpc.call<AdbRpcWithSnapshot<AdbDisconnectResult>>(
			DEVICE_ADB_DISCONNECT_RPC,
			{ endpoint, forget },
		);
		if (res?.status !== undefined) {
			setStatus(res.status);
			publishDeviceMetadata({ adbStatus: res.status });
		}
		if (res?.snapshot !== undefined) props.onSnapshotChange?.(res.snapshot);
		toast.info(forget ? t.t("adb_endpoint_forgotten") : t.t("adb_disconnect_done"));
	};

	const mdnsServices = status?.mdnsServices ?? [];

	return (
		<div className="flex flex-col gap-5">
			<SettingsGroup
				actions={
					<Button
						disabled={loadingStatus}
						leadingIcon={<RefreshCw />}
						size="sm"
						variant="secondary"
						onClick={() => void loadStatus(true)}
					>
						{t.t("adb_scan_refresh")}
					</Button>
				}
				description={t.t("host_adb_description")}
				title={t.t("section_host_adb")}
			>
				{status !== null ? (
					status.enabled ? (
						status.available ? (
							<div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3 text-sm">
								<Smartphone aria-hidden="true" className="size-4 text-accent-ink" />
								<StatusBadge label={`ADB ${status.adbVersion ?? t.t("adb_ready")}`} state="on" />
								<span className="text-xs text-muted-foreground">
									{status.keyPersisted ? t.t("adb_key_persisted") : t.t("adb_key_pending")}
								</span>
								<Tag mono>{status.keyDir}</Tag>
							</div>
						) : (
							<div className="p-4">
								<Banner
									title={t.t("adb_binary_missing")}
									tone="warning"
								>
									{status.error ? <span className="font-mono text-xs">{status.error}</span> : null}
								</Banner>
							</div>
						)
					) : (
						<div className="p-4">
							<Banner title={t.t("adb_disabled_notice")} tone="warning" />
						</div>
					)
				) : null}

				{mdnsServices.length > 0 ? (
					<div className="border-b border-border px-4 py-3">
						<div className="mb-2 flex items-center gap-1.5 text-sm font-medium text-ink">
							<Radar aria-hidden="true" className="size-4 text-accent-ink" />
							{t.t("adb_mdns_discovered")}
						</div>
						<div className="divide-y divide-border">
							{mdnsServices.map((svc) => (
								<div
									key={`${svc.kind}:${svc.endpoint}`}
									className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
								>
									<div className="min-w-0">
										<span className="font-medium text-ink">{svc.serviceName}</span>{" "}
										<span className="font-mono text-xs text-muted-foreground">
											{svc.endpoint} ·{" "}
											{svc.kind === "pairing"
												? t.t("adb_mdns_kind_pair")
												: t.t("adb_mdns_kind_connect")}
										</span>
									</div>
									{svc.kind === "pairing" ? (
										<Button
											leadingIcon={<Wifi />}
											size="sm"
											variant="secondary"
											onClick={() => setPairEndpoint(svc.endpoint)}
										>
											{t.t("adb_use_pair_port")}
										</Button>
									) : (
										<Button
											disabled={connectingBusy}
											leadingIcon={<Link2 />}
											size="sm"
											variant="secondary"
											onClick={() => void handleConnect(svc.endpoint, svc.serviceName)}
										>
											{t.t("adb_connect_button")}
										</Button>
									)}
								</div>
							))}
						</div>
					</div>
				) : null}

				<div className="grid divide-y divide-border md:grid-cols-2 md:divide-x md:divide-y-0">
					<div className="flex flex-col gap-3 p-4">
						<div>
							<div className="text-sm font-semibold text-ink">{t.t("adb_pair_card_title")}</div>
							<p className="mt-1 text-xs text-muted-foreground">{t.t("adb_pair_card_hint")}</p>
						</div>
						<Field label={t.t("adb_field_pair_endpoint")}>
							<Input
								placeholder={t.t("adb_pair_endpoint_placeholder")}
								value={pairEndpoint}
								onValueChange={setPairEndpoint}
							/>
						</Field>
						<Field label={t.t("adb_field_pair_code")}>
							<Input
								placeholder={t.t("adb_pair_code_placeholder")}
								value={pairingCode}
								onValueChange={setPairingCode}
							/>
						</Field>
						<Field label={t.t("adb_field_pair_connect")}>
							<Input
								placeholder={t.t("adb_pair_connect_optional_placeholder")}
								value={pairConnectEndpoint}
								onValueChange={setPairConnectEndpoint}
							/>
						</Field>
						<div className="pt-1">
							<Button
								disabled={
									disconnected ||
									pairingBusy ||
									pairEndpoint.trim().length === 0 ||
									pairingCode.trim().length === 0
								}
								leadingIcon={<Wifi />}
								loading={pairingBusy}
								size="md"
								variant="primary"
								onClick={() => void handlePair()}
							>
								{t.t("adb_pair_button")}
							</Button>
						</div>
					</div>

					<div className="flex flex-col gap-3 p-4">
						<div>
							<div className="text-sm font-semibold text-ink">{t.t("adb_connect_card_title")}</div>
							<p className="mt-1 text-xs text-muted-foreground">{t.t("adb_connect_card_hint")}</p>
						</div>
						<Field label={t.t("adb_field_connect_endpoint")}>
							<Input
								placeholder={t.t("adb_connect_endpoint_placeholder")}
								value={connectEndpoint}
								onValueChange={setConnectEndpoint}
							/>
						</Field>
						<Field label={t.t("adb_field_connect_label")}>
							<Input
								placeholder={t.t("adb_connect_label_placeholder")}
								value={connectLabel}
								onValueChange={setConnectLabel}
							/>
						</Field>
						<div className="flex items-center justify-between gap-3 py-1">
							<span className="text-sm font-medium text-ink">{t.t("adb_remember_toggle")}</span>
							<Switch
								aria-label={t.t("adb_remember_toggle")}
								checked={rememberEndpoint}
								onCheckedChange={(checked) => setRememberEndpoint(Boolean(checked))}
							/>
						</div>
						<div className="pt-1">
							<Button
								disabled={disconnected || connectingBusy || connectEndpoint.trim().length === 0}
								leadingIcon={<Link2 />}
								loading={connectingBusy}
								size="md"
								variant="primary"
								onClick={() => void handleConnect()}
							>
								{t.t("adb_connect_button")}
							</Button>
						</div>
					</div>
				</div>
			</SettingsGroup>

			{status !== null ? (
				<AdbDevicesList
					connectingBusy={connectingBusy || disconnected}
					status={status}
					onConnect={handleConnect}
					onDisconnect={handleDisconnect}
				/>
			) : null}
		</div>
	);
}
