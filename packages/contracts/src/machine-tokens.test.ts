import { describe, expect, test } from "bun:test";
import {
	MACHINE_TOKEN_SECRET_PREFIX,
	machineTokenCreateInputSchema,
	machineTokenCreatedSchema,
	machineTokenHasScope,
	machineTokenScopeMatches,
} from "./machine-tokens.ts";

describe("machine-tokens contracts", () => {
	test("validates scope strings and creation inputs", () => {
		const parsed = machineTokenCreateInputSchema.parse({
			expiresInDays: 90,
			name: "  Gaming PC Node  ",
			scopes: ["ingress:device-control", "ingress:*"],
		});
		expect(parsed.name).toBe("Gaming PC Node");
		expect(parsed.scopes).toEqual(["ingress:device-control", "ingress:*"]);

		expect(() =>
			machineTokenCreateInputSchema.parse({
				name: "bad",
				scopes: ["INVALID SCOPE!"],
			}),
		).toThrow();
	});

	test("matches exact, namespace wildcard, and global wildcard scopes", () => {
		expect(machineTokenScopeMatches("ingress:device-control", "ingress:device-control")).toBe(true);
		expect(machineTokenScopeMatches("ingress:device-control", "ingress:mcp")).toBe(false);
		expect(machineTokenScopeMatches("ingress:*", "ingress:device-control")).toBe(true);
		expect(machineTokenScopeMatches("ingress:*", "admin:rpc")).toBe(false);
		expect(machineTokenScopeMatches("*", "admin:rpc")).toBe(true);

		expect(
			machineTokenHasScope(["ingress:mcp", "ingress:device-control"], "ingress:device-control"),
		).toBe(true);
		expect(machineTokenHasScope(["ingress:mcp"], "ingress:device-control")).toBe(false);
	});

	test("enforces tsk_m_ secret prefix on created token payloads", () => {
		const created = machineTokenCreatedSchema.parse({
			secret: `${MACHINE_TOKEN_SECRET_PREFIX}abcdef1234567890`,
			token: {
				createdAtMs: 1_700_000_000_000,
				createdByPluginId: "device-control",
				expiresAtMs: null,
				id: "mtok_1",
				lastUsedAtMs: null,
				lastUsedIp: null,
				name: "Desktop Node",
				revokedAtMs: null,
				scopes: ["ingress:device-control"],
				tokenPrefix: "tsk_m_abcdef12",
				userId: "admin_1",
			},
		});
		expect(created.secret.startsWith("tsk_m_")).toBe(true);
	});
});
