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
		try {
			await rpc.call(SPEECH_TOKENS_REVOKE_RPC, { tokenId });
			if (newlyCreated?.token.id === tokenId) setNewlyCreated(null);
			await loadTokens();
			toast.info(t.t("stream_token_revoked_toast"));
		} catch (error) {
			toast.error(t.t("stream_token_action_failed"), formatError(error));
		}
	};

	const wsPath = props.realtimeStreamPath ?? "/ws/plugins/speech-generation/stream";

	return (
		<PluginSection title={t.t("stream_tokens_heading")}>
			<div className="space-y-3">
				<p className="text-xs text-muted-foreground">{t.t("stream_tokens_subheading")}</p>
				<div className="rounded border border-border/60 bg-muted/30 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
					{t.t("stream_endpoint_label")}: <span className="text-foreground">{wsPath}</span>
				</div>
				<div className="flex flex-wrap items-center gap-2">
					<Input
						className="max-w-xs text-xs"
						placeholder={t.t("stream_token_name_placeholder")}
						value={nameDraft}
						onChange={setNameDraft}
					/>
					<Button
						disabled={issuing || nameDraft.trim().length === 0}
						size="sm"
						onClick={() => void issueToken()}
					>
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
									{t.t("stream_token_revoke_button")}
								</Button>
							</div>
						))}
					</div>
				)}
			</div>
		</PluginSection>
	);
}
