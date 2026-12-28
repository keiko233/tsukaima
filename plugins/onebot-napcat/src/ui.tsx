"use client";

import {
	Button,
	EmptyState,
	PluginConfigForm,
	PluginPage,
	PluginSection,
	StatGrid,
	StatusBadge,
	definePluginUi,
	usePluginConfig,
	usePluginI18n,
	usePluginNavigation,
	usePluginPanel,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { MessageCircle } from "lucide-react";
import { useState } from "react";
import { i18n } from "./i18n.ts";
import { ONEBOT_PLUGIN_ID } from "./manifest.ts";

/**
 * Plugin RPC methods are namespaced by plugin id on the host side. `usePluginRpc().call` passes
 * the method straight through, so the panel has to send the fully qualified name.
 */
const rpcName = (method: string): string => `${ONEBOT_PLUGIN_ID}.${method}`;

function ConnectionPanel() {
	const { status, refresh } = usePluginPanel();
	const navigation = usePluginNavigation();
	const i18nValue = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [busy, setBusy] = useState(false);
	const metrics = status?.metrics ?? {};
	const details = status?.details ?? {};
	const unconfigured = status?.code === "status_unconfigured";
	const statusState =
		status?.level === "ok"
			? "on"
			: unconfigured || status?.level === "warning"
				? "wait"
				: status?.level === "error"
					? "bad"
					: "unknown";
	const statusLabel = unconfigured
		? i18nValue.t("status_unconfigured")
		: status !== null && status.level === "ok"
			? i18nValue.t("status_connected")
			: i18nValue.t("status_disconnected");

	if (unconfigured) {
		return (
			<PluginPage
				description={i18nValue.t("connection_hint")}
				title={i18nValue.t("connection_title")}
			>
				<PluginSection>
					<EmptyState
						icon={<MessageCircle className="size-6" />}
						title={i18nValue.t("status_unconfigured")}
						description={i18nValue.t("status_line_unconfigured")}
						action={
							<Button
								variant="primary"
								onClick={() => {
									if (navigation.navigate !== undefined) {
										navigation.navigate("settings");
									} else {
										navigation.setActivePanelId("settings");
									}
								}}
							>
								{i18nValue.t("go_configure")}
							</Button>
						}
					/>
				</PluginSection>
			</PluginPage>
		);
	}

	return (
		<PluginPage
			actions={
				<>
					<StatusBadge state={statusState} label={statusLabel} />
					<Button
						loading={busy}
						size="sm"
						variant="secondary"
						onClick={async () => {
							setBusy(true);
							try {
								await rpc.call(rpcName("reconnect"));
								toast.success(i18nValue.t("reconnect_started"));
								await refresh();
							} catch (error) {
								toast.error(i18nValue.t("reconnect_failed"), String(error));
							} finally {
								setBusy(false);
							}
						}}
					>
						{i18nValue.t("reconnect")}
					</Button>
				</>
			}
			description={i18nValue.t("connection_hint")}
			title={i18nValue.t("connection_title")}
		>
			<StatGrid
				items={[
					{ label: i18nValue.t("events"), value: String(metrics.events ?? "—") },
					{ label: i18nValue.t("reconnects"), value: String(metrics.reconnects ?? "—") },
					{
						label: i18nValue.t("endpoint"),
						value:
							typeof details.endpoint === "string" && details.endpoint.trim().length > 0
								? details.endpoint
								: i18nValue.t("unset"),
					},
				]}
			/>
		</PluginPage>
	);
}

function SettingsPanel() {
	const i18nValue = usePluginI18n();
	const { plugin } = usePluginPanel();
	const config = usePluginConfig();
	return (
		<PluginPage description={i18nValue.t("settings_hint")} title={i18nValue.t("panel_settings")}>
			<PluginSection>
				<PluginConfigForm
					groups={[
						{
							keys: ["mode", "wsUrl", "accessToken", "host", "port", "channelId", "botAccountId"],
							titleKey: "group_connection",
						},
						{
							keys: [
								"replyAsQuote",
								"nativeSticker",
								"splitMaxChars",
								"sendIntervalMs",
								"pendingGraceMs",
								"pttToText",
								"forwardExpand",
							],
							titleKey: "group_behaviour",
						},
						{
							keys: [
								"groupManage",
								"selfManage",
								"deleteGroupFile",
								"rawActionAllowlist",
								"adminUsers",
								"adminTitles",
							],
							titleKey: "group_permissions",
						},
						{
							keys: ["reconnect", "actionTimeoutMs"],
							titleKey: "group_network",
						},
					]}
					labels={{
						configured: i18nValue.t("configured"),
						configuredBadge: i18nValue.t("configured_badge"),
						save: i18nValue.t("save"),
						unset: i18nValue.t("unset"),
					}}
					name={i18nValue.t("plugin_name")}
					onSave={config.save}
					saving={config.saving}
					schema={plugin.configSchema}
					secretKeys={plugin.secretKeys}
					secretsSet={config.secretsSet}
					translate={(key) => i18nValue.t(key)}
					value={config.value}
				/>
			</PluginSection>
		</PluginPage>
	);
}

export default definePluginUi({
	description: (t) => t("plugin_description"),
	displayName: (t) => t("plugin_name"),
	i18n,
	icon: "message-circle",
	layout: "narrow",
	sidebar: { mode: "none" },
	surface: "channel",
	panels: [
		{
			component: ConnectionPanel,
			icon: "message-circle",
			id: "connection",
			title: (t) => t("panel_connection"),
		},
		{
			component: SettingsPanel,
			icon: "settings",
			id: "settings",
			rendersConfig: true,
			title: (t) => t("panel_settings"),
		},
	],
});
