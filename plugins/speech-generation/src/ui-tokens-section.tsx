"use client";

import type { MachineTokenCreated, MachineTokenSummary } from "@tsukaima/contracts";
import {
	Alert,
	Button,
	CodeBlock,
	ConfirmDialog,
	Input,
	PluginSection,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { KeyRound, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
	SPEECH_TOKENS_ISSUE_RPC,
	SPEECH_TOKENS_LIST_RPC,
	SPEECH_TOKENS_REVOKE_RPC,
} from "./manifest.ts";

function formatError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function SpeechStreamTokensSection(props: { readonly realtimeStreamPath: string | null }) {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const [tokens, setTokens] = useState<readonly MachineTokenSummary[]>([]);
	const [nameDraft, setNameDraft] = useState("");
	const [issuing, setIssuing] = useState(false);
	const [newlyCreated, setNewlyCreated] = useState<MachineTokenCreated | null>(null);
	const [revokeTarget, setRevokeTarget] = useState<MachineTokenSummary | null>(null);

	const loadTokens = useCallback(async () => {
		try {
			const list = await rpc.call<readonly MachineTokenSummary[]>(SPEECH_TOKENS_LIST_RPC);
			if (Array.isArray(list)) setTokens(list);
		} catch {
			// Ignore during offline SSR panel snapshots where no RPC store is mounted.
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
			const created = await rpc.call<MachineTokenCreated>(SPEECH_TOKENS_ISSUE_RPC, {
				name: trimmed,
			});
			setNewlyCreated(created);
			setNameDraft("");
			await loadTokens();
			toast.success(t.t("stream_token_issued_toast"));
		} catch (error) {
			toast.error(t.t("stream_token_action_failed"), formatError(error));
		} finally {
			setIssuing(false);
		}
	};

	const revokeToken = async (tokenId: string) => {
		await rpc.call(SPEECH_TOKENS_REVOKE_RPC, { tokenId });
		if (newlyCreated?.token.id === tokenId) setNewlyCreated(null);
		await loadTokens();
		toast.info(t.t("stream_token_revoked_toast"));
	};

	const wsPath = props.realtimeStreamPath ?? "/ws/plugins/speech-generation/stream";

	return (
		<PluginSection title={t.t("stream_tokens_heading")}>
			<div className="space-y-3 p-4">
				<p className="text-xs text-muted-foreground">{t.t("stream_tokens_subheading")}</p>
				<div className="rounded-sm border border-border bg-sunk px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
					{t.t("stream_endpoint_label")}: <span className="text-ink">{wsPath}</span>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Input className="max-w-xs text-xs" placeholder={t.t("stream_token_name_placeholder")} value={nameDraft} onValueChange={setNameDraft} />
					<Button variant="primary" loading={issuing} disabled={nameDraft.trim().length === 0} size="sm" onClick={() => void issueToken()}>
						<KeyRound className="size-3.5" />
						{t.t("stream_token_issue_button")}
					</Button>
				</div>

				{newlyCreated ? (
					<Alert tone="info">
						<div className="space-y-1.5">
							<div className="text-xs font-medium">{t.t("stream_token_once_notice")}</div>
							<CodeBlock>{`Authorization: Bearer ${newlyCreated.secret}\n# WebSocket: ${wsPath}`}</CodeBlock>
						</div>
					</Alert>
				) : null}

				{tokens.length === 0 ? (
					<p className="text-xs text-muted-foreground">{t.t("stream_tokens_empty")}</p>
				) : (
					<ul className="divide-y divide-border rounded-lg border border-border bg-background">
						{tokens.map((tok) => (
							<li
								key={tok.id}
								className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
							>
								<div>
									<span className="font-medium text-ink">{tok.name}</span>{" "}
									<code className="font-mono text-xs text-muted-foreground">
										({tok.tokenPrefix}… · {tok.scopes.join(", ")})
									</code>
								</div>
								<Button size="sm" variant="danger" onClick={() => setRevokeTarget(tok)}>
									<Trash2 className="size-3.5" />
									{t.t("stream_token_revoke_button")}
								</Button>
							</li>
						))}
					</ul>
				)}
			</div>

			<ConfirmDialog
				open={revokeTarget !== null}
				onOpenChange={(open) => {
					if (!open) setRevokeTarget(null);
				}}
				title={t.t("stream_token_revoke_title", { name: revokeTarget?.name ?? "" })}
				description={t.t("stream_token_revoke_description")}
				confirmLabel={t.t("stream_token_revoke_confirm")}
				confirmIcon={<Trash2 />}
				labels={{ cancel: t.t("profiles_delete_cancel") }}
				onConfirm={async () => {
					if (revokeTarget === null) return;
					await revokeToken(revokeTarget.id);
				}}
			/>
		</PluginSection>
	);
}
