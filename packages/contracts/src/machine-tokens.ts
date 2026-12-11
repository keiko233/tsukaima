import { z } from "zod";

export const MACHINE_TOKEN_SECRET_PREFIX = "tsk_m_";

/**
 * Scope string granted to a machine token, e.g. `ingress:device-control`, `ingress:*`, or `*`.
 */
export const machineTokenScopeSchema = z
	.string()
	.trim()
	.min(1)
	.max(128)
	.regex(/^(?:\*|[a-z0-9][a-z0-9._:-]*(?::\*)?)$/u, "Invalid machine token scope format");

export type MachineTokenScope = z.infer<typeof machineTokenScopeSchema>;

export const machineTokenSummarySchema = z.object({
	createdAtMs: z.number().int().nonnegative(),
	createdByPluginId: z.string().min(1).nullable(),
	expiresAtMs: z.number().int().nonnegative().nullable(),
	id: z.string().min(1),
	lastUsedAtMs: z.number().int().nonnegative().nullable(),
	lastUsedIp: z.string().min(1).nullable(),
	name: z.string().min(1).max(120),
	revokedAtMs: z.number().int().nonnegative().nullable(),
	scopes: z.array(machineTokenScopeSchema).min(1).max(32),
	tokenPrefix: z.string().min(1),
	userId: z.string().min(1),
});

export type MachineTokenSummary = z.infer<typeof machineTokenSummarySchema>;

export const machineTokenCreateInputSchema = z.object({
	expiresInDays: z.number().int().min(1).max(3650).optional(),
	name: z.string().trim().min(1).max(120),
	scopes: z.array(machineTokenScopeSchema).min(1).max(32),
});

export type MachineTokenCreateInput = z.infer<typeof machineTokenCreateInputSchema>;

export const machineTokenCreatedSchema = z.object({
	/** Returned once at creation time; never persisted in plaintext. */
	secret: z.string().startsWith(MACHINE_TOKEN_SECRET_PREFIX),
	token: machineTokenSummarySchema,
});

export type MachineTokenCreated = z.infer<typeof machineTokenCreatedSchema>;

export const machineTokenListInputSchema = z.object({
	includeRevoked: z.boolean().optional(),
	scope: machineTokenScopeSchema.optional(),
});

export type MachineTokenListInput = z.infer<typeof machineTokenListInputSchema>;

export const machineTokenRevokeInputSchema = z.object({
	id: z.string().trim().min(1),
});

export type MachineTokenRevokeInput = z.infer<typeof machineTokenRevokeInputSchema>;

export const machineTokenRevokeOutputSchema = z.object({
	revoked: z.boolean(),
});

export type MachineTokenRevokeOutput = z.infer<typeof machineTokenRevokeOutputSchema>;

/**
 * Checks whether a single granted scope satisfies a required scope (`*`, `<ns>:*`, or exact match).
 */
export function machineTokenScopeMatches(granted: string, required: string): boolean {
	if (granted === "*" || granted === required) return true;
	if (granted.endsWith(":*")) {
		const prefix = granted.slice(0, -1);
		return required.startsWith(prefix);
	}
	return false;
}

export function machineTokenHasScope(
	grantedScopes: readonly string[],
	requiredScope: string,
): boolean {
	return grantedScopes.some((granted) => machineTokenScopeMatches(granted, requiredScope));
}
