"use client";

import {
	Banner,
	Button,
	EmptyState,
	PageHeader,
	usePluginI18n,
	type PageHeaderAction,
} from "@tsukaima/sdk/ui";
import { List, Minimize2, MonitorOff, OctagonX, PanelRight } from "lucide-react";
import type { ConnectedDeviceNodeSummary, DeviceEventRecord } from "./config.ts";
import { formatLastSeen, type OfflineDeviceEntry } from "./ui-device-data.ts";
import { DeviceInspectorPanel } from "./ui-device-inspector.tsx";
import { DeviceEmergencyStopButton } from "./ui-emergency-stop-button.tsx";

export function StageFullscreenBar(props: {
	readonly error: string | null;
	readonly onError: (message: string | null) => void;
	readonly onExit: () => void;
	readonly title: string;
}) {
	const t = usePluginI18n();
	return (
		<>
			<div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-sidebar px-4">
				<span className="truncate text-sm font-semibold text-ink">{props.title}</span>
				<div className="flex shrink-0 items-center gap-2">
					<DeviceEmergencyStopButton onError={props.onError} />
					<Button leadingIcon={<Minimize2 />} size="sm" variant="secondary" onClick={props.onExit}>
						{t.t("fullscreen_exit")}
					</Button>
				</div>
			</div>
			{props.error !== null ? (
				<Banner
					title={t.t("emergency_stop_failed", { error: props.error })}
					tone="danger"
					variant="bar"
				/>
			) : null}
		</>
	);
}

export function OfflineTargetStage(props: {
	readonly allowedAppsText: string;
	readonly disconnected: boolean;
	readonly events: readonly DeviceEventRecord[];
	readonly inspectorOpen?: boolean;
	readonly offlineDevice: OfflineDeviceEntry;
	readonly onBack?: () => void;
	readonly onDisconnectNode: (nodeId: string) => void;
	readonly onEmergencyStop: () => void;
	readonly onOpenConnections: () => void;
	readonly onOpenNodesView: () => void;
	readonly onToggleInspector?: () => void;
}) {
	const t = usePluginI18n();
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
		...(props.onToggleInspector !== undefined
			? [
					{
						icon: <PanelRight />,
						id: "inspector-toggle",
						label: t.t("toolbar_toggle_panel"),
						onSelect: props.onToggleInspector,
						pressed: props.inspectorOpen === true,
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
				allowedAppsText={props.allowedAppsText}
				disconnected={props.disconnected}
				events={props.events}
				fps={5}
				meta={null}
				node={null as ConnectedDeviceNodeSummary | null}
				offlineDevice={props.offlineDevice}
				onDisconnectNode={props.onDisconnectNode}
				onOpenNodesView={props.onOpenNodesView}
				target={null}
			/>
		</div>
	);
}

export function EmptyTargetStage(props: {
	readonly onBack?: () => void;
	readonly onEmergencyStop: () => void;
	readonly onOpenConnections: () => void;
	readonly onOpenNodesView: () => void;
}) {
	const t = usePluginI18n();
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
