"use client";

import type {
	DevicePreviewFrameMeta,
	DeviceTargetDescriptor,
	GoalEvent,
	GoalRecord,
} from "@tsukaima/contracts";
import {
	Button,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	KeyValue,
	RunLedger,
	Tag,
	TextLink,
	usePluginI18n,
	usePluginInspector,
	type KeyValueItem,
	type LedgerStep,
	type StatusKey,
} from "@tsukaima/sdk/ui";
import { Unplug } from "lucide-react";
import type { ConnectedDeviceNodeSummary, DeviceEventRecord } from "./config.ts";
import type { ConsoleStreamFps } from "./ui-console-protocol.ts";
import {
	deriveTargetLedgerSteps,
	formatLastSeen,
	formatTimeClock,
	type OfflineDeviceEntry,
} from "./ui-device-data.ts";
import { useTargetGoal } from "./ui-device-hooks.tsx";

function goalEventState(event: GoalEvent): StatusKey {
	switch (event.eventType) {
		case "completed":
			return "ok";
		case "failed":
		case "budget_exhausted":
			return "bad";
		case "cancelled":
			return "off";
		case "pause_requested":
			return "pause";
		case "needs_attention":
		case "waiting":
		case "observation_requested":
			return "wait";
		case "step":
			return event.payload.ok === false ? "bad" : "ok";
		default:
			return "run";
	}
}

function goalEventTitle(event: GoalEvent): string {
	const summary = event.payload.summary;
	if (typeof summary === "string" && summary.trim().length > 0) return summary.trim();
	const reason = event.payload.reason;
	if (typeof reason === "string" && reason.trim().length > 0) return reason.trim();
	const message = event.payload.message;
	if (typeof message === "string" && message.trim().length > 0) return message.trim();
	return event.eventType;
}

function mapGoalEventsToLedger(
	_goal: GoalRecord,
	events: readonly GoalEvent[],
	t: ReturnType<typeof usePluginI18n>,
): LedgerStep[] {
	return events.slice(-8).map((ev) => ({
		id: ev.id,
		meta: formatTimeClock(Date.parse(ev.createdAt), t),
		state: goalEventState(ev),
		title: goalEventTitle(ev),
	}));
}

function DeviceInspectorBody(props: {
	readonly allowedAppsText: string;
	readonly disconnected: boolean;
	readonly events: readonly DeviceEventRecord[];
	readonly fps: ConsoleStreamFps;
	readonly goal: GoalRecord | null;
	readonly goalEvents: readonly GoalEvent[];
	readonly meta: DevicePreviewFrameMeta | null;
	readonly node: ConnectedDeviceNodeSummary | null;
	readonly offlineDevice: OfflineDeviceEntry | null;
	readonly onDisconnectNode: (nodeId: string) => void;
	readonly onOpenNodesView: () => void;
	readonly target: DeviceTargetDescriptor | null;
}) {
	const t = usePluginI18n();
	const {
		allowedAppsText,
		disconnected,
		events,
		fps,
		goal,
		goalEvents,
		meta,
		node,
		offlineDevice,
		onDisconnectNode,
		onOpenNodesView,
		target,
	} = props;

	const fallbackLedger = target ? deriveTargetLedgerSteps(target, events, t) : null;
	const activeGoalTitle = goal?.objective ?? fallbackLedger?.goalTitle;
	const ledgerSteps: LedgerStep[] =
		goal !== null && goalEvents.length > 0
			? mapGoalEventsToLedger(goal, goalEvents, t)
			: (fallbackLedger?.steps ?? []);

	const width = meta?.nativeResolution.width ?? target?.resolution.width;
	const height = meta?.nativeResolution.height ?? target?.resolution.height;

	const items: KeyValueItem[] = [];
	if (width !== undefined && height !== undefined) {
		items.push({
			id: "resolution",
			label: t.t("inspector_resolution"),
			value: `${width} × ${height}`,
		});
	}
	if (target !== null && target.capabilities.includes("frame.capture")) {
		items.push({
			id: "fps",
			label: t.t("inspector_framerate"),
			value: t.t("inspector_fps_value", { fps }),
		});
	}
	items.push({
		id: "allowed-apps",
		label: t.t("inspector_allowed_apps"),
		value: allowedAppsText,
	});
	if (offlineDevice?.lastSeenMs !== null && offlineDevice?.lastSeenMs !== undefined) {
		items.push({
			id: "last-seen",
			label: t.t("inspector_last_seen"),
			value: formatLastSeen(offlineDevice.lastSeenMs, t),
		});
	}

	return (
		<div className="flex flex-col gap-4">
			{activeGoalTitle || ledgerSteps.length > 0 ? (
				<div className="flex flex-col gap-3">
					{activeGoalTitle ? (
						<p className="text-base font-medium text-ink">{activeGoalTitle}</p>
					) : null}
					{ledgerSteps.length > 0 ? (
						<RunLedger label={t.t("inspector_title")} steps={ledgerSteps} />
					) : null}
				</div>
			) : (
				<p className="text-sm text-muted-foreground">{t.t("inspector_no_goal")}</p>
			)}

			<div className="flex flex-col gap-2 border-t border-border pt-4">
				<span className="text-sm font-semibold text-ink">{t.t("inspector_after_takeover")}</span>
				<p className="text-sm text-ink-soft">{t.t("inspector_after_takeover_body")}</p>
			</div>

			<div className="border-t border-border pt-2">
				<KeyValue items={items} />
			</div>

			<div className="border-t border-border pt-3">
				<Disclosure>
					<DisclosureTrigger className="flex w-full items-center gap-1.5 rounded-sm py-1 text-start text-sm font-medium text-ink-soft hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
						<span>{t.t("inspector_node_section")}</span>
					</DisclosureTrigger>
					<DisclosurePanel className="mt-2 flex flex-col gap-2 ps-4">
						{node !== null ? (
							<div className="flex flex-col gap-1.5">
								<div className="flex items-center justify-between gap-2">
									<span className="truncate text-sm font-medium text-ink">{node.nodeName}</span>
									{node.builtin ? (
										<Tag>{t.t("builtin_host_badge")}</Tag>
									) : (
										<Button
											disabled={disconnected}
											leadingIcon={<Unplug />}
											size="sm"
											variant="ghost"
											onClick={() => onDisconnectNode(node.nodeId)}
										>
											{t.t("disconnect_node")}
										</Button>
									)}
								</div>
								<span className="truncate font-mono text-xs text-muted-foreground">
									{node.nodeId} · v{node.version}
									{node.hostname ? ` · ${node.hostname}` : ""}
								</span>
							</div>
						) : null}
						<TextLink onClick={onOpenNodesView}>{t.t("inspector_open_nodes_view")}</TextLink>
					</DisclosurePanel>
				</Disclosure>
			</div>
		</div>
	);
}

/**
 * Device right panel backed by the host `usePluginInspector()` frame (docked/drawer/sheet)
 * and `usePluginGoals()` read-only API. Falls back to a docked `<aside>` when rendered
 * outside the WebUI host (e.g., standalone SSR unit tests).
 */
export function DeviceInspectorPanel(props: {
	readonly allowedAppsText: string;
	readonly disconnected: boolean;
	readonly events: readonly DeviceEventRecord[];
	readonly fps: ConsoleStreamFps;
	readonly meta: DevicePreviewFrameMeta | null;
	readonly node: ConnectedDeviceNodeSummary | null;
	readonly offlineDevice: OfflineDeviceEntry | null;
	readonly onDisconnectNode: (nodeId: string) => void;
	readonly onOpenNodesView: () => void;
	readonly target: DeviceTargetDescriptor | null;
}) {
	const t = usePluginI18n();
	const inspector = usePluginInspector();
	const targetGoal = useTargetGoal(props.target?.targetId ?? null);
	const fallbackLedger = props.target
		? deriveTargetLedgerSteps(props.target, props.events, t)
		: null;
	const goalId = targetGoal.goal?.id ?? fallbackLedger?.goalId;
	const goalHref = goalId ? `/tasks/goals/${encodeURIComponent(goalId)}` : null;

	const headerAction = goalHref ? (
		<TextLink render={<a href={goalHref} />}>{t.t("inspector_open_goal")}</TextLink>
	) : null;

	const body = (
		<DeviceInspectorBody
			allowedAppsText={props.allowedAppsText}
			disconnected={props.disconnected}
			events={props.events}
			fps={props.fps}
			goal={targetGoal.goal}
			goalEvents={targetGoal.events}
			meta={props.meta}
			node={props.node}
			offlineDevice={props.offlineDevice}
			onDisconnectNode={props.onDisconnectNode}
			onOpenNodesView={props.onOpenNodesView}
			target={props.target}
		/>
	);

	if (inspector !== undefined) {
		const HostInspector = inspector.Component;
		return (
			<HostInspector actions={headerAction} title={t.t("inspector_title")}>
				<div className="p-4">{body}</div>
			</HostInspector>
		);
	}

	return (
		<aside
			aria-label={t.t("inspector_title")}
			className="flex w-inspector shrink-0 flex-col overflow-hidden border-s border-border bg-sidebar"
		>
			<div className="flex h-14 shrink-0 items-center justify-between gap-2 border-b border-border px-4">
				<span className="text-base font-semibold text-ink">{t.t("inspector_title")}</span>
				{headerAction}
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto p-4">{body}</div>
		</aside>
	);
}
