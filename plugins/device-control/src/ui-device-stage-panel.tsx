"use client";

import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import {
	Button,
	EmptyState,
	PageHeader,
	usePluginI18n,
	usePluginPanel,
	usePluginToast,
	type PageHeaderAction,
} from "@tsukaima/sdk/ui";
import {
	ExternalLink,
	Hand,
	List,
	MonitorOff,
	OctagonX,
	PanelRight,
	PictureInPicture2,
	RefreshCw,
	Unplug,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ConnectedDeviceNodeSummary, DeviceEventRecord } from "./config.ts";
import { defaultViewerFps } from "./ui-live-viewer.tsx";
import type { ConsoleStreamFps } from "./ui-console-protocol.ts";
import {
	buildTargetState,
	formatRelativeTime,
	type OfflineDeviceEntry,
} from "./ui-device-data.ts";
import { DeviceInspectorPanel, useWideViewport } from "./ui-device-inspector.tsx";
import { DeviceStageToolbar } from "./ui-stage-toolbar.tsx";
import { DeviceStageViewport } from "./ui-stage-viewport.tsx";
import { useTakeoverConsoleSession } from "./ui-takeover-session.tsx";
import { openDeviceViewerPopup } from "./ui-viewer-popup.ts";
import { openFloatingViewer } from "./ui-viewer-store.ts";

const POLLING_FPS_OPTIONS: readonly ConsoleStreamFps[] = [1, 2, 5, 10, 15];
const STREAMING_FPS_OPTIONS: readonly ConsoleStreamFps[] = [1, 2, 5, 10, 15, 30, 60];

function LiveTargetStage(props: {
	readonly allowedAppsText: string;
	readonly events: readonly DeviceEventRecord[];
	readonly inspectorOpen: boolean;
	readonly node: ConnectedDeviceNodeSummary;
	readonly onDisconnectNode: (nodeId: string) => void;
	readonly onEmergencyStop: () => void;
	readonly onInspectorOpenChange: (open: boolean) => void;
	readonly onOpenConnections: () => void;
	readonly onOpenNodesView: () => void;
	readonly target: DeviceTargetDescriptor;
	readonly wide: boolean;
}) {
	const t = usePluginI18n();
	const toast = usePluginToast();
	const {
		allowedAppsText,
		events,
		inspectorOpen,
		node,
		onDisconnectNode,
		onEmergencyStop,
		onInspectorOpenChange,
		onOpenConnections,
		onOpenNodesView,
		target,
		wide,
	} = props;

	const [takingOver, setTakingOver] = useState(false);
	const [somOverlay, setSomOverlay] = useState(false);
	const [fps, setFps] = useState<ConsoleStreamFps>(() => defaultViewerFps());
	const canvasElRef = useRef<HTMLCanvasElement | null>(null);
	const stageContainerRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		setTakingOver(false);
	}, [target.targetId]);

	const session = useTakeoverConsoleSession({
		fps,
		interactive: takingOver,
		somOverlay,
		targetId: target.targetId,
		viewOnly: !takingOver,
	});

	const canCapture = target.capabilities.includes("frame.capture");
	const isAndroid = target.platform === "android";
	const isStreaming = session.streamMode !== "polling";
	const fpsOptions = isStreaming ? STREAMING_FPS_OPTIONS : POLLING_FPS_OPTIONS;
	const state = buildTargetState(target, t, takingOver);
	const humanTakeoverActive =
		takingOver ||
		(target.humanYieldUntilMs !== undefined && target.humanYieldUntilMs > Date.now());

	const metaParts: string[] = [state.actingLabel];
	if (session.latencyMs !== null) {
		metaParts.push(t.t("latency_ms", { ms: session.latencyMs }));
	}

	const handleScreenshot = () => {
		const canvas = canvasElRef.current;
		let dataUrl: string | null = null;
		if (canvas !== null && isStreaming && canvas.width > 0 && canvas.height > 0) {
			try {
				dataUrl = canvas.toDataURL("image/png");
			} catch {
				dataUrl = null;
			}
		} else if (session.frameSrc !== null) {
			dataUrl = session.frameSrc;
		}
		if (dataUrl === null) {
			toast.info(t.t("toolbar_screenshot_empty"));
			return;
		}
		const link = document.createElement("a");
		link.href = dataUrl;
		link.download = `${target.targetId.replaceAll(/[^a-zA-Z0-9_-]/gu, "-")}.png`;
		link.click();
		toast.success(t.t("toolbar_screenshot_saved"));
	};

	const handleFullscreen = () => {
		const el = stageContainerRef.current;
		if (el === null) return;
		if (document.fullscreenElement !== null) void document.exitFullscreen();
		else void el.requestFullscreen?.();
	};

	const handlePopout = () => {
		if (!openDeviceViewerPopup(target.targetId)) {
			toast.error(t.t("action_failed"), t.t("viewer_popup_blocked"));
		}
	};

	const actions: PageHeaderAction[] = [
		{
			disabled: !canCapture,
			icon: <Hand />,
			id: "takeover",
			label: takingOver ? t.t("takeover_release") : t.t("takeover_start"),
			onSelect: () => setTakingOver((prev) => !prev),
			primary: true,
		},
		{
			destructive: true,
			icon: <OctagonX />,
			id: "emergency-stop",
			label: t.t("emergency_stop"),
			onSelect: onEmergencyStop,
		},
		{
			icon: <PanelRight />,
			id: "inspector-toggle",
			label: t.t("toolbar_toggle_panel"),
			onSelect: () => onInspectorOpenChange(!inspectorOpen),
			pressed: inspectorOpen,
		},
		...(canCapture
			? [
					{
						icon: <PictureInPicture2 />,
						id: "float",
						label: t.t("viewer_float"),
						onSelect: () => openFloatingViewer(target),
						overflow: true,
					},
					{
						icon: <ExternalLink />,
						id: "popout",
						label: t.t("viewer_popout"),
						onSelect: handlePopout,
						overflow: true,
					},
					{
						icon: <RefreshCw />,
						id: "refresh",
						label: t.t("preview_refresh"),
						onSelect: session.triggerManualRefresh,
						overflow: true,
					},
				]
			: []),
		{
			icon: <List />,
			id: "nodes-view",
			label: t.t("sidebar_nodes_events"),
			onSelect: onOpenNodesView,
			overflow: true,
		},
		...(!node.builtin
			? [
					{
						destructive: true,
						icon: <Unplug />,
						id: "disconnect-node",
						label: t.t("disconnect_node"),
						onSelect: () => onDisconnectNode(node.nodeId),
						overflow: true,
					},
				]
			: []),
	];

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<PageHeader
				actions={actions}
				headingLevel={2}
				meta={metaParts}
				title={target.label || target.targetId}
			/>
			<div className="flex min-h-0 flex-1 overflow-hidden">
				<div className="flex min-w-0 flex-1 flex-col overflow-hidden">
					<DeviceStageViewport
						canvasElRef={canvasElRef}
						canvasRef={session.canvasRef}
						containerRef={stageContainerRef}
						dispatchFastInput={session.dispatchFastInput}
						dispatchSteps={session.dispatchSteps}
						frameSrc={session.frameSrc}
						humanTakeoverActive={humanTakeoverActive}
						meta={session.meta}
						onOpenConnections={onOpenConnections}
						somOverlay={somOverlay}
						streamMode={session.streamMode}
						takingOver={takingOver}
						target={target}
					/>
					<DeviceStageToolbar
						acting={session.acting}
						canCapture={canCapture}
						fps={fps}
						fpsOptions={fpsOptions}
						isAndroid={isAndroid}
						onDispatchSteps={(steps) => void session.dispatchSteps(steps)}
						onFloat={() => openFloatingViewer(target)}
						onFpsChange={setFps}
						onFullscreen={handleFullscreen}
						onPopout={handlePopout}
						onScreenshot={handleScreenshot}
						onSomChange={setSomOverlay}
						somOverlay={somOverlay}
						takingOver={takingOver}
					/>
				</div>
				<DeviceInspectorPanel
					allowedAppsText={allowedAppsText}
					events={events}
					fps={fps}
					meta={session.meta}
					node={node}
					offlineDevice={null}
					onDisconnectNode={onDisconnectNode}
					onOpenChange={onInspectorOpenChange}
					onOpenNodesView={onOpenNodesView}
					open={inspectorOpen}
					target={target}
					wide={wide}
				/>
			</div>
		</div>
	);
}

export function DeviceStagePanel(props: {
	readonly events: readonly DeviceEventRecord[];
	readonly node: ConnectedDeviceNodeSummary | null;
	readonly offlineDevice: OfflineDeviceEntry | null;
	readonly onDisconnectNode: (nodeId: string) => void;
	readonly onEmergencyStop: () => void;
	readonly onOpenConnections: () => void;
	readonly onOpenNodesView: () => void;
	readonly target: DeviceTargetDescriptor | null;
}) {
	const t = usePluginI18n();
	const panel = usePluginPanel();
	const wide = useWideViewport();
	const [inspectorOpen, setInspectorOpen] = useState(wide);

	// Crossing below 1200px never auto-opens the modal sheet (P-SH-04).
	useEffect(() => {
		if (!wide) setInspectorOpen(false);
	}, [wide]);

	const rawAllowed = panel.config.value.defaultAllowedApps;
	const allowedAppsText =
		typeof rawAllowed === "string" && rawAllowed.trim().length > 0
			? rawAllowed.trim()
			: t.t("inspector_allowed_apps_any");

	if (props.target !== null && props.node !== null) {
		return (
			<LiveTargetStage
				allowedAppsText={allowedAppsText}
				events={props.events}
				inspectorOpen={inspectorOpen}
				node={props.node}
				onDisconnectNode={props.onDisconnectNode}
				onEmergencyStop={props.onEmergencyStop}
				onInspectorOpenChange={setInspectorOpen}
				onOpenConnections={props.onOpenConnections}
				onOpenNodesView={props.onOpenNodesView}
				target={props.target}
				wide={wide}
			/>
		);
	}

	if (props.offlineDevice !== null) {
		const seenText =
			props.offlineDevice.lastSeenMs !== null
				? t.t("state_last_seen", {
						time: formatRelativeTime(props.offlineDevice.lastSeenMs, t),
					})
				: t.t("state_offline");
		const actions: PageHeaderAction[] = [
			{
				destructive: true,
				icon: <OctagonX />,
				id: "emergency-stop",
				label: t.t("emergency_stop"),
				onSelect: props.onEmergencyStop,
			},
			{
				icon: <PanelRight />,
				id: "inspector-toggle",
				label: t.t("toolbar_toggle_panel"),
				onSelect: () => setInspectorOpen((prev) => !prev),
				pressed: inspectorOpen,
			},
		];
		return (
			<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
				<PageHeader
					actions={actions}
					headingLevel={2}
					meta={[seenText]}
					title={props.offlineDevice.label}
				/>
				<div className="flex min-h-0 flex-1 overflow-hidden">
					<div className="flex min-w-0 flex-1 items-center justify-center bg-sunk p-6">
						<EmptyState
							action={
								<Button size="sm" variant="primary" onClick={props.onOpenConnections}>
									{t.t("stage_open_connections")}
								</Button>
							}
							description={props.offlineDevice.reason ?? t.t("stage_offline_desc")}
							icon={<MonitorOff aria-hidden="true" className="size-6" />}
							title={t.t("stage_offline_title")}
						/>
					</div>
					<DeviceInspectorPanel
						allowedAppsText={allowedAppsText}
						events={props.events}
						fps={5}
						meta={null}
						node={null}
						offlineDevice={props.offlineDevice}
						onDisconnectNode={props.onDisconnectNode}
						onOpenChange={setInspectorOpen}
						onOpenNodesView={props.onOpenNodesView}
						open={inspectorOpen}
						target={null}
						wide={wide}
					/>
				</div>
			</div>
		);
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<PageHeader
				actions={[
					{
						destructive: true,
						icon: <OctagonX />,
						id: "emergency-stop",
						label: t.t("emergency_stop"),
						onSelect: props.onEmergencyStop,
					},
				]}
				headingLevel={2}
				title={t.t("panel_overview")}
			/>
			<div className="flex min-h-0 flex-1 items-center justify-center bg-sunk p-6">
				<EmptyState
					action={
						<Button size="sm" variant="primary" onClick={props.onOpenConnections}>
							{t.t("nav_bridges")}
						</Button>
					}
					description={t.t("empty_nodes_desc")}
					icon={<MonitorOff aria-hidden="true" className="size-6" />}
					title={t.t("empty_nodes_title")}
				/>
			</div>
		</div>
	);
}
