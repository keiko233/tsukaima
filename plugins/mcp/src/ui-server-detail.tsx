"use client";

import type { McpServerSnapshot } from "@tsukaima/contracts";
import {
	Banner,
	Button,
	EmptyState,
	Input,
	PageHeader,
	PreferenceRow,
	SettingsGroup,
	StatusIcon,
	Switch,
	usePluginI18n,
	type PageHeaderAction,
	type StatusKey,
} from "@tsukaima/sdk/ui";
import { ExternalLink, Pencil, RefreshCw, Search, ShieldOff, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

const COMPACT_QUERY = "(max-width: 767px)";

function useCompactMedia(): boolean {
	const [compact, setCompact] = useState(() => {
		if (typeof globalThis.window === "undefined" || typeof globalThis.window.matchMedia !== "function") {
			return false;
		}
		return globalThis.window.matchMedia(COMPACT_QUERY).matches;
	});
	useEffect(() => {
		if (typeof globalThis.window === "undefined" || typeof globalThis.window.matchMedia !== "function") {
			return;
		}
		const media = globalThis.window.matchMedia(COMPACT_QUERY);
		setCompact(media.matches);
		const onChange = (event: MediaQueryListEvent) => setCompact(event.matches);
		media.addEventListener("change", onChange);
		return () => media.removeEventListener("change", onChange);
	}, []);
	return compact;
}

function serverStatusKey(state: McpServerSnapshot["state"]): StatusKey {
	if (state === "connected") return "on";
	if (state === "error") return "bad";
	if (state === "connecting") return "run";
	if (state === "auth_required") return "wait";
	if (state === "disconnected") return "off";
	return "unknown";
}

function stateLabel(t: (key: string) => string, state: McpServerSnapshot["state"]): string {
	if (state === "connected") return t("state_connected");
	if (state === "connecting") return t("state_connecting");
	if (state === "auth_required") return t("server_meta_auth_expired");
	if (state === "error") return t("state_error");
	return t("state_disconnected");
}

function isToolEnabled(server: McpServerSnapshot, toolName: string): boolean {
	if (server.disabledTools.includes(toolName)) return false;
	if (server.allowedTools.length > 0) return server.allowedTools.includes(toolName);
	return true;
}

/**
 * Self-framed MCP server detail view (P-PL-24, PluginDetail board).
 * Replaces the outer plugin header with the server's own header, sign-in banner when needed,
 * immediately open searchable tool list with 全部开放, and stored-only "谁能用" controls.
 */
export function McpServerDetailView({
	busy,
	onAuthorize,
	onBack,
	onClearOAuth,
	onCompleteOAuth,
	onDelete,
	onEdit,
	onOpenAllTools,
	onReconnect,
	onToggle,
	onToggleTool,
	onUpdateAccess,
	server,
}: {
	readonly busy: boolean;
	readonly onAuthorize: () => void;
	readonly onBack?: () => void;
	readonly onClearOAuth: () => void;
	readonly onCompleteOAuth: (input: string) => Promise<boolean>;
	readonly onDelete: () => void;
	readonly onEdit: () => void;
	readonly onOpenAllTools: () => void;
	readonly onReconnect: () => void;
	readonly onToggle: (enabled: boolean) => void;
	readonly onToggleTool: (toolName: string, enabled: boolean) => void;
	readonly onUpdateAccess: (patch: {
		readonly scope?: McpServerSnapshot["scope"];
		readonly surface?: McpServerSnapshot["surface"];
	}) => void;
	readonly server: McpServerSnapshot;
}) {
	const t = usePluginI18n();
	const compact = useCompactMedia();
	const [toolQuery, setToolQuery] = useState("");
	const [callbackInput, setCallbackInput] = useState("");

	const endpoint =
		server.transport.type === "stdio" ? server.transport.command : server.transport.url;
	const statusKey = serverStatusKey(server.state);
	const statusText = stateLabel(t.t, server.state);
	const oauth = server.oauth;
	const showClearOAuth =
		oauth !== undefined &&
		(oauth.status === "authorized" ||
			oauth.status === "pending" ||
			oauth.status === "error" ||
			oauth.clientId !== undefined);

	const openToolsCount = useMemo(
		() => server.tools.filter((tool) => isToolEnabled(server, tool.name)).length,
		[server],
	);
	const allToolsOpen = server.tools.length > 0 && openToolsCount === server.tools.length;
	const filteredTools = useMemo(() => {
		const query = toolQuery.trim().toLowerCase();
		if (query.length === 0) return server.tools;
		return server.tools.filter(
			(tool) =>
				tool.name.toLowerCase().includes(query) ||
				(tool.description ?? "").toLowerCase().includes(query),
		);
	}, [server.tools, toolQuery]);

	const chatEnabled = server.surface === "both" || server.surface === "chat";
	const workspaceEnabled = server.surface === "both" || server.surface === "workspace";
	const adminOnly = server.scope === "admin";

	const handleToggleSurface = (which: "chat" | "workspace", checked: boolean) => {
		const nextChat = which === "chat" ? checked : chatEnabled;
		const nextWorkspace = which === "workspace" ? checked : workspaceEnabled;
		if (!nextChat && !nextWorkspace) return;
		const nextSurface: McpServerSnapshot["surface"] =
			nextChat && nextWorkspace ? "both" : nextChat ? "chat" : "workspace";
		onUpdateAccess({ surface: nextSurface });
	};

	const actions: PageHeaderAction[] = [
		{
			id: "edit",
			label: t.t("edit"),
			icon: <Pencil aria-hidden="true" />,
			disabled: busy,
			onSelect: onEdit,
		},
		{
			id: "reconnect",
			label: t.t("reconnect"),
			icon: <RefreshCw aria-hidden="true" />,
			disabled: busy || !server.enabled,
			overflow: true,
			onSelect: onReconnect,
		},
		...(showClearOAuth
			? [
					{
						id: "clear-oauth",
						label: t.t("oauth_clear"),
						icon: <ShieldOff aria-hidden="true" />,
						disabled: busy,
						overflow: true,
						onSelect: onClearOAuth,
					},
				]
			: []),
		{
			id: "delete",
			label: t.t("delete"),
			icon: <Trash2 aria-hidden="true" />,
			destructive: true,
			disabled: busy,
			overflow: true,
			onSelect: onDelete,
		},
	];

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
			<PageHeader
				title={server.name}
				{...(compact && onBack !== undefined
					? { back: { label: t.t("server_back_to_list"), onBack } }
					: {})}
				meta={[
					<span key="status" className="inline-flex items-center gap-1.5">
						<StatusIcon state={statusKey} size={14} label={statusText} />
						<span className={server.state === "auth_required" ? "text-warning" : undefined}>
							{statusText}
						</span>
					</span>,
					<span key="endpoint" className="break-all font-mono">
						{endpoint}
					</span>,
				]}
				actions={actions}
				extraInline
				extra={
					<label className="inline-flex items-center gap-2 text-sm text-ink-soft">
						<span className="max-md:sr-only">{t.t("enabled")}</span>
						<Switch
							aria-label={t.t("enable")}
							checked={server.enabled}
							disabled={busy}
							onCheckedChange={onToggle}
						/>
					</label>
				}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto flex w-full max-w-wide flex-col gap-6 px-6 py-5 max-md:px-4">
					{server.state === "auth_required" ? (
						<Banner
							tone="warning"
							variant="block"
							title={t.t("server_auth_banner_title")}
							action={
								oauth?.grantType === "authorization_code" || oauth === undefined ? (
									<Button
										disabled={busy || !server.enabled}
										size="sm"
										variant="primary"
										onClick={onAuthorize}
									>
										{t.t("server_auth_banner_action")}
									</Button>
								) : undefined
							}
						>
							<div className="space-y-2">
								<p>{t.t("server_auth_banner_description")}</p>
								{oauth?.status === "pending" && oauth.authorizationUrl !== undefined ? (
									<div className="space-y-1.5 pt-1">
										<a
											className="inline-flex items-center gap-1 text-xs font-medium text-accent-ink hover:underline"
											href={oauth.authorizationUrl}
											rel="noreferrer"
											target="_blank"
										>
											<ExternalLink className="size-3" />
											{t.t("oauth_open_url")}
										</a>
										<div className="flex flex-wrap items-center gap-1.5">
											<div className="min-w-0 flex-1">
												<Input
													aria-label={t.t("oauth_callback_placeholder")}
													placeholder={t.t("oauth_callback_placeholder")}
													value={callbackInput}
													onValueChange={setCallbackInput}
												/>
											</div>
											<Button
												disabled={busy || callbackInput.trim() === ""}
												size="sm"
												variant="secondary"
												onClick={async () => {
													const ok = await onCompleteOAuth(callbackInput.trim());
													if (ok) setCallbackInput("");
												}}
											>
												{t.t("oauth_complete")}
											</Button>
										</div>
									</div>
								) : null}
							</div>
						</Banner>
					) : null}

					{server.lastError !== undefined && server.state !== "auth_required" ? (
						<Banner tone="warning" variant="block">
							{server.lastError}
						</Banner>
					) : null}

					<SettingsGroup
						title={t.t("tools")}
						description={t.t("tools_open_count", {
							open: openToolsCount,
							total: server.tools.length,
						})}
						actions={
							<>
								<Input
									type="search"
									aria-label={t.t("server_tools_search")}
									placeholder={t.t("server_tools_search")}
									leadingIcon={<Search aria-hidden="true" />}
									className="w-52 max-sm:w-full"
									value={toolQuery}
									onValueChange={setToolQuery}
								/>
								<Button
									disabled={busy || server.tools.length === 0 || allToolsOpen}
									size="sm"
									variant="secondary"
									onClick={onOpenAllTools}
								>
									{t.t("server_tools_open_all")}
								</Button>
							</>
						}
					>
						{server.tools.length === 0 ? (
							<div className="p-4">
								<EmptyState title={t.t("server_no_tools")} />
							</div>
						) : filteredTools.length === 0 ? (
							<div className="p-4">
								<EmptyState title={t.t("server_no_tool_matches")} />
							</div>
						) : (
							<ul className="divide-y divide-border">
								{filteredTools.map((tool) => {
									const toolOn = isToolEnabled(server, tool.name);
									return (
										<li
											key={tool.name}
											className="flex items-center justify-between gap-4 px-4 py-3"
										>
											<div className="min-w-0 flex-1">
												<div className="truncate font-mono text-sm font-medium text-ink">
													{tool.name}
												</div>
												{tool.description ? (
													<div className="line-clamp-2 text-xs text-muted-foreground">
														{tool.description}
													</div>
												) : null}
											</div>
											<Switch
												aria-label={tool.name}
												checked={toolOn}
												disabled={busy}
												onCheckedChange={(checked) => onToggleTool(tool.name, checked)}
											/>
										</li>
									);
								})}
							</ul>
						)}
					</SettingsGroup>

					<SettingsGroup title={t.t("server_who_can_use")}>
						<PreferenceRow
							label={t.t("server_use_chat")}
							hint={
								chatEnabled && !workspaceEnabled
									? t.t("server_last_surface_hint")
									: t.t("server_use_chat_hint")
							}
						>
							<Switch
								aria-label={t.t("server_use_chat")}
								checked={chatEnabled}
								disabled={busy || (chatEnabled && !workspaceEnabled)}
								onCheckedChange={(checked) => handleToggleSurface("chat", checked)}
							/>
						</PreferenceRow>
						<PreferenceRow
							label={t.t("server_use_workspace")}
							hint={
								workspaceEnabled && !chatEnabled
									? t.t("server_last_surface_hint")
									: t.t("server_use_workspace_hint")
							}
						>
							<Switch
								aria-label={t.t("server_use_workspace")}
								checked={workspaceEnabled}
								disabled={busy || (workspaceEnabled && !chatEnabled)}
								onCheckedChange={(checked) => handleToggleSurface("workspace", checked)}
							/>
						</PreferenceRow>
						<PreferenceRow
							label={t.t("server_use_admin_only")}
							hint={t.t("server_use_admin_only_hint")}
						>
							<Switch
								aria-label={t.t("server_use_admin_only")}
								checked={adminOnly}
								disabled={busy}
								onCheckedChange={(checked) =>
									onUpdateAccess({ scope: checked ? "admin" : "everyone" })
								}
							/>
						</PreferenceRow>
					</SettingsGroup>
				</div>
			</div>
		</div>
	);
}
