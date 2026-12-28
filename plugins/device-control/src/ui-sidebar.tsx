"use client";

import {
	IconButton,
	ListRow,
	SectionLabel,
	StatusIcon,
	cn,
	usePluginI18n,
	usePluginNavigation,
	usePluginRpc,
} from "@tsukaima/sdk/ui";
import { Cable, KeyRound, Plus, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import { DEVICE_SNAPSHOT_RPC } from "./manifest.ts";
import {
	buildTargetState,
	deriveOfflineDevices,
	formatLastSeen,
	indexTargets,
	platformLabel,
} from "./ui-device-data.ts";
import { useSidebarMetadata } from "./ui-device-hooks.tsx";
import { DeviceSidebarThumbnail, OfflineDeviceThumbnail } from "./ui-device-thumbnail.tsx";
import {
	getCachedDeviceSnapshot,
	publishDeviceSnapshot,
	subscribeDeviceSnapshot,
} from "./ui-snapshot-store.ts";

/**
 * Shared device list body used by both the desktop custom sidebar and the compact
 * `/plugins/device-control` list screen (P-PL-18). Includes online targets, offline devices
 * (with `monitor-off` and relative last seen), and the three Manage entries.
 * `Nodes & events` intentionally lives in the inspector and header overflow, not here.
 */
export function DeviceListBody(props: {
	readonly activePanel: string;
	readonly activeSubView: string;
	readonly compactList?: boolean;
	readonly onNavigate: (panelId: string, subView?: string) => void;
	readonly snapshot: DeviceControlSnapshot | null;
}) {
	const t = usePluginI18n();
	const { activePanel, activeSubView, compactList = false, onNavigate, snapshot } = props;
	const { adbStatus, sshStatus, tokenCount } = useSidebarMetadata();

	const indexed = indexTargets(snapshot);
	const offlineDevices = deriveOfflineDevices(snapshot, adbStatus, sshStatus);
	const defaultOnlineId = compactList ? undefined : indexed[0]?.target.targetId;
	const defaultOfflineId =
		!compactList && indexed.length === 0 ? offlineDevices[0]?.id : undefined;
	const sep = t.locale.toLowerCase().startsWith("zh") ? "，" : ", ";

	return (
		<div className="flex flex-col gap-3">
			{compactList ? null : (
				<div className="flex min-h-8 items-center justify-between gap-2 ps-1">
					<span className="text-base font-semibold text-ink">
						{t.t("sidebar_devices_heading")}
					</span>
					<IconButton
						icon={<Plus />}
						label={t.t("sidebar_connect_device")}
						size="sm"
						onClick={() => onNavigate("bridges")}
					/>
				</div>
			)}

			{indexed.length === 0 && offlineDevices.length === 0 ? (
				<p className="px-2 py-2 text-xs text-muted-foreground">{t.t("sidebar_no_targets")}</p>
			) : (
				<ul className="flex flex-col gap-1" aria-label={t.t("sidebar_devices_heading")}>
					{indexed.map(({ node, target }) => {
						const subView = `target:${target.targetId}`;
						const isActive =
							activePanel === "overview" &&
							(activeSubView === subView ||
								(activeSubView === "" && target.targetId === defaultOnlineId));
						const state = buildTargetState(target, t);
						const label = target.label || target.targetId;
						return (
							<li key={`${node.nodeId}:${target.targetId}`}>
								<a
									aria-current={isActive ? "page" : undefined}
									className={cn(
										"flex w-full flex-col gap-2 rounded-xl p-2 text-start transition-colors duration-120",
										"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
										isActive ? "bg-accent-soft" : "hover:bg-hover",
									)}
									href={`#target:${encodeURIComponent(target.targetId)}`}
									onClick={(event) => {
										event.preventDefault();
										onNavigate("overview", subView);
									}}
								>
									<DeviceSidebarThumbnail target={target} />
									<div className="flex items-center justify-between gap-2 px-1">
										<div className="flex min-w-0 flex-1 flex-col">
											<span className="truncate text-sm font-semibold text-ink">{label}</span>
											<span className="truncate text-xs text-muted-foreground">
												{state.subtitle}
											</span>
										</div>
										<StatusIcon label={state.stateShort} size={16} state={state.statusKey} />
									</div>
								</a>
							</li>
						);
					})}

					{offlineDevices.map((device) => {
						const subView = `offline:${device.id}`;
						const isActive =
							activePanel === "overview" &&
							(activeSubView === subView ||
								(activeSubView === "" && device.id === defaultOfflineId));
						const seenText =
							device.lastSeenMs !== null
								? formatLastSeen(device.lastSeenMs, t)
								: t.t("state_offline");
						return (
							<li key={device.id}>
								<a
									aria-current={isActive ? "page" : undefined}
									className={cn(
										"flex w-full flex-col gap-2 rounded-xl p-2 text-start transition-colors duration-120",
										"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
										isActive ? "bg-accent-soft" : "hover:bg-hover",
									)}
									href={`#offline:${encodeURIComponent(device.id)}`}
									onClick={(event) => {
										event.preventDefault();
										onNavigate("overview", subView);
									}}
								>
									<OfflineDeviceThumbnail />
									<div className="flex items-center justify-between gap-2 px-1">
										<div className="flex min-w-0 flex-1 flex-col">
											<span className="truncate text-sm font-semibold text-ink">
												{device.label}
											</span>
											<span className="truncate text-xs text-muted-foreground">
												{platformLabel(device.platform, t)}
												{sep}
												{seenText}
											</span>
										</div>
										<StatusIcon label={t.t("state_offline")} size={16} state="pause" />
									</div>
								</a>
							</li>
						);
					})}
				</ul>
			)}

			<div className="flex flex-col gap-0.5">
				<SectionLabel>{t.t("sidebar_manage")}</SectionLabel>
				<ul className="flex flex-col gap-0.5">
					<ListRow
						variant="nav"
						leading={<Cable />}
						title={t.t("nav_bridges")}
						selected={activePanel === "bridges"}
						render={
							<a
								href="#bridges"
								onClick={(event) => {
									event.preventDefault();
									onNavigate("bridges");
								}}
							/>
						}
					/>
					<ListRow
						variant="nav"
						leading={<KeyRound />}
						title={t.t("nav_tokens")}
						{...(tokenCount !== null && tokenCount > 0 ? { meta: tokenCount } : {})}
						selected={activePanel === "tokens"}
						render={
							<a
								href="#tokens"
								onClick={(event) => {
									event.preventDefault();
									onNavigate("tokens");
								}}
							/>
						}
					/>
					<ListRow
						variant="nav"
						leading={<ShieldCheck />}
						title={t.t("nav_settings")}
						selected={activePanel === "settings"}
						render={
							<a
								href="#settings"
								onClick={(event) => {
									event.preventDefault();
									onNavigate("settings");
								}}
							/>
						}
					/>
				</ul>
			</div>
		</div>
	);
}

export function DeviceControlSidebar() {
	const rpc = usePluginRpc();
	const navigation = usePluginNavigation();
	const [snapshot, setSnapshot] = useState<DeviceControlSnapshot | null>(() =>
		getCachedDeviceSnapshot(),
	);

	const loadSnapshot = useCallback(async () => {
		try {
			const next = await rpc.call<DeviceControlSnapshot>(DEVICE_SNAPSHOT_RPC);
			if (next !== null && typeof next === "object" && Array.isArray(next.nodes)) {
				setSnapshot(next);
				publishDeviceSnapshot(next);
			}
		} catch {
			// Keep last known targets if transient snapshot refresh fails.
		}
	}, [rpc]);

	useEffect(() => {
		const unsubscribe = subscribeDeviceSnapshot((next) => setSnapshot(next));
		void loadSnapshot();
		return unsubscribe;
	}, [loadSnapshot]);

	const activePanel = navigation.activePanelId ?? "overview";
	const activeSubView = navigation.subView ?? "";

	const navigateTo = (panelId: string, subView?: string) => {
		if (navigation.navigate !== undefined) {
			navigation.navigate(panelId, subView);
			return;
		}
		navigation.setActivePanelId(panelId);
		navigation.setSubView(subView);
	};

	return (
		<DeviceListBody
			activePanel={activePanel}
			activeSubView={activeSubView}
			snapshot={snapshot}
			onNavigate={navigateTo}
		/>
	);
}
