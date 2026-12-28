"use client";

import type { McpServerSnapshot } from "@tsukaima/contracts";
import {
	StatusIcon,
	Switch,
	usePluginI18n,
	type StatusKey,
} from "@tsukaima/sdk/ui";
import { ChevronRight } from "lucide-react";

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
	if (state === "auth_required") return t("state_auth_required");
	if (state === "error") return t("state_error");
	return t("state_disconnected");
}

/**
 * Clickable MCP server row on the `servers` list view (P-PL-24).
 * Opens the self-framed server detail view (`view=server:<id>`).
 */
export function McpServerRow({
	busy,
	onOpen,
	onToggle,
	server,
}: {
	readonly busy: boolean;
	readonly onOpen: () => void;
	readonly onToggle: (enabled: boolean) => void;
	readonly server: McpServerSnapshot;
}) {
	const t = usePluginI18n();
	const endpoint =
		server.transport.type === "stdio" ? server.transport.command : server.transport.url;
	const scope = server.scope === "everyone" ? t.t("scope_everyone") : t.t("scope_admin");
	const status = stateLabel(t.t, server.state);

	return (
		<div className="flex items-center gap-3 border-t border-border px-4 py-3 transition-colors duration-120 first:border-t-0 hover:bg-hover">
			<a
				href={`#servers:server:${server.id}`}
				onClick={(event) => {
					event.preventDefault();
					onOpen();
				}}
				className="flex min-w-0 flex-1 items-center gap-3 rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
			>
				<StatusIcon state={serverStatusKey(server.state)} size={14} label={status} />
				<div className="min-w-0 flex-1">
					<div className="truncate text-base font-medium text-ink">{server.name}</div>
					<div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
						<span>{status}</span>
						<span>·</span>
						<span>{t.t("tools_count", { count: server.tools.length })}</span>
						<span>·</span>
						<span>{scope}</span>
						<span className="hidden truncate font-mono sm:inline">· {endpoint}</span>
					</div>
				</div>
				<ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
			</a>
			<Switch
				aria-label={t.t("enable")}
				checked={server.enabled}
				disabled={busy}
				onCheckedChange={onToggle}
			/>
		</div>
	);
}
