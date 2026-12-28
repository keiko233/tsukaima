"use client";

import type { McpOAuthSnapshot, McpServerSnapshot } from "@tsukaima/contracts";
import {
	Alert,
	Button,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	IconButton,
	Input,
	KeyValueList,
	StatusIcon,
	Switch,
	usePluginI18n,
} from "@tsukaima/sdk/ui";
import { ExternalLink, KeyRound, Pencil, RefreshCw, ShieldOff, Trash2 } from "lucide-react";
import { useState } from "react";

function stateLabel(t: (key: string) => string, state: McpServerSnapshot["state"]): string {
	if (state === "connected") return t("state_connected");
	if (state === "connecting") return t("state_connecting");
	if (state === "auth_required") return t("state_auth_required");
	if (state === "error") return t("state_error");
	return t("state_disconnected");
}

function oauthStatusLabel(t: (key: string) => string, oauth: McpOAuthSnapshot): string {
	if (oauth.status === "authorized") return t("oauth_status_authorized");
	if (oauth.status === "pending") return t("oauth_status_pending");
	if (oauth.status === "error") return t("oauth_status_error");
	return t("oauth_status_unauthenticated");
}

function isToolEnabled(server: McpServerSnapshot, toolName: string): boolean {
	if (server.disabledTools.includes(toolName)) return false;
	if (server.allowedTools.length > 0) return server.allowedTools.includes(toolName);
	return true;
}

export function McpServerRow({
	busy,
	onAuthorize,
	onClearOAuth,
	onCompleteOAuth,
	onDelete,
	onEdit,
	onReconnect,
	onToggle,
	onToggleTool,
	server,
}: {
	readonly busy: boolean;
	readonly onAuthorize: () => void;
	readonly onClearOAuth: () => void;
	readonly onCompleteOAuth: (input: string) => Promise<boolean>;
	readonly onDelete: () => void;
	readonly onEdit: () => void;
	readonly onReconnect: () => void;
	readonly onToggle: (enabled: boolean) => void;
	readonly onToggleTool: (toolName: string, enabled: boolean) => void;
	readonly server: McpServerSnapshot;
}) {
	const t = usePluginI18n();
	const [callbackInput, setCallbackInput] = useState("");
	const transportLabel =
		server.transport.type === "stdio"
			? `stdio · ${server.transport.command}`
			: `http · ${server.transport.url}`;
	const surface =
		server.surface === "both"
			? t.t("surface_both")
			: server.surface === "chat"
				? t.t("surface_chat")
				: t.t("surface_workspace");
	const scope = server.scope === "everyone" ? t.t("scope_everyone") : t.t("scope_admin");
	const oauth = server.oauth;
	const showClearOAuth =
		oauth !== undefined &&
		(oauth.status === "authorized" ||
			oauth.status === "pending" ||
			oauth.status === "error" ||
			oauth.clientId !== undefined);
	const statusState =
		server.state === "connected"
			? "on"
			: server.state === "error"
				? "bad"
				: server.state === "connecting"
					? "run"
					: server.state === "auth_required"
						? "wait"
						: server.state === "disconnected"
							? "off"
							: "unknown";
	const openToolsCount = server.tools.filter((tool) => isToolEnabled(server, tool.name)).length;

	return (
		<div className="grid items-start gap-x-4 border-t border-border px-4 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_auto]">
			<Disclosure>
				<DisclosureTrigger>
					<span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-base">
						<StatusIcon state={statusState} size={14} label={stateLabel(t.t, server.state)} />
						<span className="break-words">{server.name}</span>
						<span className="break-all font-mono text-xs text-muted-foreground">
							{transportLabel}
						</span>
						<span className="text-xs text-muted-foreground">
							{scope} · {stateLabel(t.t, server.state)}
						</span>
						<span className="font-mono text-xs tabular-nums text-muted-foreground">
							{t.t("tools_count", { count: server.tools.length })}
						</span>
					</span>
				</DisclosureTrigger>
				<DisclosurePanel>
					<div className="space-y-3 pb-3">
						<KeyValueList
							items={[
								{ label: t.t("id"), value: <code>{server.id}</code> },
								{ label: t.t("surface"), value: surface },
								{
									label: t.t("deferred"),
									value: server.deferred ? t.t("deferred_short") : t.t("eager_short"),
								},
								{
									label: t.t("secret_keys"),
									value:
										server.secretKeys.length === 0 ? (
											t.t("no_secrets")
										) : (
											<code>{server.secretKeys.join(", ")}</code>
										),
								},
							]}
						/>
						{oauth === undefined ? null : (
							<div className="space-y-2 text-xs">
								<div className="flex flex-wrap items-center justify-between gap-2">
									<span className="font-medium text-ink">{oauthStatusLabel(t.t, oauth)}</span>
									<span className="font-mono text-xs text-muted-foreground">
										{oauth.grantType}
										{oauth.clientId === undefined ? "" : ` · ${oauth.clientId}`}
									</span>
								</div>
								{oauth.issuer !== undefined || oauth.scope !== undefined ? (
									<div className="truncate text-xs text-muted-foreground">
										{oauth.issuer ?? ""}
										{oauth.issuer !== undefined && oauth.scope !== undefined ? " · " : ""}
										{oauth.scope === undefined ? "" : `${t.t("oauth_scope")}: ${oauth.scope}`}
									</div>
								) : null}
								{oauth.status === "pending" && oauth.authorizationUrl !== undefined ? (
									<div className="space-y-1.5 pt-1">
										<div className="text-xs text-muted-foreground">
											{t.t("oauth_pending_hint")}
										</div>
										<div className="flex flex-wrap items-center gap-2">
											<a
												className="inline-flex items-center gap-1 py-1 text-xs font-medium text-accent-ink hover:underline"
												href={oauth.authorizationUrl}
												rel="noreferrer"
												target="_blank"
											>
												<ExternalLink className="size-3" />
												{t.t("oauth_open_url")}
											</a>
										</div>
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
						)}
						<div className="flex flex-wrap gap-1.5 empty:hidden">
							{oauth?.grantType === "authorization_code" ? (
								<Button
									disabled={busy || !server.enabled}
									leadingIcon={<KeyRound />}
									size="sm"
									variant={server.state === "auth_required" ? "primary" : "secondary"}
									onClick={onAuthorize}
								>
									{oauth.status === "authorized"
										? t.t("oauth_reauthorize")
										: t.t("oauth_authorize")}
								</Button>
							) : null}
							{showClearOAuth ? (
								<Button
									disabled={busy}
									leadingIcon={<ShieldOff />}
									size="sm"
									variant="ghost"
									onClick={onClearOAuth}
								>
									{t.t("oauth_clear")}
								</Button>
							) : null}
						</div>
						{server.lastError === undefined ? null : (
							<Alert tone="warning">{server.lastError}</Alert>
						)}
						{server.tools.length === 0 ? null : (
							<div className="space-y-2 border-t border-border pt-3">
								<p className="text-xs text-muted-foreground tabular-nums">
									{t.t("tools_open_count", {
										open: openToolsCount,
										total: server.tools.length,
									})}
								</p>
								<ul className="divide-y divide-border rounded-lg border border-border bg-background">
									{server.tools.map((tool) => {
										const toolOn = isToolEnabled(server, tool.name);
										return (
											<li
												key={tool.name}
												className="flex items-center justify-between gap-3 px-3 py-2"
											>
												<div className="min-w-0 flex-1">
													<div className="truncate font-mono text-xs font-medium text-ink">
														{tool.name}
													</div>
													{tool.description === undefined ? null : (
														<div className="line-clamp-2 text-xs text-muted-foreground">
															{tool.description}
														</div>
													)}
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
							</div>
						)}
					</div>
				</DisclosurePanel>
			</Disclosure>
			<div className="flex flex-wrap items-center gap-1 pb-2 sm:justify-end sm:py-2.5">
				<Switch
					aria-label={t.t("enable")}
					checked={server.enabled}
					disabled={busy}
					onCheckedChange={onToggle}
				/>
				<IconButton
					label={t.t("edit")}
					disabled={busy}
					size="sm"
					onClick={onEdit}
					icon={<Pencil />}
				/>
				<IconButton
					label={t.t("reconnect")}
					disabled={busy || !server.enabled}
					size="sm"
					onClick={onReconnect}
					icon={<RefreshCw />}
				/>
				<IconButton
					label={t.t("delete")}
					disabled={busy}
					size="sm"
					onClick={onDelete}
					icon={<Trash2 />}
				/>
			</div>
		</div>
	);
}
