"use client";

import type { McpServerSnapshot } from "@tsukaima/contracts";
import {
	ConfirmDialog,
	EmptyState,
	Input,
	PluginPage,
	PluginSection,
	StatGrid,
	definePluginUi,
	usePluginI18n,
	usePluginNavigation,
	usePluginPanel,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { i18n } from "./i18n.ts";
import { MCP_PLUGIN_ID } from "./manifest.ts";
import { McpServerForm } from "./ui-form.tsx";
import {
	blankForm,
	buildServerInput,
	countFormDiffs,
	formFromSnapshot,
} from "./ui-helpers.ts";
import { McpServerRow } from "./ui-server-row.tsx";
import { McpSidebar } from "./ui-sidebar.tsx";
import type { FormState } from "./ui-types.ts";

const rpc = (method: string): string => `${MCP_PLUGIN_ID}.${method}`;

function currentBrowserOrigin(): string | undefined {
	if (typeof globalThis.window === "undefined") return undefined;
	const origin = globalThis.window.location?.origin;
	return origin && origin.length > 0 ? origin : undefined;
}

function McpPanel(props?: { readonly view?: "add" | "servers" }) {
	const navigation = usePluginNavigation();
	const view = props?.view ?? (navigation.activePanelId === "add" ? "add" : "servers");
	const focusedServerId = (navigation.subView ?? "").startsWith("server:")
		? (navigation.subView ?? "").slice(7)
		: null;
	const t = usePluginI18n();
	const panel = usePluginPanel();
	const toast = usePluginToast();
	const [servers, setServers] = useState<readonly McpServerSnapshot[]>([]);
	const [form, setForm] = useState<FormState>(blankForm);
	const [baseline, setBaseline] = useState<FormState>(blankForm);
	const [search, setSearch] = useState("");
	const [busy, setBusy] = useState(false);
	const [loading, setLoading] = useState(true);
	const [deleteTarget, setDeleteTarget] = useState<McpServerSnapshot | null>(null);

	const refresh = async (): Promise<void> => {
		setLoading(true);
		try {
			const result = await panel.rpc.call<{ servers?: readonly McpServerSnapshot[] }>(rpc("list"));
			setServers(result.servers ?? []);
		} catch (error) {
			toast.error(t.t("action_failed"), String(error));
		} finally {
			setLoading(false);
		}
	};

	useEffect(() => {
		void refresh();
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	useEffect(() => {
		if (typeof globalThis.window === "undefined") return;
		const onMessage = (event: MessageEvent) => {
			if (event.origin !== globalThis.window.location.origin) return;
			const data = event.data as {
				readonly error?: string;
				readonly ok?: boolean;
				readonly type?: string;
			} | null;
			if (!data || data.type !== "tsukaima:mcp-oauth-callback") return;
			if (data.ok) {
				toast.success(t.t("oauth_completed"));
			} else {
				toast.error(t.t("action_failed"), data.error ?? "");
			}
			void refresh();
		};
		globalThis.window.addEventListener("message", onMessage);
		return () => globalThis.window.removeEventListener("message", onMessage);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const run = async (operation: () => Promise<unknown>, success: string): Promise<boolean> => {
		setBusy(true);
		try {
			await operation();
			toast.success(success);
			await refresh();
			return true;
		} catch (error) {
			toast.error(t.t("action_failed"), String(error));
			return false;
		} finally {
			setBusy(false);
		}
	};

	const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
		setForm((current) => ({ ...current, [key]: value }));

	const authorizeServer = async (id: string) => {
		setBusy(true);
		try {
			const origin = currentBrowserOrigin();
			const snapshot = await panel.rpc.call<McpServerSnapshot>(rpc("startOAuth"), {
				...(origin === undefined ? {} : { callbackOrigin: origin }),
				id,
			});
			const authUrl = snapshot.oauth?.authorizationUrl;
			if (authUrl !== undefined && typeof globalThis.window !== "undefined") {
				globalThis.window.open(authUrl, "tsukaima-mcp-oauth", "width=620,height=740");
				toast.info(t.t("oauth_started"));
			} else if (snapshot.state === "connected") {
				toast.success(t.t("oauth_completed"));
			}
			await refresh();
		} catch (error) {
			toast.error(t.t("action_failed"), String(error));
		} finally {
			setBusy(false);
		}
	};

	const completeOAuthServer = async (id: string, value: string): Promise<boolean> => {
		const looksLikeUrl = /^https?:\/\//iu.test(value);
		return run(
			() =>
				panel.rpc.call(rpc("completeOAuth"), {
					...(looksLikeUrl ? { callbackUrl: value } : { code: value }),
					id,
				}),
			t.t("oauth_completed"),
		);
	};

	const toggleServerTool = async (server: McpServerSnapshot, toolName: string, enabled: boolean) => {
		const nextDisabled = new Set(server.disabledTools);
		const nextAllowed = [...server.allowedTools];
		if (enabled) {
			nextDisabled.delete(toolName);
			if (nextAllowed.length > 0 && !nextAllowed.includes(toolName)) {
				nextAllowed.push(toolName);
			}
		} else {
			nextDisabled.add(toolName);
		}
		await run(
			() =>
				panel.rpc.call(rpc("update"), {
					...(nextAllowed.length === 0 ? {} : { allowedTools: nextAllowed }),
					deferred: server.deferred,
					...(nextDisabled.size === 0 ? {} : { disabledTools: [...nextDisabled] }),
					enabled: server.enabled,
					id: server.id,
					name: server.name,
					scope: server.scope,
					surface: server.surface,
					timeoutMs: server.timeoutMs,
					transport: server.transport,
				}),
			t.t("saved"),
		);
	};

	const save = async (): Promise<boolean> => {
		const input = buildServerInput(form);
		const id = form.editingId;
		const saved =
			id === undefined
				? await run(
						() =>
							panel.rpc.call(rpc("create"), {
								...input,
								...(form.id.trim() === "" ? {} : { id: form.id.trim() }),
							}),
						t.t("saved"),
					)
				: await run(() => panel.rpc.call(rpc("update"), { ...input, id }), t.t("saved"));
		if (saved) {
			const reset = blankForm();
			setForm(reset);
			setBaseline(reset);
		}
		return saved;
	};

	const filtered = servers.filter((server) => {
		if (focusedServerId !== null && server.id !== focusedServerId) return false;
		const query = search.trim().toLowerCase();
		if (query.length === 0) return true;
		return (
			server.id.toLowerCase().includes(query) ||
			server.name.toLowerCase().includes(query) ||
			server.tools.some((tool) => tool.name.toLowerCase().includes(query))
		);
	});
	const noServers = servers.length === 0;
	const dirtyCount = countFormDiffs(form, baseline);

	return (
		<PluginPage
			description={t.t("description")}
			title={view === "add" ? t.t("panel_add") : t.t("title")}
		>
			{view === "servers" ? (
				<PluginSection title={t.t("overview")}>
					<div className="p-4">
						<StatGrid
							items={[
								{ label: t.t("servers"), value: servers.length },
								{
									label: t.t("state_connected"),
									value: servers.filter((server) => server.state === "connected").length,
								},
								{
									label: t.t("tools"),
									value: servers.reduce((total, server) => total + server.tools.length, 0),
								},
							]}
						/>
					</div>
				</PluginSection>
			) : null}

			{view === "add" || form.editingId !== undefined ? (
				<McpServerForm
					busy={busy}
					dirtyCount={dirtyCount}
					form={form}
					onCancelEdit={() => {
						const reset = blankForm();
						setForm(reset);
						setBaseline(reset);
					}}
					onDiscard={() => setForm(baseline)}
					onSave={save}
					set={set}
				/>
			) : null}

			{view === "servers" ? (
				<PluginSection
					title={t.t("servers")}
					actions={
						<Input
							type="search"
							aria-label={t.t("search_hint")}
							placeholder={t.t("search_hint")}
							value={search}
							onValueChange={setSearch}
						/>
					}
				>
					{loading && noServers ? (
						<p className="p-4 text-xs text-muted-foreground">{t.t("loading")}</p>
					) : filtered.length === 0 ? (
						<EmptyState title={noServers ? t.t("no_servers") : t.t("no_matches")} />
					) : (
						<div>
							{filtered.map((server) => (
								<McpServerRow
									key={server.id}
									busy={busy}
									server={server}
									onAuthorize={() => void authorizeServer(server.id)}
									onClearOAuth={() =>
										void run(
											() => panel.rpc.call(rpc("clearOAuth"), { id: server.id }),
											t.t("oauth_cleared"),
										)
									}
									onCompleteOAuth={(value) => completeOAuthServer(server.id, value)}
									onDelete={() => setDeleteTarget(server)}
									onEdit={() => {
										const next = formFromSnapshot(server);
										setForm(next);
										setBaseline(next);
									}}
									onReconnect={() =>
										void run(
											() => panel.rpc.call(rpc("reconnect"), { id: server.id }),
											t.t("reconnected"),
										)
									}
									onToggle={(enabled) =>
										void run(
											() => panel.rpc.call(rpc("toggle"), { enabled, id: server.id }),
											enabled ? t.t("state_connected") : t.t("state_disconnected"),
										)
									}
									onToggleTool={(toolName, enabled) =>
										void toggleServerTool(server, toolName, enabled)
									}
								/>
							))}
						</div>
					)}
				</PluginSection>
			) : null}

			<ConfirmDialog
				open={deleteTarget !== null}
				onOpenChange={(open) => {
					if (!open) setDeleteTarget(null);
				}}
				title={t.t("delete_server_title", { name: deleteTarget?.name ?? "" })}
				description={t.t("delete_server_description", {
					count: deleteTarget?.tools.length ?? 0,
				})}
				confirmLabel={t.t("delete_server_confirm")}
				confirmIcon={<Trash2 />}
				labels={{ cancel: t.t("delete_cancel") }}
				onConfirm={async () => {
					if (deleteTarget === null) return;
					setBusy(true);
					try {
						await panel.rpc.call(rpc("delete"), { id: deleteTarget.id });
						toast.success(t.t("deleted"));
						await refresh();
					} finally {
						setBusy(false);
					}
				}}
			/>
		</PluginPage>
	);
}

function McpServersPanel() {
	return <McpPanel view="servers" />;
}

function McpAddPanel() {
	return <McpPanel view="add" />;
}

export default definePluginUi({
	description: (t) => t("plugin_description"),
	displayName: (t) => t("plugin_name"),
	i18n,
	icon: "plug",
	layout: "wide",
	pinnable: true,
	sidebar: { component: McpSidebar, mode: "custom" },
	surface: "workbench",
	panels: [
		{ component: McpServersPanel, icon: "plug", id: "servers", title: (t) => t("panel_mcp") },
		{ component: McpAddPanel, icon: "settings", id: "add", title: (t) => t("panel_add") },
	],
});
