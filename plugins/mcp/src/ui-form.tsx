"use client";

import type { McpOAuthTokenAuthMethod } from "@tsukaima/contracts";
import {
	Button,
	Input,
	PluginSection,
	PreferenceRow,
	SaveBar,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Switch,
	Textarea,
	usePluginI18n,
} from "@tsukaima/sdk/ui";
import { X } from "lucide-react";
import { useId } from "react";
import type { FormState } from "./ui-types.ts";

function currentBrowserOrigin(): string | undefined {
	if (typeof globalThis.window === "undefined") return undefined;
	const origin = globalThis.window.location?.origin;
	return origin && origin.length > 0 ? origin : undefined;
}

function defaultCallbackDisplayUrl(): string {
	const origin = currentBrowserOrigin() ?? "http://127.0.0.1:7420";
	return `${origin}/api/mcp/oauth/callback`;
}

export function McpServerForm({
	busy,
	dirtyCount,
	form,
	onCancelEdit,
	onDiscard,
	onSave,
	set,
}: {
	readonly busy: boolean;
	readonly dirtyCount: number;
	readonly form: FormState;
	readonly onCancelEdit: () => void;
	readonly onDiscard: () => void;
	readonly onSave: () => Promise<boolean>;
	readonly set: <K extends keyof FormState>(key: K, value: FormState[K]) => void;
}) {
	const t = usePluginI18n();
	const formId = useId();
	const invalid = form.name.trim() === "";

	return (
		<PluginSection
			description={t.t("form_hint")}
			actions={
				form.editingId === undefined ? undefined : (
					<Button leadingIcon={<X />} size="sm" variant="ghost" onClick={onCancelEdit}>
						{t.t("cancel")}
					</Button>
				)
			}
			title={form.editingId === undefined ? t.t("new_server") : t.t("edit_server")}
		>
			<PreferenceRow htmlFor={`${formId}-name`} label={t.t("name")}>
				<Input
					id={`${formId}-name`}
					value={form.name}
					onValueChange={(value) => set("name", value)}
				/>
			</PreferenceRow>
			<PreferenceRow htmlFor={`${formId}-id`} label={t.t("id")}>
				<Input
					id={`${formId}-id`}
					disabled={form.editingId !== undefined}
					value={form.id}
					onValueChange={(value) => set("id", value)}
				/>
			</PreferenceRow>
			<PreferenceRow htmlFor={`${formId}-transport`} label={t.t("transport")}>
				<Select
					disabled={form.editingId !== undefined}
					value={form.transportType}
					onValueChange={(value) => set("transportType", value)}
				>
					<SelectTrigger aria-label={t.t("transport")} id={`${formId}-transport`}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="stdio">{t.t("transport_stdio")}</SelectItem>
						<SelectItem value="http">{t.t("transport_http")}</SelectItem>
					</SelectContent>
				</Select>
			</PreferenceRow>
			<PreferenceRow htmlFor={`${formId}-surface`} label={t.t("surface")}>
				<Select value={form.surface} onValueChange={(value) => set("surface", value)}>
					<SelectTrigger aria-label={t.t("surface")} id={`${formId}-surface`}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="both">{t.t("surface_both")}</SelectItem>
						<SelectItem value="chat">{t.t("surface_chat")}</SelectItem>
						<SelectItem value="workspace">{t.t("surface_workspace")}</SelectItem>
					</SelectContent>
				</Select>
			</PreferenceRow>
			<PreferenceRow htmlFor={`${formId}-scope`} label={t.t("scope")}>
				<Select value={form.scope} onValueChange={(value) => set("scope", value)}>
					<SelectTrigger aria-label={t.t("scope")} id={`${formId}-scope`}>
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						<SelectItem value="admin">{t.t("scope_admin")}</SelectItem>
						<SelectItem value="everyone">{t.t("scope_everyone")}</SelectItem>
					</SelectContent>
				</Select>
			</PreferenceRow>
			{form.transportType === "stdio" ? (
				<PreferenceRow htmlFor={`${formId}-command`} label={t.t("command")}>
					<Input
						id={`${formId}-command`}
						mono
						placeholder="bunx"
						value={form.command}
						onValueChange={(value) => set("command", value)}
					/>
				</PreferenceRow>
			) : (
				<PreferenceRow htmlFor={`${formId}-url`} label={t.t("url")}>
					<Input
						id={`${formId}-url`}
						mono
						placeholder="https://example.invalid/mcp"
						value={form.url}
						onValueChange={(value) => set("url", value)}
					/>
				</PreferenceRow>
			)}
			<PreferenceRow htmlFor={`${formId}-timeout`} label={t.t("timeout")}>
				<Input
					id={`${formId}-timeout`}
					type="number"
					value={form.timeoutMs}
					onValueChange={(value) => set("timeoutMs", value)}
				/>
			</PreferenceRow>
			{form.transportType === "stdio" ? (
				<>
					<PreferenceRow htmlFor={`${formId}-args`} label={t.t("args")} hint={t.t("args_hint")}>
						<Textarea
							id={`${formId}-args`}
							mono
							rows={3}
							value={form.args}
							onValueChange={(value) => set("args", value)}
						/>
					</PreferenceRow>
					<PreferenceRow htmlFor={`${formId}-cwd`} label={t.t("cwd")}>
						<Input
							id={`${formId}-cwd`}
							mono
							value={form.cwd}
							onValueChange={(value) => set("cwd", value)}
						/>
					</PreferenceRow>
					<PreferenceRow htmlFor={`${formId}-env`} label={t.t("env")} hint={t.t("env_hint")}>
						<Textarea
							id={`${formId}-env`}
							mono
							rows={3}
							value={form.env}
							onValueChange={(value) => set("env", value)}
						/>
					</PreferenceRow>
				</>
			) : (
				<>
					<PreferenceRow htmlFor={`${formId}-auth_mode`} label={t.t("auth_mode")}>
						<Select value={form.authMode} onValueChange={(value) => set("authMode", value)}>
							<SelectTrigger aria-label={t.t("auth_mode")} id={`${formId}-auth_mode`}>
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="none">{t.t("auth_none")}</SelectItem>
								<SelectItem value="bearer">{t.t("auth_bearer")}</SelectItem>
								<SelectItem value="oauth_authorization_code">
									{t.t("auth_oauth_authorization_code")}
								</SelectItem>
								<SelectItem value="oauth_client_credentials">
									{t.t("auth_oauth_client_credentials")}
								</SelectItem>
							</SelectContent>
						</Select>
					</PreferenceRow>
					{form.authMode === "bearer" ? (
						<PreferenceRow htmlFor={`${formId}-bearer_token`} label={t.t("bearer_token")}>
							<Input
								id={`${formId}-bearer_token`}
								type="password"
								value={form.bearerToken}
								onValueChange={(value) => set("bearerToken", value)}
							/>
						</PreferenceRow>
					) : null}
					{form.authMode === "oauth_authorization_code" ||
					form.authMode === "oauth_client_credentials" ? (
						<>
							<PreferenceRow
								htmlFor={`${formId}-oauth_client_id`}
								label={t.t("oauth_client_id")}
								hint={t.t("oauth_client_id_hint")}
							>
								<Input
									id={`${formId}-oauth_client_id`}
									value={form.oauthClientId}
									onValueChange={(value) => set("oauthClientId", value)}
								/>
							</PreferenceRow>
							<PreferenceRow
								htmlFor={`${formId}-oauth_client_secret`}
								label={t.t("oauth_client_secret")}
							>
								<Input
									id={`${formId}-oauth_client_secret`}
									type="password"
									value={form.oauthClientSecret}
									onValueChange={(value) => set("oauthClientSecret", value)}
								/>
							</PreferenceRow>
							<PreferenceRow
								htmlFor={`${formId}-oauth_scope`}
								label={t.t("oauth_scope")}
								hint={t.t("oauth_scope_hint")}
							>
								<Input
									id={`${formId}-oauth_scope`}
									placeholder="read write"
									value={form.oauthScope}
									onValueChange={(value) => set("oauthScope", value)}
								/>
							</PreferenceRow>
							<PreferenceRow
								htmlFor={`${formId}-oauth_token_auth_method`}
								label={t.t("oauth_token_auth_method")}
							>
								<Select<"auto" | McpOAuthTokenAuthMethod>
									value={form.oauthTokenAuthMethod || "auto"}
									onValueChange={(value) =>
										set("oauthTokenAuthMethod", value === "auto" ? "" : value)
									}
								>
									<SelectTrigger
										aria-label={t.t("oauth_token_auth_method")}
										id={`${formId}-oauth_token_auth_method`}
									>
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="auto">{t.t("oauth_auth_method_auto")}</SelectItem>
										<SelectItem value="client_secret_basic">client_secret_basic</SelectItem>
										<SelectItem value="client_secret_post">client_secret_post</SelectItem>
										{form.authMode === "oauth_authorization_code" ? (
											<SelectItem value="none">none (PKCE public client)</SelectItem>
										) : (
											<SelectItem value="private_key_jwt">private_key_jwt</SelectItem>
										)}
									</SelectContent>
								</Select>
							</PreferenceRow>
							<PreferenceRow
								htmlFor={`${formId}-oauth_expected_issuer`}
								label={t.t("oauth_expected_issuer")}
								hint={t.t("oauth_expected_issuer_hint")}
							>
								<Input
									id={`${formId}-oauth_expected_issuer`}
									mono
									placeholder="https://auth.example.invalid"
									value={form.oauthExpectedIssuer}
									onValueChange={(value) => set("oauthExpectedIssuer", value)}
								/>
							</PreferenceRow>
							{form.authMode === "oauth_authorization_code" ? (
								<>
									<PreferenceRow
										htmlFor={`${formId}-oauth_redirect_uri`}
										label={t.t("oauth_redirect_uri")}
										hint={t.t("oauth_redirect_uri_hint", {
											url: defaultCallbackDisplayUrl(),
										})}
									>
										<Input
											id={`${formId}-oauth_redirect_uri`}
											mono
											placeholder={defaultCallbackDisplayUrl()}
											value={form.oauthRedirectUri}
											onValueChange={(value) => set("oauthRedirectUri", value)}
										/>
									</PreferenceRow>
									<PreferenceRow
										htmlFor={`${formId}-oauth_client_metadata_url`}
										label={t.t("oauth_client_metadata_url")}
									>
										<Input
											id={`${formId}-oauth_client_metadata_url`}
											mono
											placeholder="https://client.example.invalid/oauth-metadata.json"
											value={form.oauthClientMetadataUrl}
											onValueChange={(value) => set("oauthClientMetadataUrl", value)}
										/>
									</PreferenceRow>
								</>
							) : (
								<>
									<PreferenceRow
										htmlFor={`${formId}-oauth_algorithm`}
										label={t.t("oauth_algorithm")}
									>
										<Input
											id={`${formId}-oauth_algorithm`}
											value={form.oauthAlgorithm}
											onValueChange={(value) => set("oauthAlgorithm", value)}
										/>
									</PreferenceRow>
									<PreferenceRow
										htmlFor={`${formId}-oauth_private_key`}
										label={t.t("oauth_private_key")}
										hint={t.t("oauth_private_key_hint")}
									>
										<Textarea
											id={`${formId}-oauth_private_key`}
											mono
											rows={3}
											value={form.oauthPrivateKey}
											onValueChange={(value) => set("oauthPrivateKey", value)}
										/>
									</PreferenceRow>
								</>
							)}
						</>
					) : null}
					<PreferenceRow
						htmlFor={`${formId}-headers`}
						label={t.t("headers")}
						hint={t.t("headers_hint")}
					>
						<Textarea
							id={`${formId}-headers`}
							mono
							rows={3}
							value={form.headers}
							onValueChange={(value) => set("headers", value)}
						/>
					</PreferenceRow>
				</>
			)}
			<PreferenceRow
				htmlFor={`${formId}-allowed_tools`}
				label={t.t("allowed_tools")}
				hint={t.t("tool_filter_hint")}
			>
				<Input
					id={`${formId}-allowed_tools`}
					value={form.allowedTools}
					onValueChange={(value) => set("allowedTools", value)}
				/>
			</PreferenceRow>
			<PreferenceRow
				htmlFor={`${formId}-disabled_tools`}
				label={t.t("disabled_tools")}
				hint={t.t("tool_filter_hint")}
			>
				<Input
					id={`${formId}-disabled_tools`}
					value={form.disabledTools}
					onValueChange={(value) => set("disabledTools", value)}
				/>
			</PreferenceRow>
			<PreferenceRow label={t.t("enabled")} htmlFor={`${formId}-enabled`}>
				<Switch
					id={`${formId}-enabled`}
					checked={form.enabled}
					onCheckedChange={(checked) => set("enabled", checked)}
				/>
			</PreferenceRow>
			<PreferenceRow
				label={t.t("deferred")}
				hint={t.t("deferred_hint")}
				htmlFor={`${formId}-deferred`}
			>
				<Switch
					id={`${formId}-deferred`}
					checked={form.deferred}
					onCheckedChange={(checked) => set("deferred", checked)}
				/>
			</PreferenceRow>
			<SaveBar
				dirtyCount={dirtyCount}
				invalid={invalid}
				name={form.name.trim() || t.t("new_server")}
				saving={busy}
				saveLabel={form.editingId === undefined ? t.t("add") : t.t("save")}
				labels={{ discard: t.t("cancel") }}
				onDiscard={onDiscard}
				onSave={onSave}
			/>
		</PluginSection>
	);
}
