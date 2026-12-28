"use client";

import type { DeviceTargetDescriptor } from "@tsukaima/contracts";
import {
	Banner,
	Button,
	EmptyState,
	KeyValue,
	SettingsGroup,
	Tag,
	usePluginConnection,
	usePluginI18n,
} from "@tsukaima/sdk/ui";
import { Gamepad2, Unplug } from "lucide-react";
import type { DeviceControlSnapshot } from "./config.ts";
import { getBrowserWindow } from "./ui-browser-window.ts";
import { formatTimeClock } from "./ui-device-data.ts";
import { DeviceTargetCard } from "./ui-target-card.tsx";

export function DeviceNodesEventsView(props: {
	readonly onConnectClick: () => void;
	readonly onDisconnectNode: (nodeId: string) => void;
	readonly onOpenConsole: (target: DeviceTargetDescriptor) => void;
	readonly snapshot: DeviceControlSnapshot | null;
}) {
	const t = usePluginI18n();
	const disconnected = usePluginConnection()?.disconnected === true;
	const { onConnectClick, onDisconnectNode, onOpenConsole, snapshot } = props;
	const nodes = snapshot?.nodes ?? [];
	const targetCount = nodes.reduce((acc, node) => acc + node.targets.length, 0);
	const watchers = snapshot?.watchers ?? [];
	const events = snapshot?.events ?? [];

	return (
		<div className="mx-auto flex w-full max-w-wide flex-col gap-6 px-4 py-5 sm:px-6">
			{snapshot?.listenEndpoint ? (
				<Banner title={t.t("gateway_endpoint")} tone="info">
					<code className="font-mono text-xs">{snapshot.listenEndpoint}</code>
				</Banner>
			) : (
				<Banner tone="warning" title={t.t("gateway_inactive")} />
			)}

			{getBrowserWindow()?.isSecureContext === false &&
			nodes.some((node) =>
				node.targets.some((target) => target.capabilities.includes("frame.capture")),
			) ? (
				<Banner tone="info" title={t.t("viewer_https_notice")} />
			) : null}

			<SettingsGroup>
				<div className="px-4 py-2">
					<KeyValue
						items={[
							{ id: "nodes", label: t.t("stat_nodes"), mono: true, value: nodes.length },
							{ id: "targets", label: t.t("stat_targets"), mono: true, value: targetCount },
							{ id: "watchers", label: t.t("stat_watchers"), mono: true, value: watchers.length },
							{
								id: "autopilots",
								label: t.t("stat_autopilots"),
								mono: true,
								value: snapshot?.activeAutopilots ?? 0,
							},
						]}
					/>
				</div>
			</SettingsGroup>

			<SettingsGroup title={t.t("section_nodes")}>
				{nodes.length === 0 ? (
					<EmptyState
						action={
							<Button size="sm" variant="primary" onClick={onConnectClick}>
								{t.t("nav_bridges")}
							</Button>
						}
						description={t.t("empty_nodes_desc")}
						icon={<Gamepad2 aria-hidden="true" className="size-6" />}
						title={t.t("empty_nodes_title")}
					/>
				) : (
					<div className="divide-y divide-border">
						{nodes.map((node) => (
							<div key={node.nodeId} className="flex flex-col gap-2 px-4 py-3">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="min-w-0">
										<div className="text-base font-medium text-ink">{node.nodeName}</div>
										<div className="truncate font-mono text-xs text-muted-foreground">
											{node.nodeId} · v{node.version}
											{node.hostname ? ` · ${node.hostname}` : ""}
											{node.authActorId ? ` · ${node.authActorId}` : ""}
										</div>
									</div>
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
								<div>
									{node.targets.map((target) => (
										<DeviceTargetCard
											key={target.targetId}
											target={target}
											onOpenConsole={onOpenConsole}
										/>
									))}
								</div>
							</div>
						))}
					</div>
				)}
			</SettingsGroup>

			<SettingsGroup title={t.t("section_events")}>
				{events.length === 0 ? (
					<p className="px-4 py-3 text-sm text-muted-foreground">{t.t("empty_events")}</p>
				) : (
					<div className="divide-y divide-border">
						{events.slice(-12).map((ev) => (
							<div
								key={ev.id}
								className="flex flex-wrap items-baseline justify-between gap-2 px-4 py-2.5 text-sm"
							>
								<span className="font-mono text-xs text-muted-foreground">
									[{ev.kind}] {ev.targetId}
								</span>
								<span className="flex items-center gap-3 text-ink-soft">
									<span>{ev.detail}</span>
									<span className="text-xs text-muted-foreground tabular-nums">
										{formatTimeClock(ev.occurredAtMs, t)}
									</span>
								</span>
							</div>
						))}
					</div>
				)}
			</SettingsGroup>
		</div>
	);
}
