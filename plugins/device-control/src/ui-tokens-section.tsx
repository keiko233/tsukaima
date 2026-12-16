"use client";

import type { MachineTokenCreated, MachineTokenSummary } from "@tsukaima/contracts";
import {
	Alert,
	Button,
	CodeBlock,
	Input,
	PluginSection,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Copy, KeyRound, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import {
	DEVICE_ISSUE_TOKEN_RPC,
	DEVICE_LIST_TOKENS_RPC,
	DEVICE_REVOKE_TOKEN_RPC,
} from "./manifest.ts";

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function DeviceTokensSection(props: {
	readonly listenEndpoint: string | null;
	readonly onSnapshotChange?: (snapshot: DeviceControlSnapshot) => void;
}) {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [tokens, setTokens] = useState<readonly MachineTokenSummary[]>([]);
	const [nameDraft, setNameDraft] = useState("");
	const [issuing, setIssuing] = useState(false);
	const [newlyCreated, setNewlyCreated] = useState<MachineTokenCreated | null>(null);

	const loadTokens = useCallback(async () => {
		try {
			const list = await rpc.call<readonly MachineTokenSummary[]>(DEVICE_LIST_TOKENS_RPC);
			if (Array.isArray(list)) setTokens(list);
		} catch {
			// Ignore during offline SSR panel snapshots where no RPC backing store is mounted.
		}
	}, [rpc]);

	useEffect(() => {
		void loadTokens();
	}, [loadTokens]);

	const issueToken = async () => {
		const trimmed = nameDraft.trim();
		if (trimmed.length === 0) return;
		setIssuing(true);
		try {
			const created = await rpc.call<MachineTokenCreated>(DEVICE_ISSUE_TOKEN_RPC, {
				name: trimmed,
			});
			setNewlyCreated(created);
			setNameDraft("");
			await loadTokens();
			toast.success(t.t("token_issued_toast"));
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		} finally {
			setIssuing(false);
		}
	};

	const revokeToken = async (tokenId: string) => {
		try {
			const res = await rpc.call<{ readonly snapshot?: DeviceControlSnapshot }>(
				DEVICE_REVOKE_TOKEN_RPC,
				{ tokenId },
			);
			if (res?.snapshot !== undefined) props.onSnapshotChange?.(res.snapshot);
			if (newlyCreated?.token.id === tokenId) setNewlyCreated(null);
			await loadTokens();
			toast.info(t.t("token_revoked_toast"));
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		}
	};

	const copyCommand = async (command: string) => {
		if (typeof navigator === "undefined" || !navigator.clipboard) return;
		try {
			await navigator.clipboard.writeText(command);
			toast.success(t.t("token_command_copied"));
		} catch (error) {
			toast.error(t.t("action_failed"), errorMessage(error));
		}
	};

	const gatewayFlag = props.listenEndpoint ? ` --gateway "${props.listenEndpoint}"` : "";
	const linuxGatewayUrl = props.listenEndpoint ?? "ws://<host>/ws/plugins/device-control/node";
	const nodeCommand = newlyCreated
		? `TSUKAIMA_DEVICE_NODE_TOKEN="${newlyCreated.secret}" bun tools/device-node/src/cli.ts${gatewayFlag}`
		: "";
	const linuxAgentCommand = newlyCreated
		? `tsukaima-device-agent --gateway-url "${linuxGatewayUrl}" --auth-token "${newlyCreated.secret}" --node-id linux-desktop`
		: "";

	return (
		<PluginSection title={t.t("section_tokens")}>
			<div className="space-y-3">
				<p className="text-xs text-muted-foreground">{t.t("tokens_description")}</p>
				<div className="flex flex-wrap items-center gap-2">
					<Input
						className="max-w-xs text-xs"
						placeholder={t.t("token_name_placeholder")}
						value={nameDraft}
						onChange={setNameDraft}
					/>
					<Button
						disabled={issuing || nameDraft.trim().length === 0}
						size="sm"
						onClick={() => void issueToken()}
					>
						<KeyRound className="size-3.5" />
						{t.t("token_issue_button")}
					</Button>
				</div>

				{newlyCreated ? (
					<Alert tone="info">
						<div className="space-y-2.5">
							<div className="text-xs font-medium">{t.t("token_once_notice")}</div>
							<div className="space-y-1">
								<div className="flex items-center justify-between gap-2">
									<span className="text-[11px] font-medium text-muted-foreground">
										{t.t("token_connect_node_label")}
									</span>
									<Button size="sm" variant="ghost" onClick={() => void copyCommand(nodeCommand)}>
										<Copy className="size-3" />
										{t.t("token_copy_command")}
									</Button>
								</div>
								<CodeBlock>{nodeCommand}</CodeBlock>
							</div>
							<div className="space-y-1">
								<div className="flex items-center justify-between gap-2">
									<span className="text-[11px] font-medium text-muted-foreground">
										{t.t("token_connect_linux_label")}
									</span>
									<Button
										size="sm"
										variant="ghost"
										onClick={() => void copyCommand(linuxAgentCommand)}
									>
										<Copy className="size-3" />
										{t.t("token_copy_command")}
									</Button>
								</div>
								<CodeBlock>{linuxAgentCommand}</CodeBlock>
								<p className="text-[11px] text-muted-foreground">
									{t.t("token_linux_service_hint")}
								</p>
							</div>
						</div>
					</Alert>
				) : null}

				{tokens.length === 0 ? (
					<p className="text-xs text-muted-foreground">{t.t("empty_tokens")}</p>
				) : (
					<div className="space-y-1.5">
						{tokens.map((tok) => (
							<div
								key={tok.id}
								className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/60 px-2.5 py-1.5 text-xs"
							>
								<div>
									<span className="font-medium">{tok.name}</span>{" "}
									<code className="font-mono text-[11px] text-muted-foreground">
										({tok.tokenPrefix}… · {tok.scopes.join(", ")})
									</code>
								</div>
								<Button size="sm" variant="ghost" onClick={() => void revokeToken(tok.id)}>
									<Trash2 className="size-3.5" />
									{t.t("token_revoke_button")}
								</Button>
							</div>
						))}
					</div>
				)}
			</div>
		</PluginSection>
	);
}
