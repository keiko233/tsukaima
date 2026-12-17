"use client";

import {
	Button,
	CodeBlock,
	Input,
	Switch,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Copy, RefreshCw, Terminal } from "lucide-react";
import { useState } from "react";
import type { AgentInstallCommand } from "./agent-install-ingress.ts";
import { DEVICE_SSH_AGENT_INSTALL_COMMAND_RPC } from "./manifest.ts";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function LinuxAgentInstallCard(props: { readonly enabled: boolean }) {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [command, setCommand] = useState<AgentInstallCommand | null>(null);
	const [busy, setBusy] = useState(false);
	const [nodeId, setNodeId] = useState("");
	const [nodeName, setNodeName] = useState("");
	const [targetId, setTargetId] = useState("");
	// Self-hosted gateways commonly sit behind a self-signed certificate, so skipping verification
	// is the default here; it is shown explicitly and can be turned off for publicly trusted certs.
	const [insecureTls, setInsecureTls] = useState(true);

	const generate = async () => {
		setBusy(true);
		try {
			const res = await rpc.call<AgentInstallCommand>(DEVICE_SSH_AGENT_INSTALL_COMMAND_RPC, {
				insecureTls,
				...(nodeId.trim().length === 0 ? {} : { nodeId: nodeId.trim() }),
				...(nodeName.trim().length === 0 ? {} : { nodeName: nodeName.trim() }),
				...(targetId.trim().length === 0 ? {} : { targetId: targetId.trim() }),
			});
			if (res !== null && typeof res === "object" && typeof res.url === "string") {
				setCommand(res);
				toast.success(t.t("ssh_install_command_ready"));
			}
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		} finally {
			setBusy(false);
		}
	};

	const copy = async (text: string) => {
		if (typeof navigator === "undefined" || !navigator.clipboard) return;
		try {
			await navigator.clipboard.writeText(text);
			toast.success(t.t("ssh_install_command_copied"));
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		}
	};

	return (
		<div className="space-y-2 rounded-lg border border-border/70 p-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<div className="flex items-center gap-1.5 text-xs font-medium">
						<Terminal className="size-3.5 text-primary" />
						{t.t("ssh_install_command_title")}
					</div>
					<p className="text-[11px] text-muted-foreground">{t.t("ssh_install_command_hint")}</p>
				</div>
				<Button
					disabled={busy || !props.enabled}
					size="sm"
					variant="secondary"
					onClick={() => void generate()}
				>
					<RefreshCw className={`size-3 ${busy ? "animate-spin" : ""}`} />
					{t.t("ssh_generate_install_command")}
				</Button>
			</div>
			<div className="grid gap-2 sm:grid-cols-3">
				<Input
					placeholder={t.t("ssh_install_command_node_placeholder")}
					value={nodeId}
					onChange={setNodeId}
				/>
				<Input
					placeholder={t.t("ssh_install_command_name_placeholder")}
					value={nodeName}
					onChange={setNodeName}
				/>
				<Input
					placeholder={t.t("ssh_install_command_target_placeholder")}
					value={targetId}
					onChange={setTargetId}
				/>
			</div>
			<div className="flex items-start gap-2">
				<Switch checked={insecureTls} onCheckedChange={setInsecureTls} />
				<div>
					<div className="text-xs font-medium">{t.t("ssh_install_insecure_tls")}</div>
					<p className="text-[11px] text-muted-foreground">{t.t("ssh_install_insecure_tls_hint")}</p>
				</div>
			</div>
			{command ? (
				<div className="space-y-2">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<span className="text-[11px] text-muted-foreground">
							{t.t("ssh_install_command_single_use")}
						</span>
						<Button size="sm" variant="ghost" onClick={() => void copy(command.curlCommand)}>
							<Copy className="size-3" />
							{t.t("token_copy_command")}
						</Button>
					</div>
					<CodeBlock>{command.curlCommand}</CodeBlock>
					<p className="text-[11px] text-muted-foreground">
						{t.t("ssh_install_command_wget_hint")}
					</p>
					<CodeBlock>{command.wgetCommand}</CodeBlock>
					<p className="text-[11px] text-muted-foreground">
						{command.nodeId} → {command.targetId}
					</p>
				</div>
			) : null}
		</div>
	);
}
