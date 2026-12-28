"use client";

import type { DevicePreviewFrameMeta, DeviceTargetDescriptor } from "@tsukaima/contracts";
import {
	Button,
	Dialog,
	DialogContent,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	KeyValue,
	RunLedger,
	Tag,
	TextLink,
	usePluginI18n,
	type KeyValueItem,
} from "@tsukaima/sdk/ui";
import { Unplug } from "lucide-react";
import { useEffect, useState } from "react";
import type { ConnectedDeviceNodeSummary, DeviceEventRecord } from "./config.ts";
import type { ConsoleStreamFps } from "./ui-console-protocol.ts";
import {
	deriveTargetLedgerSteps,
	formatRelativeTime,
	type OfflineDeviceEntry,
} from "./ui-device-data.ts";

const WIDE_QUERY = "(min-width: 75rem)";

export function useWideViewport(): boolean {
	const [wide, setWide] = useState(() =>
		typeof window === "undefined" || typeof window.matchMedia !== "function"
			? true
			: window.matchMedia(WIDE_QUERY).matches,
	);
	useEffect(() => {
		if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
		const mq = window.matchMedia(WIDE_QUERY);
		const onChange = () => setWide(mq.matches);
		setWide(mq.matches);
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, []);
	return wide;
}

function DeviceInspectorBody(props: {
	readonly allowedAppsText: string;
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
	const {
		allowedAppsText,
		events,
		fps,
		meta,
		node,
		offlineDevice,
		onDisconnectNode,
		onOpenNodesView,
		target,
	} = props;

	const ledger = target ? deriveTargetLedgerSteps(target, events, t) : null;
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
			value: formatRelativeTime(offlineDevice.lastSeenMs, t),
		});
	}

	return (
		<div className="flex flex-col gap-4">
			{ledger !== null && (ledger.goalTitle || ledger.steps.length > 0) ? (
				<div className="flex flex-col gap-3">
					{ledger.goalTitle ? (
						<p className="text-base font-medium text-ink">{ledger.goalTitle}</p>
					) : null}
					{ledger.steps.length > 0 ? (
						<RunLedger label={t.t("inspector_title")} steps={ledger.steps} />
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

export function DeviceInspectorPanel(props: {
	readonly allowedAppsText: string;
	readonly events: readonly DeviceEventRecord[];
	readonly fps: ConsoleStreamFps;
	readonly meta: DevicePreviewFrameMeta | null;
	readonly node: ConnectedDeviceNodeSummary | null;
	readonly offlineDevice: OfflineDeviceEntry | null;
	readonly onDisconnectNode: (nodeId: string) => void;
	readonly onOpenChange: (open: boolean) => void;
	readonly onOpenNodesView: () => void;
	readonly open: boolean;
	readonly target: DeviceTargetDescriptor | null;
	readonly wide: boolean;
}) {
	const t = usePluginI18n();
	const ledger = props.target ? deriveTargetLedgerSteps(props.target, props.events, t) : null;
	const goalHref = ledger?.goalId ? `/tasks/goals/${encodeURIComponent(ledger.goalId)}` : null;

	const headerAction = goalHref ? (
		<TextLink render={<a href={goalHref} />}>{t.t("inspector_open_goal")}</TextLink>
	) : null;

	const body = (
		<DeviceInspectorBody
			allowedAppsText={props.allowedAppsText}
			events={props.events}
			fps={props.fps}
			meta={props.meta}
			node={props.node}
			offlineDevice={props.offlineDevice}
			onDisconnectNode={props.onDisconnectNode}
			onOpenNodesView={props.onOpenNodesView}
			target={props.target}
		/>
	);

	if (props.wide) {
		if (!props.open) return null;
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

	return (
		<Dialog open={props.open} onOpenChange={props.onOpenChange}>
			<DialogContent
				title={
					<span className="flex items-center justify-between gap-3">
						<span>{t.t("inspector_title")}</span>
						{headerAction}
					</span>
				}
			>
				{body}
			</DialogContent>
		</Dialog>
	);
}
