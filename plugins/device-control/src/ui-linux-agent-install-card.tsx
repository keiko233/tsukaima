"use client";

import {
	Button,
	CodeBlock,
	Field,
	Input,
	PreferenceRow,
	SettingsGroup,
	Switch,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Copy, RefreshCw, Terminal } from "lucide-react";
import { useState } from "react";
import type { AgentInstallCommand } from "./agent-install-ingress.ts";
import { DEVICE_SSH_AGENT_INSTALL_COMMAND_RPC } from "./manifest.ts";
import { errorMessage } from "./ui-device-data.ts";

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
		<SettingsGroup
			actions={
				<Button
					disabled={busy || !props.enabled}
					leadingIcon={<RefreshCw />}
					loading={busy}
					size="sm"
					variant="secondary"
					onClick={() => void generate()}
				>
					{t.t("ssh_generate_install_command")}
				</Button>
			}
			description={t.t("ssh_install_command_hint")}
			title={
				<span className="inline-flex items-center gap-1.5">
					<Terminal aria-hidden="true" className="size-4 text-accent-ink" />
					{t.t("ssh_install_command_title")}
				</span>
			}
		>
			<div className="grid gap-3 border-b border-border p-4 sm:grid-cols-3">
				<Field label={t.t("ssh_install_field_node")}>
					<Input
						placeholder={t.t("ssh_install_command_node_placeholder")}
						value={nodeId}
						onValueChange={setNodeId}
					/>
				</Field>
				<Field label={t.t("ssh_install_field_name")}>
					<Input
						placeholder={t.t("ssh_install_command_name_placeholder")}
						value={nodeName}
						onValueChange={setNodeName}
					/>
				</Field>
				<Field label={t.t("ssh_install_field_target")}>
					<Input
						placeholder={t.t("ssh_install_command_target_placeholder")}
						value={targetId}
						onValueChange={setTargetId}
					/>
				</Field>
			</div>

			<PreferenceRow
				hint={t.t("ssh_install_insecure_tls_hint")}
				label={t.t("ssh_install_insecure_tls")}
			>
				<Switch
					aria-label={t.t("ssh_install_insecure_tls")}
					checked={insecureTls}
					onCheckedChange={setInsecureTls}
				/>
			</PreferenceRow>

			{command ? (
				<div className="flex flex-col gap-3 border-t border-border p-4">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<span className="text-xs text-muted-foreground">
							{t.t("ssh_install_command_single_use")}
						</span>
						<Button
							leadingIcon={<Copy />}
							size="sm"
							variant="secondary"
							onClick={() => void copy(command.curlCommand)}
						>
							{t.t("token_copy_command")}
						</Button>
					</div>
					<CodeBlock>{command.curlCommand}</CodeBlock>
					<p className="text-xs text-muted-foreground">{t.t("ssh_install_command_wget_hint")}</p>
					<CodeBlock>{command.wgetCommand}</CodeBlock>
					<p className="font-mono text-xs text-muted-foreground">
						{command.nodeId} → {command.targetId}
					</p>
				</div>
			) : null}
		</SettingsGroup>
	);
}
