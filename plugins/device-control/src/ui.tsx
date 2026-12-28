"use client";

import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import {
	PageHeader,
	PluginConfigForm,
	SettingsGroup,
	definePluginUi,
	usePluginI18n,
	usePluginNavigation,
	usePluginPanel,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { OctagonX } from "lucide-react";
import { useEffect, useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import { i18n } from "./i18n.ts";
import {
	DEVICE_DISCONNECT_NODE_RPC,
	deviceControlManifest,
} from "./manifest.ts";
import { DeviceHostAdbSection } from "./ui-adb-section.tsx";
import {
	deriveOfflineDevices,
	errorMessage,
	indexTargets,
} from "./ui-device-data.ts";
import {
	useDeviceMetadataState,
	useDeviceSnapshot,
	useEmergencyStop,
} from "./ui-device-hooks.tsx";
import { DeviceStagePanel } from "./ui-device-stage-panel.tsx";
import { DeviceHostLinuxSshSection } from "./ui-linux-ssh-section.tsx";
import { DeviceNodesEventsView } from "./ui-nodes-events-view.tsx";
import { DevicePopupViewer } from "./ui-popup-viewer.tsx";
import { DeviceControlSidebar } from "./ui-sidebar.tsx";
import { DeviceTakeoverModal } from "./ui-takeover-modal.tsx";
import { DeviceTokensSection } from "./ui-tokens-section.tsx";
import { parseViewerPopupTargetId } from "./ui-viewer-popup.ts";

function DeviceOverviewPanel() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const navigation = usePluginNavigation();
	const { loadSnapshot, setSnapshot, snapshot } = useDeviceSnapshot();
	const { adbStatus, sshStatus } = useDeviceMetadataState();
	const emergencyStop = useEmergencyStop(setSnapshot);
	const [activeConsoleTarget, setActiveConsoleTarget] = useState<DeviceTargetDescriptor | null>(
		null,
	);

	const disconnectNode = async (nodeId: string) => {
		try {
			const res = await rpc.call<{ readonly snapshot?: DeviceControlSnapshot }>(
				DEVICE_DISCONNECT_NODE_RPC,
				{ nodeId },
			);
			if (res?.snapshot !== undefined) setSnapshot(res.snapshot);
			toast.info(t.t("node_disconnected"));
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		}
	};

	const openConnections = () => {
		if (navigation.navigate !== undefined) navigation.navigate("bridges");
		else navigation.setActivePanelId("bridges");
	};

	const subView = navigation.subView ?? "";
	const popupTargetId = parseViewerPopupTargetId(subView);
	const popupTargetKnown =
		popupTargetId !== null &&
		(snapshot?.nodes ?? []).some((node) =>
			node.targets.some((target) => target.targetId === popupTargetId),
		);

	useEffect(() => {
		if (popupTargetId === null || popupTargetKnown) return;
		const timer = setInterval(() => void loadSnapshot(true), 5_000);
		return () => clearInterval(timer);
	}, [loadSnapshot, popupTargetId, popupTargetKnown]);

	if (popupTargetId !== null) {
		return <DevicePopupViewer snapshot={snapshot} targetId={popupTargetId} />;
	}

	const indexed = indexTargets(snapshot);
	const offlineDevices = deriveOfflineDevices(snapshot, adbStatus, sshStatus);

	if (subView === "nodes") {
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
				<PageHeader
					actions={[
						{
							destructive: true,
							icon: <OctagonX />,
							id: "emergency-stop",
							label: t.t("emergency_stop"),
							onSelect: () => void emergencyStop(),
						},
					]}
					headingLevel={2}
					title={t.t("sidebar_nodes_events")}
				/>
				<div className="min-h-0 flex-1 overflow-y-auto">
					<DeviceNodesEventsView
						onConnectClick={openConnections}
						onDisconnectNode={(nodeId) => void disconnectNode(nodeId)}
						onOpenConsole={setActiveConsoleTarget}
						snapshot={snapshot}
					/>
				</div>
				{activeConsoleTarget !== null ? (
					<DeviceTakeoverModal
						target={activeConsoleTarget}
						onClose={() => {
							setActiveConsoleTarget(null);
							void loadSnapshot(true);
						}}
					/>
				) : null}
			</div>
		);
	}

	const requestedTargetId = subView.startsWith("target:") ? subView.slice(7) : null;
	const requestedOfflineId = subView.startsWith("offline:") ? subView.slice(8) : null;

	const selectedLive =
		requestedTargetId !== null
			? (indexed.find((item) => item.target.targetId === requestedTargetId) ?? null)
			: requestedOfflineId === null
				? (indexed[0] ?? null)
				: null;

	const selectedOffline =
		selectedLive !== null
			? null
			: requestedOfflineId !== null
				? (offlineDevices.find((item) => item.id === requestedOfflineId) ?? null)
				: requestedTargetId === null
					? (offlineDevices[0] ?? null)
					: null;

	return (
		<DeviceStagePanel
			events={snapshot?.events ?? []}
			node={selectedLive?.node ?? null}
			offlineDevice={selectedOffline}
			onDisconnectNode={(nodeId) => void disconnectNode(nodeId)}
			onEmergencyStop={() => void emergencyStop()}
			onOpenConnections={openConnections}
			onOpenNodesView={() => navigation.setSubView("nodes")}
			target={selectedLive?.target ?? null}
		/>
	);
}

function DeviceBridgesPanel() {
	const t = usePluginI18n();
	const { setSnapshot } = useDeviceSnapshot();
	const emergencyStop = useEmergencyStop(setSnapshot);
	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<PageHeader
				actions={[
					{
						destructive: true,
						icon: <OctagonX />,
						id: "emergency-stop",
						label: t.t("emergency_stop"),
						onSelect: () => void emergencyStop(),
					},
				]}
				headingLevel={2}
				title={t.t("panel_bridges")}
			/>
			<div className="mx-auto flex w-full max-w-wide flex-col gap-6 px-4 py-5 sm:px-6">
				<p className="text-sm text-muted-foreground">{t.t("bridges_description")}</p>
				<DeviceHostAdbSection onSnapshotChange={setSnapshot} />
				<DeviceHostLinuxSshSection onSnapshotChange={setSnapshot} />
			</div>
		</div>
	);
}

function DeviceTokensPanel() {
	const t = usePluginI18n();
	const { setSnapshot, snapshot } = useDeviceSnapshot();
	const emergencyStop = useEmergencyStop(setSnapshot);
	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<PageHeader
				actions={[
					{
						destructive: true,
						icon: <OctagonX />,
						id: "emergency-stop",
						label: t.t("emergency_stop"),
						onSelect: () => void emergencyStop(),
					},
				]}
				headingLevel={2}
				title={t.t("panel_tokens")}
			/>
			<div className="mx-auto flex w-full max-w-wide flex-col gap-6 px-4 py-5 sm:px-6">
				<p className="text-sm text-muted-foreground">{t.t("tokens_panel_description")}</p>
				<DeviceTokensSection
					listenEndpoint={snapshot?.listenEndpoint ?? null}
					onSnapshotChange={setSnapshot}
				/>
			</div>
		</div>
	);
}

function DeviceSettingsPanel() {
	const t = usePluginI18n();
	const panel = usePluginPanel();
	const { setSnapshot } = useDeviceSnapshot();
	const emergencyStop = useEmergencyStop(setSnapshot);
	const schema = panel.plugin.configSchema ?? deviceControlManifest.configSchema;
	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<PageHeader
				actions={[
					{
						destructive: true,
						icon: <OctagonX />,
						id: "emergency-stop",
						label: t.t("emergency_stop"),
						onSelect: () => void emergencyStop(),
					},
				]}
				headingLevel={2}
				title={t.t("panel_settings")}
			/>
			<div className="mx-auto flex w-full max-w-form flex-col gap-6 px-4 py-5 sm:px-6">
				<SettingsGroup>
					<PluginConfigForm
						saving={panel.config.saving}
						schema={schema}
						secretKeys={panel.plugin.secretKeys}
						secretsSet={panel.config.secretsSet}
						translate={(key) => t.t(key)}
						value={panel.config.value}
						onSave={panel.config.save}
					/>
				</SettingsGroup>
			</div>
		</div>
	);
}

export default definePluginUi({
	description: (t) => t("plugin_description"),
	displayName: (t) => t("plugin_name"),
	i18n,
	icon: "monitor",
	layout: "fullbleed",
	pinnable: true,
	sidebar: {
		component: DeviceControlSidebar,
		mode: "custom",
	},
	surface: "workbench",
	panels: [
		{
			component: DeviceOverviewPanel,
			icon: "monitor",
			id: "overview",
			title: (t) => t("panel_overview"),
		},
		{
			component: DeviceBridgesPanel,
			icon: "plug",
			id: "bridges",
			title: (t) => t("panel_bridges"),
		},
		{
			component: DeviceTokensPanel,
			icon: "shield",
			id: "tokens",
			title: (t) => t("panel_tokens"),
		},
		{
			component: DeviceSettingsPanel,
			icon: "settings",
			id: "settings",
			rendersConfig: true,
			title: (t) => t("panel_settings"),
		},
	],
});
