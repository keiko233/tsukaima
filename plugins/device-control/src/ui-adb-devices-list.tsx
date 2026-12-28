"use client";

import type { AdbHostStatus } from "@tsukaima/contracts";
import {
	Button,
	ConfirmDialog,
	SettingsGroup,
	StatusBadge,
	Tag,
	usePluginConnection,
	usePluginI18n,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { RefreshCw, Trash2, Unplug } from "lucide-react";
import { useState } from "react";
import { errorMessage } from "./ui-device-data.ts";

export function AdbDevicesList(props: {
	readonly connectingBusy: boolean;
	readonly onConnect: (endpoint: string, label?: string) => Promise<void>;
	readonly onDisconnect: (endpoint: string, forget: boolean) => Promise<void>;
	readonly status: AdbHostStatus;
}) {
	const t = usePluginI18n();
	const toast = usePluginToast();
	const disconnected = usePluginConnection()?.disconnected === true;
	const { connectingBusy, onConnect, onDisconnect, status } = props;
	const [forgetTarget, setForgetTarget] = useState<{
		readonly endpoint: string;
		readonly label: string;
	} | null>(null);

	const liveDevices = status.devices;
	const savedByEndpoint = new Map(status.savedEndpoints.map((s) => [s.endpoint, s]));
	const disconnectedSaved = status.savedEndpoints.filter(
		(saved) => !liveDevices.some((dev) => dev.serial === saved.endpoint),
	);

	if (liveDevices.length === 0 && disconnectedSaved.length === 0) return null;

	return (
		<>
			<SettingsGroup title={t.t("adb_devices_list_title")}>
				<div className="divide-y divide-border">
					{liveDevices.map((dev) => {
						const saved = savedByEndpoint.get(dev.serial);
						const isTcpEndpoint = dev.serial.includes(":");
						const displayName = saved?.label ?? dev.model ?? dev.serial;
						return (
							<div
								key={dev.serial}
								className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm"
							>
								<div className="flex flex-col gap-0.5">
									<div className="flex flex-wrap items-center gap-2">
										<span className="font-medium text-ink">{displayName}</span>
										<Tag mono>{dev.serial}</Tag>
										<StatusBadge
											label={dev.state}
											state={dev.state === "device" ? "on" : "wait"}
										/>
										{saved ? <Tag>{t.t("adb_auto_reconnect_badge")}</Tag> : null}
									</div>
									{dev.state === "unauthorized" ? (
										<div className="text-xs text-warning">{t.t("adb_unauthorized_hint")}</div>
									) : null}
								</div>
								<div className="flex flex-wrap items-center gap-1.5">
									{dev.state !== "device" && isTcpEndpoint ? (
										<Button
											disabled={connectingBusy}
											leadingIcon={<RefreshCw />}
											size="sm"
											variant="secondary"
											onClick={() => void onConnect(dev.serial, saved?.label)}
										>
											{t.t("adb_reconnect_button")}
										</Button>
									) : null}
									{isTcpEndpoint ? (
										<Button
											disabled={disconnected}
											leadingIcon={<Unplug />}
											size="sm"
											variant="ghost"
											onClick={() =>
												void onDisconnect(dev.serial, false).catch((error) =>
													toast.error(t.t("action_failed"), errorMessage(error)),
												)
											}
										>
											{t.t("adb_disconnect_button")}
										</Button>
									) : null}
									{saved ? (
										<Button
											disabled={disconnected}
											leadingIcon={<Trash2 />}
											size="sm"
											variant="danger"
											onClick={() => setForgetTarget({ endpoint: dev.serial, label: displayName })}
										>
											{t.t("adb_forget_button")}
										</Button>
									) : null}
								</div>
							</div>
						);
					})}

					{disconnectedSaved.map((saved) => {
						const displayName = saved.label ?? saved.endpoint;
						return (
							<div
								key={saved.endpoint}
								className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm"
							>
								<div className="flex flex-col gap-0.5">
									<div className="flex flex-wrap items-center gap-2">
										<span className="font-medium text-ink">{displayName}</span>
										<Tag mono>{saved.endpoint}</Tag>
										<StatusBadge label={t.t("adb_saved_offline")} state="pause" />
									</div>
									{saved.lastError ? (
										<div className="text-xs text-muted-foreground">{saved.lastError}</div>
									) : null}
								</div>
								<div className="flex flex-wrap items-center gap-1.5">
									<Button
										disabled={connectingBusy}
										leadingIcon={<RefreshCw />}
										size="sm"
										variant="secondary"
										onClick={() => void onConnect(saved.endpoint, saved.label)}
									>
										{t.t("adb_reconnect_button")}
									</Button>
									<Button
										disabled={disconnected}
										leadingIcon={<Trash2 />}
										size="sm"
										variant="danger"
										onClick={() =>
											setForgetTarget({ endpoint: saved.endpoint, label: displayName })
										}
									>
										{t.t("adb_forget_button")}
									</Button>
								</div>
							</div>
						);
					})}
				</div>
			</SettingsGroup>

			<ConfirmDialog
				confirmLabel={t.t("confirm_adb_forget_button")}
				description={t.t("confirm_adb_forget_body")}
				labels={{ cancel: t.t("confirm_cancel") }}
				open={forgetTarget !== null}
				title={t.t("confirm_adb_forget_title", { name: forgetTarget?.label ?? "" })}
				onConfirm={async () => {
					if (forgetTarget === null) return;
					await onDisconnect(forgetTarget.endpoint, true);
					setForgetTarget(null);
				}}
				onOpenChange={(open) => {
					if (!open) setForgetTarget(null);
				}}
			/>
		</>
	);
}
