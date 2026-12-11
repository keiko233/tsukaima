import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
	MACHINE_TOKEN_SECRET_PREFIX,
	machineTokenCreateInputSchema,
	machineTokenHasScope,
	type MachineTokenCreated,
	type MachineTokenCreateInput,
	type MachineTokenListInput,
	type MachineTokenSummary,
} from "@tsukaima/contracts";
import { authMachineTokens, authUser, type TsukaimaDatabase } from "@tsukaima/db";
import {
	defaultPluginIngressScope,
	type AuditEntry,
	type PluginIngressPrincipal,
	type PluginIngressTokenIssueInput,
	type PluginIngressTokenPort,
} from "@tsukaima/sdk";
import { desc, eq } from "drizzle-orm";
import type { Logger } from "../logging.ts";

function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeHexEqual(leftHex: string, rightHex: string): boolean {
	if (leftHex.length !== rightHex.length) return false;
	const left = Buffer.from(leftHex, "utf8");
	const right = Buffer.from(rightHex, "utf8");
	return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

function parseScopesJson(raw: string): readonly string[] {
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
	} catch {
		return [];
	}
}

function rowToSummary(row: typeof authMachineTokens.$inferSelect): MachineTokenSummary {
	return {
		createdAtMs: row.createdAt.getTime(),
		createdByPluginId: row.createdByPluginId ?? null,
		expiresAtMs: row.expiresAt?.getTime() ?? null,
		id: row.id,
		lastUsedAtMs: row.lastUsedAt?.getTime() ?? null,
		lastUsedIp: row.lastUsedIp ?? null,
		name: row.name,
		revokedAtMs: row.revokedAt?.getTime() ?? null,
		scopes: [...parseScopesJson(row.scopesJson)],
		tokenPrefix: row.tokenPrefix,
		userId: row.userId,
	};
}

export interface AuthMachineTokenServiceOptions {
	readonly audit?: ((entry: AuditEntry) => Promise<void>) | undefined;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly logger: Logger;
}

export class AuthMachineTokenService implements PluginIngressTokenPort {
	readonly #audit: ((entry: AuditEntry) => Promise<void>) | undefined;
	readonly #database: () => TsukaimaDatabase | undefined;
	readonly #logger: Logger;

	constructor(options: AuthMachineTokenServiceOptions) {
		this.#audit = options.audit;
		this.#database = options.database;
		this.#logger = options.logger;
	}

	async create(
		rawInput: MachineTokenCreateInput,
		options: {
			readonly actorId?: string;
			readonly createdByPluginId?: string;
			readonly userId?: string;
		} = {},
	): Promise<MachineTokenCreated> {
		const database = this.#requireDatabase();
		const input = machineTokenCreateInputSchema.parse(rawInput);
		const userId = options.userId ?? (await this.#resolvePrimaryAdminUserId(database));
		const id = `mtok_${crypto.randomUUID()}`;
		const secretBody = randomBytes(24).toString("base64url");
		const secret = `${MACHINE_TOKEN_SECRET_PREFIX}${secretBody}`;
		const tokenPrefix = secret.slice(0, 14);
		const tokenHash = sha256Hex(secret);
		const now = new Date();
		const expiresAt =
			input.expiresInDays === undefined
				? null
				: new Date(now.getTime() + input.expiresInDays * 86_400_000);
		const uniqueScopes = [...new Set(input.scopes)];

		await database.insert(authMachineTokens).values({
			createdAt: now,
			createdByPluginId: options.createdByPluginId ?? null,
			expiresAt,
			id,
			lastUsedAt: null,
			lastUsedIp: null,
			name: input.name,
			revokedAt: null,
			scopesJson: JSON.stringify(uniqueScopes),
			tokenHash,
			tokenPrefix,
			userId,
		});

		const summary: MachineTokenSummary = {
			createdAtMs: now.getTime(),
			createdByPluginId: options.createdByPluginId ?? null,
			expiresAtMs: expiresAt?.getTime() ?? null,
			id,
			lastUsedAtMs: null,
			lastUsedIp: null,
			name: input.name,
			revokedAtMs: null,
			scopes: uniqueScopes,
			tokenPrefix,
			userId,
		};

		await this.#recordAudit({
			action: "auth.machine-token.created",
			...(options.actorId === undefined ? {} : { actorId: options.actorId }),
			payload: {
				...(options.createdByPluginId === undefined
					? {}
					: { createdByPluginId: options.createdByPluginId }),
				expiresAtMs: summary.expiresAtMs,
				name: summary.name,
				scopes: uniqueScopes,
				tokenPrefix,
			},
			result: "ok",
			targetId: id,
			targetKind: "machine-token",
		});

		return { secret, token: summary };
	}

	async list(input: MachineTokenListInput = {}): Promise<readonly MachineTokenSummary[]> {
		const database = this.#database();
		if (database === undefined) return [];
		const rows = await database
			.select()
			.from(authMachineTokens)
			.orderBy(desc(authMachineTokens.createdAt));

		return rows.map(rowToSummary).filter((summary) => {
			if (input.includeRevoked !== true && summary.revokedAtMs !== null) {
				return false;
			}
			if (input.scope !== undefined && !machineTokenHasScope(summary.scopes, input.scope)) {
				return false;
			}
			return true;
		});
	}

	async revoke(
		id: string,
		options: { readonly actorId?: string; readonly requiredScope?: string } = {},
	): Promise<boolean> {
		const database = this.#requireDatabase();
		const trimmedId = id.trim();
		if (trimmedId.length === 0) return false;
		const [existing] = await database
			.select()
			.from(authMachineTokens)
			.where(eq(authMachineTokens.id, trimmedId))
			.limit(1);
		if (existing === undefined || existing.revokedAt !== null) {
			return false;
		}
		if (options.requiredScope !== undefined) {
			const scopes = parseScopesJson(existing.scopesJson);
			if (!scopes.includes(options.requiredScope)) {
				return false;
			}
		}
		const revokedAt = new Date();
		await database
			.update(authMachineTokens)
			.set({ revokedAt })
			.where(eq(authMachineTokens.id, trimmedId));

		await this.#recordAudit({
			action: "auth.machine-token.revoked",
			...(options.actorId === undefined ? {} : { actorId: options.actorId }),
			payload: {
				name: existing.name,
				tokenPrefix: existing.tokenPrefix,
			},
			result: "ok",
			targetId: trimmedId,
			targetKind: "machine-token",
		});
		return true;
	}

	async verifySecret(
		rawSecret: string,
		clientIp?: string,
	): Promise<PluginIngressPrincipal | undefined> {
		const trimmed = rawSecret.trim();
		if (!trimmed.startsWith(MACHINE_TOKEN_SECRET_PREFIX) || trimmed.length < 20) {
			return undefined;
		}
		const database = this.#database();
		if (database === undefined) return undefined;

		const candidateHash = sha256Hex(trimmed);
		const [row] = await database
			.select()
			.from(authMachineTokens)
			.where(eq(authMachineTokens.tokenHash, candidateHash))
			.limit(1);
		if (row === undefined) return undefined;
		if (!timingSafeHexEqual(row.tokenHash, candidateHash)) return undefined;
		if (row.revokedAt !== null) return undefined;
		const nowMs = Date.now();
		if (row.expiresAt !== null && row.expiresAt.getTime() <= nowMs) {
			return undefined;
		}
		const scopes = parseScopesJson(row.scopesJson);
		if (scopes.length === 0) return undefined;

		try {
			await database
				.update(authMachineTokens)
				.set({
					lastUsedAt: new Date(nowMs),
					...(clientIp === undefined ? {} : { lastUsedIp: clientIp }),
				})
				.where(eq(authMachineTokens.id, row.id));
		} catch (error) {
			this.#logger.debug("machine token last_used update skipped", {
				error: error instanceof Error ? error.message : String(error),
				tokenId: row.id,
			});
		}

		return {
			actorId: `machine-token:${row.id}:${row.name}`,
			kind: "machine-token",
			scopes,
			tokenId: row.id,
			userId: row.userId,
		};
	}

	async issueForPlugin(
		pluginId: string,
		input: PluginIngressTokenIssueInput,
	): Promise<MachineTokenCreated> {
		return await this.create(
			{
				...(input.expiresInDays === undefined ? {} : { expiresInDays: input.expiresInDays }),
				name: input.name,
				scopes: [defaultPluginIngressScope(pluginId)],
			},
			{
				actorId: `plugin:${pluginId}`,
				createdByPluginId: pluginId,
			},
		);
	}

	async listForPlugin(
		pluginId: string,
		options?: { readonly includeRevoked?: boolean },
	): Promise<readonly MachineTokenSummary[]> {
		const scope = defaultPluginIngressScope(pluginId);
		const all = await this.list({
			...(options?.includeRevoked === undefined ? {} : { includeRevoked: options.includeRevoked }),
			scope,
		});
		return all.filter((item) => item.scopes.includes(scope));
	}

	async revokeForPlugin(pluginId: string, tokenId: string): Promise<boolean> {
		return await this.revoke(tokenId, {
			actorId: `plugin:${pluginId}`,
			requiredScope: defaultPluginIngressScope(pluginId),
		});
	}

	#requireDatabase(): TsukaimaDatabase {
		const database = this.#database();
		if (database === undefined) {
			throw new Error("Authentication database is not ready");
		}
		return database;
	}

	async #resolvePrimaryAdminUserId(database: TsukaimaDatabase): Promise<string> {
		const [adminRow] = await database.select({ id: authUser.id }).from(authUser).limit(1);
		if (adminRow === undefined) {
			throw new Error(
				"Administrator account is not configured; complete initial sign-in setup before issuing machine tokens",
			);
		}
		return adminRow.id;
	}

	async #recordAudit(entry: AuditEntry): Promise<void> {
		if (this.#audit === undefined) return;
		try {
			await this.#audit(entry);
		} catch (error) {
			this.#logger.warn("machine token audit write failed", {
				action: entry.action,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
