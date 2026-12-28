"use client";

import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import {
	Banner,
	Button,
	EmptyState,
	PageHeader,
	usePluginConnection,
	usePluginI18n,
	usePluginInspector,
	usePluginPanel,
	usePluginToast,
	type PageHeaderAction,
} from "@tsukaima/sdk/ui";
import {
	ExternalLink,
	Hand,
	List,
	Minimize2,
	MonitorOff,
	OctagonX,
	PanelRight,
	PictureInPicture2,
	RefreshCw,
	Unplug,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ConnectedDeviceNodeSummary, DeviceEventRecord } from "./config.ts";
import type { ConsoleStreamFps } from "./ui-console-protocol.ts";
import { buildTargetState, formatLastSeen, type OfflineDeviceEntry } from "./ui-device-data.ts";
import { DeviceInspectorPanel } from "./ui-device-inspector.tsx";
import { DeviceEmergencyStopButton } from "./ui-emergency-stop-button.tsx";
import { defaultViewerFps } from "./ui-live-viewer.tsx";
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
	readonly node: ConnectedDeviceNodeSummary;
	readonly onBack?: () => void;
	readonly onDisconnectNode: (nodeId: string) => void;
	readonly onEmergencyStop: () => void;
	readonly onOpenConnections: () => void;
	readonly onOpenNodesView: () => void;
	readonly target: DeviceTargetDescriptor;
}) {
	const t = usePluginI18n();
	const toast = usePluginToast();
	const connection = usePluginConnection();
	const inspector = usePluginInspector();
	const disconnected = connection?.disconnected === true;
	const {
		allowedAppsText,
		events,
		node,
		onBack,
		onDisconnectNode,
		onEmergencyStop,
		onOpenConnections,
		onOpenNodesView,
		target,
	} = props;

	const [takingOver, setTakingOver] = useState(false);
	const [somOverlay, setSomOverlay] = useState(false);
	const [fps, setFps] = useState<ConsoleStreamFps>(() => defaultViewerFps());
	const [isFullscreen, setIsFullscreen] = useState(false);
	const [fullscreenStopError, setFullscreenStopError] = useState<string | null>(null);
	const canvasElRef = useRef<HTMLCanvasElement | null>(null);
	const stageFullscreenRef = useRef<HTMLDivElement | null>(null);
	const viewportContainerRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		setTakingOver(false);
	}, [target.targetId]);

	useEffect(() => {
		if (disconnected) setTakingOver(false);
	}, [disconnected]);

	useEffect(() => {
		if (typeof document === "undefined") return;
		const onFsChange = () => {
			setIsFullscreen(document.fullscreenElement === stageFullscreenRef.current);
		};
		document.addEventListener("fullscreenchange", onFsChange);
		return () => document.removeEventListener("fullscreenchange", onFsChange);
	}, []);

	const session = useTakeoverConsoleSession({
		fps,
		interactive: takingOver && !disconnected,
		somOverlay,
		targetId: target.targetId,
		viewOnly: !takingOver || disconnected,
	});

	const canCapture = target.capabilities.includes("frame.capture");
	const isAndroid = target.platform === "android";
	const isStreaming = session.streamMode !== "polling";
	const fpsOptions = isStreaming ? STREAMING_FPS_OPTIONS : POLLING_FPS_OPTIONS;
	const state = buildTargetState(target, t, takingOver && !disconnected);
	const humanTakeoverActive =
		(takingOver && !disconnected) ||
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
		const el = stageFullscreenRef.current;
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
			disabled: disconnected || !canCapture,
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
		...(inspector !== undefined
			? [
					{
						icon: <PanelRight />,
						id: "inspector-toggle",
						label: t.t("toolbar_toggle_panel"),
						onSelect: inspector.toggle,
						pressed: inspector.open,
					},
				]
			: []),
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
						disabled: disconnected,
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
						disabled: disconnected,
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
		<div className="flex min-h-0 flex-1 overflow-hidden">
			<div className="flex min-w-0 flex-1 flex-col overflow-hidden">
				<PageHeader
					actions={actions}
					{...(onBack !== undefined ? { back: { label: t.t("back_to_devices"), onBack } } : {})}
					headingLevel={1}
					meta={metaParts}
					title={target.label || target.targetId}
				/>
				<div
					ref={stageFullscreenRef}
					className="flex min-h-0 flex-1 flex-col overflow-hidden bg-sunk"
				>
					{isFullscreen ? (
						<div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-sidebar px-4">
							<span className="truncate text-sm font-semibold text-ink">
								{target.label || target.targetId}
							</span>
							<div className="flex shrink-0 items-center gap-2">
								<DeviceEmergencyStopButton onError={setFullscreenStopError} />
								<Button
									leadingIcon={<Minimize2 />}
									size="sm"
									variant="secondary"
									onClick={handleFullscreen}
								>
									{t.t("fullscreen_exit")}
								</Button>
							</div>
						</div>
					) : null}
					{isFullscreen && fullscreenStopError !== null ? (
						<Banner
							title={t.t("emergency_stop_failed", { error: fullscreenStopError })}
							tone="danger"
							variant="bar"
						/>
					) : null}
					<DeviceStageViewport
						canvasElRef={canvasElRef}
						canvasRef={session.canvasRef}
						containerRef={viewportContainerRef}
						dispatchFastInput={session.dispatchFastInput}
						dispatchSteps={session.dispatchSteps}
						frameSrc={session.frameSrc}
						humanTakeoverActive={humanTakeoverActive}
						meta={session.meta}
						onOpenConnections={onOpenConnections}
						somOverlay={somOverlay}
						streamMode={session.streamMode}
						takingOver={takingOver && !disconnected}
						target={target}
					/>
					<DeviceStageToolbar
						acting={session.acting}
						canCapture={canCapture}
						disabled={disconnected}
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
						takingOver={takingOver && !disconnected}
					/>
				</div>
			</div>
			<DeviceInspectorPanel
				allowedAppsText={allowedAppsText}
				disconnected={disconnected}
				events={events}
				fps={fps}
				meta={session.meta}
				node={node}
				offlineDevice={null}
				onDisconnectNode={onDisconnectNode}
				onOpenNodesView={onOpenNodesView}
				target={target}
			/>
		</div>
	);
}

export function DeviceStagePanel(props: {
	readonly events: readonly DeviceEventRecord[];
	readonly node: ConnectedDeviceNodeSummary | null;
	readonly offlineDevice: OfflineDeviceEntry | null;
	readonly onBack?: () => void;
	readonly onDisconnectNode: (nodeId: string) => void;
	readonly onEmergencyStop: () => void;
	readonly onOpenConnections: () => void;
	readonly onOpenNodesView: () => void;
	readonly target: DeviceTargetDescriptor | null;
}) {
	const t = usePluginI18n();
	const panel = usePluginPanel();
	const connection = usePluginConnection();
	const inspector = usePluginInspector();
	const disconnected = connection?.disconnected === true;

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
				node={props.node}
				{...(props.onBack !== undefined ? { onBack: props.onBack } : {})}
				onDisconnectNode={props.onDisconnectNode}
				onEmergencyStop={props.onEmergencyStop}
				onOpenConnections={props.onOpenConnections}
				onOpenNodesView={props.onOpenNodesView}
				target={props.target}
			/>
		);
	}

	if (props.offlineDevice !== null) {
		const seenText =
			props.offlineDevice.lastSeenMs !== null
				? formatLastSeen(props.offlineDevice.lastSeenMs, t)
				: t.t("state_offline");
		const actions: PageHeaderAction[] = [
			{
				destructive: true,
				icon: <OctagonX />,
				id: "emergency-stop",
				label: t.t("emergency_stop"),
				onSelect: props.onEmergencyStop,
			},
			...(inspector !== undefined
				? [
						{
							icon: <PanelRight />,
							id: "inspector-toggle",
							label: t.t("toolbar_toggle_panel"),
							onSelect: inspector.toggle,
							pressed: inspector.open,
						},
					]
				: []),
			{
				icon: <List />,
				id: "nodes-view",
				label: t.t("sidebar_nodes_events"),
				onSelect: props.onOpenNodesView,
				overflow: true,
			},
		];
		return (
			<div className="flex min-h-0 flex-1 overflow-hidden">
				<div className="flex min-w-0 flex-1 flex-col overflow-hidden">
					<PageHeader
						actions={actions}
						{...(props.onBack !== undefined
							? { back: { label: t.t("back_to_devices"), onBack: props.onBack } }
							: {})}
						headingLevel={1}
						meta={[seenText]}
						title={props.offlineDevice.label}
					/>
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
				</div>
				<DeviceInspectorPanel
					allowedAppsText={allowedAppsText}
					disconnected={disconnected}
					events={props.events}
					fps={5}
					meta={null}
					node={null}
					offlineDevice={props.offlineDevice}
					onDisconnectNode={props.onDisconnectNode}
					onOpenNodesView={props.onOpenNodesView}
					target={null}
				/>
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
					{
						icon: <List />,
						id: "nodes-view",
						label: t.t("sidebar_nodes_events"),
						onSelect: props.onOpenNodesView,
						overflow: true,
					},
				]}
				{...(props.onBack !== undefined
					? { back: { label: t.t("back_to_devices"), onBack: props.onBack } }
					: {})}
				headingLevel={1}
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
