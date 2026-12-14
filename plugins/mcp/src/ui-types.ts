import type { McpOAuthTokenAuthMethod, McpServerSnapshot } from "@tsukaima/contracts";

export type Scope = McpServerSnapshot["scope"];
export type Surface = McpServerSnapshot["surface"];
export type TransportType = "http" | "stdio";
export type AuthMode = "none" | "bearer" | "oauth_authorization_code" | "oauth_client_credentials";

export interface FormState {
	allowedTools: string;
	args: string;
	authMode: AuthMode;
	bearerToken: string;
	command: string;
	cwd: string;
	deferred: boolean;
	disabledTools: string;
	editingId: string | undefined;
	enabled: boolean;
	env: string;
	headers: string;
	id: string;
	name: string;
	oauthAlgorithm: string;
	oauthClientId: string;
	oauthClientMetadataUrl: string;
	oauthClientSecret: string;
	oauthExpectedIssuer: string;
	oauthPrivateKey: string;
	oauthRedirectUri: string;
	oauthScope: string;
	oauthTokenAuthMethod: "" | McpOAuthTokenAuthMethod;
	scope: Scope;
	surface: Surface;
	timeoutMs: string;
	transportType: TransportType;
	url: string;
}
