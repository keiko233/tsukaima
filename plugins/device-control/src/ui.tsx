"use client";

import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import {
	Alert,
	Button,
	EmptyState,
	PluginConfigForm,
	PluginPage,
	PluginSection,
	StatGrid,
	definePluginUi,
	usePluginI18n,
	usePluginNavigation,
	usePluginPanel,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Gamepad2, OctagonAlert, Unplug } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import { i18n } from "./i18n.ts";
import {
	DEVICE_DISCONNECT_NODE_RPC,
	DEVICE_EMERGENCY_STOP_RPC,
	DEVICE_SNAPSHOT_RPC,
	deviceControlManifest,
} from "./manifest.ts";
import { DeviceHostAdbSection } from "./ui-adb-section.tsx";
import { getBrowserWindow } from "./ui-browser-window.ts";
import { DeviceFloatingViewerHost } from "./ui-floating-viewer.tsx";
import { DeviceHostLinuxSshSection } from "./ui-linux-ssh-section.tsx";
import { DevicePopupViewer } from "./ui-popup-viewer.tsx";
import { DeviceControlSidebar } from "./ui-sidebar.tsx";
import { DeviceTakeoverModal } from "./ui-takeover-modal.tsx";
import { DeviceTargetCard } from "./ui-target-card.tsx";
import {
	getCachedDeviceSnapshot,
	publishDeviceSnapshot,
	subscribeDeviceSnapshot,
} from "./ui-snapshot-store.ts";
import { DeviceTokensSection } from "./ui-tokens-section.tsx";
import { parseViewerPopupTargetId } from "./ui-viewer-popup.ts";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function useDeviceSnapshot() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [snapshot, setSnapshotState] = useState<DeviceControlSnapshot | null>(() =>
		getCachedDeviceSnapshot(),
	);
	const feedbackRef = useRef({ t, toast });
	feedbackRef.current = { t, toast };

	const setSnapshot = useCallback((next: DeviceControlSnapshot | null) => {
		setSnapshotState(next);
		if (next !== null) publishDeviceSnapshot(next);
	}, []);

	const loadSnapshot = useCallback(async () => {
		try {
			const next = await rpc.call<DeviceControlSnapshot>(DEVICE_SNAPSHOT_RPC);
			if (next !== null && typeof next === "object" && Array.isArray(next.nodes)) {
				setSnapshot(next);
			}
		} catch (error) {
			feedbackRef.current.toast.error(
				feedbackRef.current.t.t("action_failed"),
				errorMessage(error),
			);
		}
	}, [rpc, setSnapshot]);

	useEffect(() => {
		const unsubscribe = subscribeDeviceSnapshot((next) => setSnapshotState(next));
		void loadSnapshot();
		return unsubscribe;
	}, [loadSnapshot]);

	return { loadSnapshot, setSnapshot, snapshot };
}

function DeviceOverviewPanel() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const navigation = usePluginNavigation();
	const { loadSnapshot, setSnapshot, snapshot } = useDeviceSnapshot();
	const [stopping, setStopping] = useState(false);
	const [activeConsoleTarget, setActiveConsoleTarget] = useState<DeviceTargetDescriptor | null>(
		null,
	);

	const triggerEmergencyStop = async () => {
		setStopping(true);
		try {
			const res = await rpc.call<{ readonly snapshot?: DeviceControlSnapshot }>(
				DEVICE_EMERGENCY_STOP_RPC,
				{ clearWatchers: false },
			);
			if (res?.snapshot !== undefined) setSnapshot(res.snapshot);
			toast.success(t.t("emergency_stop_done"));
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		} finally {
			setStopping(false);
		}
	};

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

	const subView = navigation.subView ?? "";
	const focusedTargetId = subView.startsWith("target:") ? subView.slice(7) : null;
	const popupTargetId = parseViewerPopupTargetId(subView);
	const popupTargetKnown =
		popupTargetId !== null &&
		(snapshot?.nodes ?? []).some((node) =>
			node.targets.some((target) => target.targetId === popupTargetId),
		);

	// A standalone viewer window has no sidebar to refresh from, so keep looking for a target
	// that is not connected yet (agent restarting) until it shows up.
	useEffect(() => {
		if (popupTargetId === null || popupTargetKnown) return;
		const timer = setInterval(() => void loadSnapshot(), 5_000);
		return () => clearInterval(timer);
	}, [loadSnapshot, popupTargetId, popupTargetKnown]);

	const nodes = snapshot?.nodes ?? [];
	const filteredNodes =
		focusedTargetId === null
			? nodes
			: nodes
					.map((node) => ({
						...node,
						targets: node.targets.filter((target) => target.targetId === focusedTargetId),
					}))
					.filter((node) => node.targets.length > 0);
	const targetCount = nodes.reduce((acc, node) => acc + node.targets.length, 0);
	const watchers = snapshot?.watchers ?? [];
	const events = snapshot?.events ?? [];

	if (popupTargetId !== null) {
		return <DevicePopupViewer snapshot={snapshot} targetId={popupTargetId} />;
	}

	return (
		<PluginPage
			description={t.t("plugin_description")}
			title={t.t("panel_overview")}
			actions={
				<div className="flex flex-wrap items-center gap-2">
					{focusedTargetId !== null ? (
						<Button size="sm" variant="secondary" onClick={() => navigation.setSubView("")}>
							{t.t("show_all_targets")}
						</Button>
					) : null}
					<Button
						disabled={stopping}
						size="sm"
						variant="danger"
						onClick={() => void triggerEmergencyStop()}
					>
						<OctagonAlert className="size-3.5" />
						{t.t("emergency_stop")}
					</Button>
				</div>
			}
		>
			{snapshot?.listenEndpoint ? (
				<Alert tone="info">
					<span className="font-medium">{t.t("gateway_endpoint")}: </span>
					<code className="font-mono text-xs">{snapshot.listenEndpoint}</code>
				</Alert>
			) : (
				<Alert tone="warning">{t.t("gateway_inactive")}</Alert>
			)}

			{getBrowserWindow()?.isSecureContext === false &&
			nodes.some((node) =>
				node.targets.some((target) => target.capabilities.includes("frame.capture")),
			) ? (
				<Alert tone="info">{t.t("viewer_https_notice")}</Alert>
			) : null}

			<StatGrid
				items={[
					{ label: t.t("stat_nodes"), value: nodes.length },
					{ label: t.t("stat_targets"), value: targetCount },
					{ label: t.t("stat_watchers"), value: watchers.length },
					{ label: t.t("stat_autopilots"), value: snapshot?.activeAutopilots ?? 0 },
				]}
			/>

			<PluginSection title={t.t("section_nodes")}>
				{filteredNodes.length === 0 ? (
					<EmptyState
						description={t.t("empty_nodes_desc")}
						icon={<Gamepad2 className="size-6" />}
						title={t.t("empty_nodes_title")}
					/>
				) : (
					<div className="space-y-3">
						{filteredNodes.map((node) => (
							<div key={node.nodeId} className="space-y-2.5 rounded-lg border border-border/70 p-3">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div>
										<div className="text-sm font-medium">{node.nodeName}</div>
										<div className="font-mono text-[11px] text-muted-foreground">
											{node.nodeId} · v{node.version}
											{node.hostname ? ` · ${node.hostname}` : ""}
											{node.authActorId ? ` · ${node.authActorId}` : ""}
										</div>
									</div>
									{node.builtin ? (
										<span className="rounded bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-primary">
											{t.t("builtin_host_badge")}
										</span>
									) : (
										<Button
											size="sm"
											variant="ghost"
											onClick={() => void disconnectNode(node.nodeId)}
										>
											<Unplug className="size-3.5" />
											{t.t("disconnect_node")}
										</Button>
									)}
								</div>
								<div className="space-y-2">
									{node.targets.map((target) => (
										<DeviceTargetCard
											key={target.targetId}
											target={target}
											onOpenConsole={setActiveConsoleTarget}
										/>
									))}
								</div>
							</div>
						))}
					</div>
				)}
			</PluginSection>

			<PluginSection title={t.t("section_events")}>
				{events.length === 0 ? (
					<p className="text-xs text-muted-foreground">{t.t("empty_events")}</p>
				) : (
					<div className="space-y-1.5">
						{events.slice(-8).map((ev) => (
							<div
								key={ev.id}
								className="flex flex-wrap items-baseline justify-between gap-2 border-b border-border/50 py-1.5 text-xs last:border-b-0"
							>
								<span className="font-mono text-[11px] text-muted-foreground">
									[{ev.kind}] {ev.targetId}
								</span>
								<span>{ev.detail}</span>
							</div>
						))}
					</div>
				)}
			</PluginSection>

			<DeviceFloatingViewerHost />

			{activeConsoleTarget !== null ? (
				<DeviceTakeoverModal
					target={activeConsoleTarget}
					onClose={() => {
						setActiveConsoleTarget(null);
						void loadSnapshot();
					}}
				/>
			) : null}
		</PluginPage>
	);
}

function DeviceBridgesPanel() {
	const t = usePluginI18n();
	const { setSnapshot } = useDeviceSnapshot();
	return (
		<PluginPage description={t.t("bridges_description")} title={t.t("panel_bridges")}>
			<DeviceHostAdbSection onSnapshotChange={setSnapshot} />
			<DeviceHostLinuxSshSection onSnapshotChange={setSnapshot} />
			<DeviceFloatingViewerHost />
		</PluginPage>
	);
}

function DeviceTokensPanel() {
	const t = usePluginI18n();
	const { setSnapshot, snapshot } = useDeviceSnapshot();
	return (
		<PluginPage description={t.t("tokens_panel_description")} title={t.t("panel_tokens")}>
			<DeviceTokensSection
				listenEndpoint={snapshot?.listenEndpoint ?? null}
				onSnapshotChange={setSnapshot}
			/>
			<DeviceFloatingViewerHost />
		</PluginPage>
	);
}

function DeviceSettingsPanel() {
	const t = usePluginI18n();
	const panel = usePluginPanel();
	const schema = panel.plugin.configSchema ?? deviceControlManifest.configSchema;
	return (
		<PluginPage description={t.t("plugin_description")} title={t.t("panel_settings")}>
			<PluginSection title={t.t("panel_settings")}>
				<PluginConfigForm
					saving={panel.config.saving}
					schema={schema}
					secretKeys={panel.plugin.secretKeys}
					secretsSet={panel.config.secretsSet}
					translate={(key) => t.t(key)}
					value={panel.config.value}
					onSave={panel.config.save}
				/>
			</PluginSection>
			<DeviceFloatingViewerHost />
		</PluginPage>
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
