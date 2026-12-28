"use client";

import type { McpServerSnapshot } from "@tsukaima/contracts";
import {
	ConfirmDialog,
	EmptyState,
	Input,
	PluginPage,
	PluginSection,
	definePluginUi,
	usePluginI18n,
	usePluginNavigation,
	usePluginPanel,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Search, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { i18n } from "./i18n.ts";
import { MCP_PLUGIN_ID } from "./manifest.ts";
import { McpServerForm } from "./ui-form.tsx";
import { blankForm, buildServerInput, countFormDiffs, formFromSnapshot } from "./ui-helpers.ts";
import { McpServerDetailView } from "./ui-server-detail.tsx";
import { McpServerRow } from "./ui-server-row.tsx";
import { MCP_SERVERS_CHANGED_EVENT, McpSidebar } from "./ui-sidebar.tsx";
import type { FormState } from "./ui-types.ts";

const rpc = (method: string): string => `${MCP_PLUGIN_ID}.${method}`;

const currentBrowserOrigin = (): string | undefined => {
	if (typeof globalThis.window === "undefined") return undefined;
	return globalThis.window.location?.origin || undefined;
};

const notifyServersChanged = (): void => {
	globalThis.window?.dispatchEvent(new Event(MCP_SERVERS_CHANGED_EVENT));
};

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
			notifyServersChanged();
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

	const navigateToServer = (serverId: string | undefined) => {
		const subView = serverId === undefined ? undefined : `server:${serverId}`;
		if (navigation.navigate !== undefined) {
			navigation.navigate("servers", subView);
			return;
		}
		navigation.setActivePanelId("servers");
		navigation.setSubView(subView);
	};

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
					allowedTools: nextAllowed,
					deferred: server.deferred,
					disabledTools: [...nextDisabled],
					enabled: server.enabled,
					id: server.id,
					name: server.name,
					scope: server.scope,
					surface: server.surface,
					timeoutMs: server.timeoutMs,
					transport: server.transport,
				}),
			t.t("saved_title"),
		);
	};

	const openAllServerTools = async (server: McpServerSnapshot) => {
		await run(
			() =>
				panel.rpc.call(rpc("update"), {
					allowedTools: [],
					deferred: server.deferred,
					disabledTools: [],
					enabled: server.enabled,
					id: server.id,
					name: server.name,
					scope: server.scope,
					surface: server.surface,
					timeoutMs: server.timeoutMs,
					transport: server.transport,
				}),
			t.t("saved_title"),
		);
	};

	const updateServerAccess = async (
		server: McpServerSnapshot,
		patch: {
			readonly scope?: McpServerSnapshot["scope"];
			readonly surface?: McpServerSnapshot["surface"];
		},
	) => {
		await run(
			() =>
				panel.rpc.call(rpc("update"), {
					id: server.id,
					...(patch.scope === undefined ? {} : { scope: patch.scope }),
					...(patch.surface === undefined ? {} : { surface: patch.surface }),
				}),
			t.t("saved_title"),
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

	const focusedServer =
		focusedServerId === null ? undefined : servers.find((server) => server.id === focusedServerId);
	const filtered = servers.filter((server) => {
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

	const confirmDialog = (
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
				const deletedId = deleteTarget.id;
				setBusy(true);
				try {
					await panel.rpc.call(rpc("delete"), { id: deletedId });
					toast.success(t.t("deleted"));
					setDeleteTarget(null);
					if (focusedServerId === deletedId) navigateToServer(undefined);
					await refresh();
				} finally {
					setBusy(false);
				}
			}}
		/>
	);

	// P-PL-24: Self-framed detail view when a server is picked in the sidebar.
	if (view === "servers" && focusedServerId !== null && form.editingId !== focusedServerId) {
		if (focusedServer === undefined) {
			return (
				<div className="flex min-h-0 flex-1 items-center justify-center p-6">
					{loading ? (
						<p className="text-xs text-muted-foreground">{t.t("loading")}</p>
					) : (
						<EmptyState title={t.t("server_not_found")} />
					)}
					{confirmDialog}
				</div>
			);
		}
		return (
			<>
				<McpServerDetailView
					busy={busy}
					server={focusedServer}
					onAuthorize={() => void authorizeServer(focusedServer.id)}
					onBack={() => navigateToServer(undefined)}
					onClearOAuth={() =>
						void run(
							() => panel.rpc.call(rpc("clearOAuth"), { id: focusedServer.id }),
							t.t("oauth_cleared"),
						)
					}
					onCompleteOAuth={(value) => completeOAuthServer(focusedServer.id, value)}
					onDelete={() => setDeleteTarget(focusedServer)}
					onEdit={() => {
						const next = formFromSnapshot(focusedServer);
						setForm(next);
						setBaseline(next);
					}}
					onOpenAllTools={() => void openAllServerTools(focusedServer)}
					onReconnect={() =>
						void run(
							() => panel.rpc.call(rpc("reconnect"), { id: focusedServer.id }),
							t.t("reconnected"),
						)
					}
					onToggle={(enabled) =>
						void run(
							() => panel.rpc.call(rpc("toggle"), { enabled, id: focusedServer.id }),
							enabled ? t.t("server_enabled_toast") : t.t("server_disabled_toast"),
						)
					}
					onToggleTool={(toolName, enabled) =>
						void toggleServerTool(focusedServer, toolName, enabled)
					}
					onUpdateAccess={(patch) => void updateServerAccess(focusedServer, patch)}
				/>
				{confirmDialog}
			</>
		);
	}

	const formNode = (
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
	);

	// Editing a focused server while self-framed needs its own scrollable frame.
	if (view === "servers" && focusedServerId !== null && form.editingId === focusedServerId) {
		return (
			<div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 max-md:px-4">
				<div className="mx-auto w-full max-w-form">{formNode}</div>
				{confirmDialog}
			</div>
		);
	}

	return (
		<PluginPage
			description={t.t("description")}
			title={view === "add" ? t.t("panel_add") : t.t("title")}
		>
			{view === "add" || form.editingId !== undefined ? formNode : null}

			{view === "servers" ? (
				<PluginSection
					title={t.t("servers")}
					actions={
						<Input
							type="search"
							aria-label={t.t("search_hint")}
							placeholder={t.t("search_hint")}
							leadingIcon={<Search aria-hidden="true" />}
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
									onOpen={() => navigateToServer(server.id)}
									onToggle={(enabled) =>
										void run(
											() => panel.rpc.call(rpc("toggle"), { enabled, id: server.id }),
											enabled ? t.t("server_enabled_toast") : t.t("server_disabled_toast"),
										)
									}
								/>
							))}
						</div>
					)}
				</PluginSection>
			) : null}

			{confirmDialog}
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
	icon: "server",
	layout: "wide",
	pinnable: true,
	selfFramedSubView: (subView) => typeof subView === "string" && subView.startsWith("server:"),
	sidebar: { component: McpSidebar, mode: "custom" },
	surface: "workbench",
	panels: [
		{ component: McpServersPanel, icon: "server", id: "servers", title: (t) => t("panel_mcp") },
		{ component: McpAddPanel, icon: "settings", id: "add", title: (t) => t("panel_add") },
	],
});
