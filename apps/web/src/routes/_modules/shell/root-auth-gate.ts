export type RootAuthGateDecision =
	| "loading"
	| "error"
	| "login"
	| "redirect-login"
	| "redirect-home"
	| "app";

export function decideRootAuthGate(input: {
	readonly sessionPending: boolean;
	readonly sessionError: boolean;
	readonly authenticated: boolean;
	readonly statusPending: boolean;
	readonly pathname: string;
}): RootAuthGateDecision {
	if (input.sessionPending) return "loading";
	if (input.sessionError && !input.authenticated) return "error";
	if (!input.authenticated && input.statusPending) return "loading";
	if (!input.authenticated && input.pathname !== "/login") return "redirect-login";
	if (input.authenticated && input.pathname === "/login") return "redirect-home";
	return input.pathname === "/login" ? "login" : "app";
}
