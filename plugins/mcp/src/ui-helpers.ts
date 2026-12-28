import type { McpHttpAuth, McpServerSnapshot } from "@tsukaima/contracts";
import { clamp } from "es-toolkit";
import type { AuthMode, FormState } from "./ui-types.ts";

export function blankForm(): FormState {
	return {
		allowedTools: "",
		args: "",
		authMode: "none",
		bearerToken: "",
		command: "",
		cwd: "",
		deferred: true,
		disabledTools: "",
		editingId: undefined,
		enabled: true,
		env: "",
		headers: "",
		id: "",
		name: "",
		oauthAlgorithm: "RS256",
		oauthClientId: "",
		oauthClientMetadataUrl: "",
		oauthClientSecret: "",
		oauthExpectedIssuer: "",
		oauthPrivateKey: "",
		oauthRedirectUri: "",
		oauthScope: "",
		oauthTokenAuthMethod: "",
		scope: "admin",
		surface: "both",
		timeoutMs: "30000",
		transportType: "stdio",
		url: "",
	};
}

function splitLines(text: string): string[] {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
}

function splitList(text: string): string[] {
	return text
		.split(/[,，\n]/u)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

function parseEnv(text: string): Record<string, string> | undefined {
	const entries: [string, string][] = [];
	for (const line of splitLines(text)) {
		const index = line.indexOf("=");
		if (index <= 0) continue;
		entries.push([line.slice(0, index).trim(), line.slice(index + 1).trim()]);
	}
	return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

function parseHeaders(text: string): Record<string, string> | undefined {
	const entries: [string, string][] = [];
	for (const line of splitLines(text)) {
		const index = line.indexOf(":");
		if (index <= 0) continue;
		entries.push([line.slice(0, index).trim(), line.slice(index + 1).trim()]);
	}
	return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

function keyValueLines(values: Record<string, string> | undefined, separator: string): string {
	return Object.entries(values ?? {})
		.map(([key, value]) => `${key}${separator}${value}`)
		.join("\n");
}

function authModeFromTransport(transport: McpServerSnapshot["transport"]): AuthMode {
	if (transport.type !== "http" || transport.auth === undefined || transport.auth.type === "none") {
		return "none";
	}
	if (transport.auth.type === "bearer") return "bearer";
	return transport.auth.grantType === "client_credentials"
		? "oauth_client_credentials"
		: "oauth_authorization_code";
}

export function formFromSnapshot(server: McpServerSnapshot): FormState {
	const transport = server.transport;
	const auth = transport.type === "http" ? transport.auth : undefined;
	const oauth = auth?.type === "oauth" ? auth : undefined;
	return {
		allowedTools: server.allowedTools.join(", "),
		args: transport.type === "stdio" ? (transport.args ?? []).join("\n") : "",
		authMode: authModeFromTransport(transport),
		bearerToken: auth?.type === "bearer" ? auth.token : "",
		command: transport.type === "stdio" ? transport.command : "",
		cwd: transport.type === "stdio" ? (transport.cwd ?? "") : "",
		deferred: server.deferred,
		disabledTools: server.disabledTools.join(", "),
		editingId: server.id,
		enabled: server.enabled,
		env: transport.type === "stdio" ? keyValueLines(transport.env, "=") : "",
		headers: transport.type === "http" ? keyValueLines(transport.headers, ": ") : "",
		id: server.id,
		name: server.name,
		oauthAlgorithm: oauth?.algorithm ?? "RS256",
		oauthClientId: oauth?.clientId ?? "",
		oauthClientMetadataUrl: oauth?.clientMetadataUrl ?? "",
		oauthClientSecret: oauth?.clientSecret ?? "",
		oauthExpectedIssuer: oauth?.expectedIssuer ?? "",
		oauthPrivateKey: oauth?.privateKey ?? "",
		oauthRedirectUri: oauth?.redirectUri ?? "",
		oauthScope: oauth?.scope ?? "",
		oauthTokenAuthMethod: oauth?.tokenEndpointAuthMethod ?? "",
		scope: server.scope,
		surface: server.surface,
		timeoutMs: String(server.timeoutMs),
		transportType: transport.type,
		url: transport.type === "http" ? transport.url : "",
	};
}

export function countFormDiffs(form: FormState, baseline: FormState): number {
	let count = 0;
	for (const key of Object.keys(form) as (keyof FormState)[]) {
		if (key === "editingId") continue;
		if (form[key] !== baseline[key]) count += 1;
	}
	return count;
}

function buildHttpAuth(form: FormState): McpHttpAuth | undefined {
	if (form.authMode === "none") return undefined;
	if (form.authMode === "bearer") {
		return { token: form.bearerToken.trim(), type: "bearer" };
	}
	const isClientCredentials = form.authMode === "oauth_client_credentials";
	const clientId = form.oauthClientId.trim();
	const clientSecret = form.oauthClientSecret.trim();
	const privateKey = form.oauthPrivateKey.trim();
	const algorithm = form.oauthAlgorithm.trim();
	const scope = form.oauthScope.trim();
	const redirectUri = form.oauthRedirectUri.trim();
	const expectedIssuer = form.oauthExpectedIssuer.trim();
	const clientMetadataUrl = form.oauthClientMetadataUrl.trim();
	return {
		...(algorithm.length > 0 && privateKey.length > 0 ? { algorithm } : {}),
		...(clientId.length > 0 ? { clientId } : {}),
		...(clientMetadataUrl.length > 0 && !isClientCredentials ? { clientMetadataUrl } : {}),
		...(clientSecret.length > 0 ? { clientSecret } : {}),
		...(expectedIssuer.length > 0 ? { expectedIssuer } : {}),
		grantType: isClientCredentials ? "client_credentials" : "authorization_code",
		...(privateKey.length > 0 && isClientCredentials ? { privateKey } : {}),
		...(redirectUri.length > 0 && !isClientCredentials ? { redirectUri } : {}),
		...(scope.length > 0 ? { scope } : {}),
		...(form.oauthTokenAuthMethod === ""
			? {}
			: { tokenEndpointAuthMethod: form.oauthTokenAuthMethod }),
		type: "oauth",
	};
}

export function buildServerInput(form: FormState) {
	const timeoutMs = clamp(Number(form.timeoutMs) || 30_000, 1, 600_000);
	const args = splitLines(form.args);
	const env = form.transportType === "stdio" ? parseEnv(form.env) : undefined;
	const headers = form.transportType === "http" ? parseHeaders(form.headers) : undefined;
	const auth = form.transportType === "http" ? buildHttpAuth(form) : undefined;
	const transport =
		form.transportType === "stdio"
			? {
					...(args.length === 0 ? {} : { args }),
					command: form.command.trim(),
					...(form.cwd.trim() === "" ? {} : { cwd: form.cwd.trim() }),
					...(env === undefined ? {} : { env }),
					type: "stdio" as const,
				}
			: {
					...(auth === undefined ? {} : { auth }),
					...(headers === undefined ? {} : { headers }),
					type: "http" as const,
					url: form.url.trim(),
				};
	const allowedTools = splitList(form.allowedTools);
	const disabledTools = splitList(form.disabledTools);
	return {
		...(allowedTools.length === 0 ? {} : { allowedTools }),
		deferred: form.deferred,
		...(disabledTools.length === 0 ? {} : { disabledTools }),
		enabled: form.enabled,
		name: form.name.trim(),
		scope: form.scope,
		surface: form.surface,
		timeoutMs,
		transport,
	};
}
