"use client";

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
	usePluginPanel,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Gamepad2, OctagonAlert, Unplug } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import { i18n } from "./i18n.ts";
import {
	DEVICE_DISCONNECT_NODE_RPC,
	DEVICE_EMERGENCY_STOP_RPC,
	DEVICE_SNAPSHOT_RPC,
	deviceControlManifest,
} from "./manifest.ts";
import { DeviceHostAdbSection } from "./ui-adb-section.tsx";
import { DeviceHostLinuxSshSection } from "./ui-linux-ssh-section.tsx";
import { DeviceTokensSection } from "./ui-tokens-section.tsx";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function DeviceOverviewPanel() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [snapshot, setSnapshot] = useState<DeviceControlSnapshot | null>(null);
	const [stopping, setStopping] = useState(false);

	const loadSnapshot = useCallback(async () => {
		try {
			const next = await rpc.call<DeviceControlSnapshot>(DEVICE_SNAPSHOT_RPC);
			if (next !== null && typeof next === "object" && Array.isArray(next.nodes)) {
				setSnapshot(next);
			}
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		}
	}, [rpc, t, toast]);

	useEffect(() => {
		void loadSnapshot();
	}, [loadSnapshot]);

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

	const nodes = snapshot?.nodes ?? [];
	const targetCount = nodes.reduce((acc, node) => acc + node.targets.length, 0);
	const watchers = snapshot?.watchers ?? [];
	const events = snapshot?.events ?? [];

	return (
		<PluginPage
			description={t.t("plugin_description")}
			title={t.t("panel_overview")}
			actions={
				<Button
					disabled={stopping}
					size="sm"
					variant="danger"
					onClick={() => void triggerEmergencyStop()}
				>
					<OctagonAlert className="size-3.5" />
					{t.t("emergency_stop")}
				</Button>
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

			<StatGrid
				items={[
					{ label: t.t("stat_nodes"), value: nodes.length },
					{ label: t.t("stat_targets"), value: targetCount },
					{ label: t.t("stat_watchers"), value: watchers.length },
					{ label: t.t("stat_autopilots"), value: snapshot?.activeAutopilots ?? 0 },
				]}
			/>

			<DeviceHostAdbSection onSnapshotChange={setSnapshot} />

			<DeviceHostLinuxSshSection onSnapshotChange={setSnapshot} />

			<DeviceTokensSection listenEndpoint={snapshot?.listenEndpoint ?? null} />

			<PluginSection title={t.t("section_nodes")}>
				{nodes.length === 0 ? (
					<EmptyState
						description={t.t("empty_nodes_desc")}
						icon={<Gamepad2 className="size-6" />}
						title={t.t("empty_nodes_title")}
					/>
				) : (
					<div className="space-y-3">
						{nodes.map((node) => (
							<div key={node.nodeId} className="space-y-2 rounded-lg border border-border/70 p-3">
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
								<div className="space-y-1.5">
									{node.targets.map((target) => (
										<div
											key={target.targetId}
											className="flex flex-wrap items-center justify-between gap-2 rounded bg-muted/40 px-2.5 py-1.5 text-xs"
										>
											<div>
												<span className="font-medium">{target.label}</span>{" "}
												<code className="font-mono text-[11px] text-muted-foreground">
													({target.targetId} · {target.resolution.width}x{target.resolution.height})
												</code>
											</div>
											<div className="flex flex-wrap gap-1">
												{target.autopilot?.active ? (
													<span className="rounded bg-primary/15 px-1.5 py-0.5 font-medium text-primary">
														{t.t("autopilot_active")}
													</span>
												) : null}
												{target.capabilities.map((cap) => (
													<code
														key={cap}
														className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px]"
													>
														{cap}
													</code>
												))}
											</div>
										</div>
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
		</PluginPage>
	);
}

export default definePluginUi({
	description: (t) => t("plugin_description"),
	displayName: (t) => t("plugin_name"),
	i18n,
	icon: "terminal",
	panels: [
		{
			component: DeviceOverviewPanel,
			icon: "activity",
			id: "overview",
			title: (t) => t("panel_overview"),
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
