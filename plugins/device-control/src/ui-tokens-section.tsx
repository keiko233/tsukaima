"use client";

import type { MachineTokenCreated, MachineTokenSummary } from "@tsukaima/contracts";
import {
	Banner,
	Button,
	CodeBlock,
	ConfirmDialog,
	Field,
	Input,
	SettingsGroup,
	Table,
	Tag,
	usePluginConnection,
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
import { errorMessage } from "./ui-device-data.ts";
import { publishDeviceMetadata } from "./ui-device-hooks.tsx";

export function DeviceTokensSection(props: {
	readonly listenEndpoint: string | null;
	readonly onSnapshotChange?: (snapshot: DeviceControlSnapshot) => void;
}) {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const disconnected = usePluginConnection()?.disconnected === true;
	const [tokens, setTokens] = useState<readonly MachineTokenSummary[]>([]);
	const [nameDraft, setNameDraft] = useState("");
	const [issuing, setIssuing] = useState(false);
	const [newlyCreated, setNewlyCreated] = useState<MachineTokenCreated | null>(null);
	const [revokeTarget, setRevokeTarget] = useState<MachineTokenSummary | null>(null);

	const loadTokens = useCallback(async () => {
		try {
			const list = await rpc.call<readonly MachineTokenSummary[]>(DEVICE_LIST_TOKENS_RPC);
			if (Array.isArray(list)) {
				setTokens(list);
				publishDeviceMetadata({ tokenCount: list.length });
			}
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

	const executeRevoke = async (tokenId: string) => {
		const res = await rpc.call<{ readonly snapshot?: DeviceControlSnapshot }>(
			DEVICE_REVOKE_TOKEN_RPC,
			{ tokenId },
		);
		if (res?.snapshot !== undefined) props.onSnapshotChange?.(res.snapshot);
		if (newlyCreated?.token.id === tokenId) setNewlyCreated(null);
		await loadTokens();
		toast.info(t.t("token_revoked_toast"));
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
		<div className="flex flex-col gap-5">
			<SettingsGroup description={t.t("tokens_description")} title={t.t("section_tokens")}>
				<div className="flex flex-col gap-4 p-4">
					<form
						className="flex flex-wrap items-end gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							void issueToken();
						}}
					>
						<div className="min-w-60 flex-1">
							<Field label={t.t("token_field_name")}>
								<Input
									placeholder={t.t("token_name_placeholder")}
									value={nameDraft}
									onValueChange={setNameDraft}
								/>
							</Field>
						</div>
						<Button
							disabled={disconnected || issuing || nameDraft.trim().length === 0}
							leadingIcon={<KeyRound />}
							loading={issuing}
							size="md"
							type="submit"
							variant="primary"
						>
							{t.t("token_issue_button")}
						</Button>
					</form>

					{newlyCreated ? (
						<Banner title={t.t("token_once_notice")} tone="warning">
							<div className="mt-2 flex flex-col gap-3">
								<div className="flex flex-col gap-1.5">
									<div className="flex items-center justify-between gap-2">
										<span className="text-xs font-medium text-ink">
											{t.t("token_connect_node_label")}
										</span>
										<Button
											leadingIcon={<Copy />}
											size="sm"
											variant="secondary"
											onClick={() => void copyCommand(nodeCommand)}
										>
											{t.t("token_copy_command")}
										</Button>
									</div>
									<CodeBlock>{nodeCommand}</CodeBlock>
								</div>
								<div className="flex flex-col gap-1.5">
									<div className="flex items-center justify-between gap-2">
										<span className="text-xs font-medium text-ink">
											{t.t("token_connect_linux_label")}
										</span>
										<Button
											leadingIcon={<Copy />}
											size="sm"
											variant="secondary"
											onClick={() => void copyCommand(linuxAgentCommand)}
										>
											{t.t("token_copy_command")}
										</Button>
									</div>
									<CodeBlock>{linuxAgentCommand}</CodeBlock>
									<p className="text-xs text-muted-foreground">
										{t.t("token_linux_service_hint")}
									</p>
								</div>
							</div>
						</Banner>
					) : null}
				</div>
			</SettingsGroup>

			{tokens.length === 0 ? (
				<p className="text-sm text-muted-foreground">{t.t("empty_tokens")}</p>
			) : (
				<Table
					columns={[
						{ cell: (tok) => tok.name, header: t.t("token_col_name"), id: "name" },
						{
							cell: (tok) => <Tag mono>{tok.tokenPrefix}…</Tag>,
							header: t.t("token_col_prefix"),
							id: "prefix",
						},
						{
							cell: (tok) => (
								<span className="font-mono text-xs text-muted-foreground">
									{tok.scopes.join(", ")}
								</span>
							),
							header: t.t("token_col_scopes"),
							id: "scopes",
						},
						{
							align: "end",
							cell: (tok) => (
								<Button
									disabled={disconnected}
									leadingIcon={<Trash2 />}
									size="sm"
									variant="danger"
									onClick={() => setRevokeTarget(tok)}
								>
									{t.t("token_revoke_button")}
								</Button>
							),
							header: t.t("token_col_actions"),
							id: "actions",
						},
					]}
					label={t.t("section_tokens")}
					rowKey={(tok) => tok.id}
					rows={tokens}
				/>
			)}

			<ConfirmDialog
				confirmLabel={t.t("confirm_token_revoke_button")}
				description={t.t("confirm_token_revoke_body")}
				labels={{ cancel: t.t("confirm_cancel") }}
				open={revokeTarget !== null}
				title={t.t("confirm_token_revoke_title", { name: revokeTarget?.name ?? "" })}
				onConfirm={async () => {
					if (revokeTarget === null) return;
					await executeRevoke(revokeTarget.id);
					setRevokeTarget(null);
				}}
				onOpenChange={(open) => {
					if (!open) setRevokeTarget(null);
				}}
			/>
		</div>
	);
}
