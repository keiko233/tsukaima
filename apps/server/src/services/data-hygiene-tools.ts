import { Type } from "typebox";
import type { DataHygieneSpawnInput, DataHygieneSpawnOutput } from "@tsukaima/contracts";
import type { DurableExtension, DurableToolRegistration } from "@tsukaima/core";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { record } from "../records.ts";
import type { DataHygieneService } from "./data-hygiene.ts";
import type { MemoryService } from "./memory-service.ts";
import type { ResolvedImCallerContext } from "./im-caller-context.ts";

export const DATA_HYGIENE_ADMIN_EXTENSION_NAME = "tsukaima-data-hygiene-tools";
export const DATA_HYGIENE_ADMIN_TOOL_NAMES = [
	"hygiene_status",
	"hygiene_check",
	"hygiene_spawn",
] as const;

export const DATA_HYGIENE_MAINTENANCE_TOOL_NAMES = [
	"hygiene_memory_audit_batch",
	"hygiene_memory_merge",
	"hygiene_memory_resolve",
	"hygiene_memory_revoke",
	"hygiene_sticker_audit_batch",
	"hygiene_sticker_retag_batch",
	"hygiene_run_finish",
] as const;

export interface DataHygieneToolRun {
	readonly dryRun: boolean;
	readonly runId: string;
	readonly scope: "memory" | "sticker" | "runtime" | "all";
}

export interface DataHygieneStickerToolPort {
	readonly auditBatch: (input: { readonly limit: number }) => Promise<{
		readonly candidates: readonly {
			readonly id: string;
			readonly name: string;
			readonly reasons: readonly string[];
		}[];
	}>;
	readonly retagBatch: (input: {
		readonly dryRun: boolean;
		readonly limit: number;
		readonly runId: string;
	}) => Promise<{ readonly skipped: number; readonly updated: number }>;
}

export type DataHygieneMemoryToolPort = Pick<
	MemoryService,
	| "get"
	| "hygieneAuditCandidates"
	| "isConsolidating"
	| "mergeForHygiene"
	| "resolveForHygiene"
	| "revokeForHygiene"
>;

export interface MaintenanceDataHygieneToolsOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly memory: DataHygieneMemoryToolPort;
	readonly onBeforeWriteRun?: (input: {
		readonly runId: string;
		readonly scope: DataHygieneToolRun["scope"];
	}) => Promise<void>;
	readonly run: DataHygieneToolRun;
	readonly service: Pick<DataHygieneService, "recordRunOutcome">;
	readonly sticker?: DataHygieneStickerToolPort;
}

interface WorkspaceToolDefinition<TParams = unknown> {
	readonly description: string;
	execute(
		toolCallId: string,
		args: TParams,
		signal?: AbortSignal,
		onUpdate?: unknown,
		ctx?: unknown,
	): Promise<unknown> | unknown;
	readonly label: string;
	readonly name: string;
	readonly parameters: unknown;
}

function defineTool<TParams = Record<string, unknown>>(
	definition: WorkspaceToolDefinition<TParams>,
): WorkspaceToolDefinition<TParams> {
	return definition;
}

function workspaceResult(value: unknown) {
	return {
		content: [
			{ text: typeof value === "string" ? value : JSON.stringify(value), type: "text" as const },
		],
		details: undefined,
	};
}

function batchLimit(value: unknown, fallback = 50): number {
	const input = record(value);
	const limit = typeof input.limit === "number" ? Math.floor(input.limit) : fallback;
	return Math.max(1, Math.min(200, limit));
}

function idList(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
		: [];
}

function ids(value: unknown): string[] {
	return idList(value).slice(0, 200);
}

/**
 * Maintenance workspace tools. Run identity and dryRun are host-bound to the spawned workspace;
 * the model cannot choose a different run id or toggle live mutation on itself.
 */
export function createMaintenanceDataHygieneTools(
	options: MaintenanceDataHygieneToolsOptions,
): WorkspaceToolDefinition[] {
	const canMutate = (): boolean => !options.run.dryRun;
	const beforeWriteDone = new Set<string>();
	let finishInFlight:
		| Promise<Awaited<ReturnType<DataHygieneService["recordRunOutcome"]>>>
		| undefined;
	const ensureBeforeWrite = async (): Promise<void> => {
		if (options.run.dryRun || beforeWriteDone.has(options.run.runId)) return;
		await options.onBeforeWriteRun?.({ runId: options.run.runId, scope: options.run.scope });
		beforeWriteDone.add(options.run.runId);
	};
	const assertNotConsolidating = async (memoryId: string): Promise<void> => {
		const memory = await options.memory.get(memoryId);
		if (
			memory?.conversationId !== null &&
			memory?.conversationId !== undefined &&
			options.memory.isConsolidating(memory.conversationId)
		) {
			throw new Error(
				"Refusing to mutate a memory whose conversation is consolidating right now; retry later",
			);
		}
	};
	const audit = async (action: string, payload: unknown, reason?: string): Promise<void> => {
		try {
			await options.audit?.({
				action,
				actorKind: "agent",
				payload: {
					dryRun: options.run.dryRun,
					runId: options.run.runId,
					scope: options.run.scope,
					...(typeof payload === "object" && payload !== null ? payload : { value: payload }),
				},
				...(reason === undefined ? {} : { reason }),
				result: "ok",
				targetId: options.run.runId,
				targetKind: "data-hygiene",
			});
		} catch {
			// Audit failures must not turn a successful hygiene mutation into a failed tool call.
		}
	};
	const memoryInScope = (): boolean =>
		options.run.scope === "all" || options.run.scope === "memory";
	const requireMemoryScope = (): void => {
		if (!memoryInScope())
			throw new Error(`Memory hygiene is not in scope for ${options.run.scope}`);
	};
	return [
		defineTool({
			description:
				"Audit memory hygiene candidates. Returns stale pending/todos, low-confidence rows, and cross-conversation duplicates. Read-only.",
			execute: async (_id, args) => {
				if (!memoryInScope()) {
					return workspaceResult({
						candidates: [],
						count: 0,
						dryRun: options.run.dryRun,
						runId: options.run.runId,
						scope: options.run.scope,
					});
				}
				const limit = batchLimit(args);
				const candidates = await options.memory.hygieneAuditCandidates({ limit });
				return workspaceResult({
					candidates: candidates.map((candidate) => ({
						content: candidate.memory.content,
						conversationId: candidate.memory.conversationId,
						id: candidate.memory.id,
						kind: candidate.memory.kind,
						consolidating:
							candidate.memory.conversationId === null
								? false
								: options.memory.isConsolidating(candidate.memory.conversationId),
						reasons: candidate.reasons,
						scope: candidate.memory.scope,
						status: candidate.memory.status,
						summary: candidate.memory.summary,
					})),
					count: candidates.length,
					dryRun: options.run.dryRun,
					scope: options.run.scope,
					runId: options.run.runId,
				});
			},
			label: "Hygiene memory audit",
			name: "hygiene_memory_audit_batch",
			parameters: Type.Object({
				limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200 })),
			}),
		}),
		defineTool({
			description:
				"Merge duplicate memories into one target row. Redundant rows are revoked with supersededBy and hygieneRunId evidence. Respects dryRun.",
			execute: async (_id, args) => {
				requireMemoryScope();
				const input = record(args);
				const targetId = typeof input.targetId === "string" ? input.targetId : "";
				const redundantIds = ids(input.redundantIds);
				if (targetId.length === 0 || redundantIds.length === 0) {
					throw new Error("targetId and at least one redundantId are required");
				}
				const reason =
					typeof input.reason === "string" && input.reason.trim().length > 0
						? input.reason.trim()
						: "duplicate_memory";
				if (!canMutate()) {
					await audit(
						"hygiene.memory.merge",
						{
							redundantIds,
							targetId,
						},
						"dry_run",
					);
					return workspaceResult({
						mergedIds: [],
						proposed: { redundantIds, targetId },
						skipped: true,
					});
				}
				await ensureBeforeWrite();
				await assertNotConsolidating(targetId);
				for (const redundantId of redundantIds) await assertNotConsolidating(redundantId);
				const merged = await options.memory.mergeForHygiene({
					evidence: {
						hygieneRunId: options.run.runId,
						reason,
					},
					redundantIds,
					runId: options.run.runId,
					targetId,
				});
				await audit("hygiene.memory.merge", {
					mergedIds: merged.mergedIds,
					targetId,
				});
				return workspaceResult({
					mergedIds: merged.mergedIds,
					target: {
						id: merged.target.id,
						status: merged.target.status,
						summary: merged.target.summary,
					},
				});
			},
			label: "Hygiene memory merge",
			name: "hygiene_memory_merge",
			parameters: Type.Object({
				reason: Type.Optional(Type.String({ maxLength: 500 })),
				redundantIds: Type.Array(Type.String(), { maxItems: 200, minItems: 1 }),
				targetId: Type.String(),
			}),
		}),
		defineTool({
			description:
				"Resolve a stale or completed todo by marking it expired with resolution evidence. Respects dryRun.",
			execute: async (_id, args) => {
				requireMemoryScope();
				const input = record(args);
				const id = typeof input.id === "string" ? input.id : "";
				if (id.length === 0) throw new Error("id is required");
				if (!canMutate()) {
					await audit("hygiene.memory.resolve", { id }, "dry_run");
					return workspaceResult({ id, skipped: true });
				}
				await ensureBeforeWrite();
				await assertNotConsolidating(id);
				const memory = await options.memory.resolveForHygiene({
					evidence: {
						hygieneRunId: options.run.runId,
						reason: "stale_or_completed_todo",
						resolution: typeof input.resolution === "string" ? input.resolution : undefined,
					},
					id,
				});
				await audit("hygiene.memory.resolve", { id });
				return workspaceResult({ id, status: memory.status });
			},
			label: "Hygiene memory resolve",
			name: "hygiene_memory_resolve",
			parameters: Type.Object({
				id: Type.String(),
				resolution: Type.Optional(Type.String({ maxLength: 1_000 })),
			}),
		}),
		defineTool({
			description:
				"Revoke an invalid or contradictory memory with hygiene evidence. Respects dryRun.",
			execute: async (_id, args) => {
				requireMemoryScope();
				const input = record(args);
				const id = typeof input.id === "string" ? input.id : "";
				if (id.length === 0) throw new Error("id is required");
				const reason =
					typeof input.reason === "string" && input.reason.trim().length > 0
						? input.reason.trim()
						: "invalid_or_contradictory";
				if (!canMutate()) {
					await audit("hygiene.memory.revoke", { id, reason }, "dry_run");
					return workspaceResult({ id, skipped: true });
				}
				await ensureBeforeWrite();
				await assertNotConsolidating(id);
				const memory = await options.memory.revokeForHygiene({
					evidence: { hygieneRunId: options.run.runId, reason },
					id,
				});
				await audit("hygiene.memory.revoke", { id, reason });
				return workspaceResult({ id, status: memory.status });
			},
			label: "Hygiene memory revoke",
			name: "hygiene_memory_revoke",
			parameters: Type.Object({
				id: Type.String(),
				reason: Type.Optional(Type.String({ maxLength: 1_000 })),
			}),
		}),
		defineTool({
			description:
				"Audit sticker metadata hygiene candidates such as empty descriptions, missing semantics, and unnormalized tags. Read-only.",
			execute: async (_id, args) => {
				if (options.run.scope !== "all" && options.run.scope !== "sticker") {
					throw new Error(`Sticker hygiene is not in scope for ${options.run.scope}`);
				}
				if (options.sticker === undefined) throw new Error("Sticker hygiene is not available");
				const limit = batchLimit(args);
				const result = await options.sticker.auditBatch({ limit });
				return workspaceResult({
					candidates: result.candidates,
					count: result.candidates.length,
					dryRun: options.run.dryRun,
					runId: options.run.runId,
				});
			},
			label: "Hygiene sticker audit",
			name: "hygiene_sticker_audit_batch",
			parameters: Type.Object({
				limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200 })),
			}),
		}),
		defineTool({
			description:
				"Reclassify/retag sticker metadata in a bounded batch using the plugin's semantic classifier. Respects dryRun.",
			execute: async (_id, args) => {
				if (options.run.scope !== "all" && options.run.scope !== "sticker") {
					throw new Error(`Sticker hygiene is not in scope for ${options.run.scope}`);
				}
				if (options.sticker === undefined) throw new Error("Sticker hygiene is not available");
				const limit = batchLimit(args);
				if (!canMutate()) {
					await audit("hygiene.sticker.retag", { limit }, "dry_run");
					return workspaceResult({ skipped: true, updated: 0 });
				}
				await ensureBeforeWrite();
				const result = await options.sticker.retagBatch({
					dryRun: options.run.dryRun,
					limit,
					runId: options.run.runId,
				});
				await audit("hygiene.sticker.retag", { limit, ...result });
				return workspaceResult(result);
			},
			label: "Hygiene sticker retag",
			name: "hygiene_sticker_retag_batch",
			parameters: Type.Object({
				limit: Type.Optional(Type.Number({ minimum: 1, maximum: 200 })),
			}),
		}),
		defineTool({
			description:
				"Record the final outcome of this hygiene run. Call once at the end with the actual mutation count and a concise summary.",
			execute: async (_id, args) => {
				const input = record(args);
				const mutatedCount =
					typeof input.mutatedCount === "number" ? Math.max(0, Math.floor(input.mutatedCount)) : 0;
				const summary =
					typeof input.summary === "string" && input.summary.trim().length > 0
						? input.summary.trim()
						: undefined;
				finishInFlight ??= options.service
					.recordRunOutcome({
						dryRun: options.run.dryRun,
						failed: input.failed === true,
						mutatedCount,
						runId: options.run.runId,
						...(summary === undefined ? {} : { summary }),
					})
					.catch((error: unknown) => {
						// A failed completion write may be retried, but a successful one is final.
						finishInFlight = undefined;
						throw error;
					});
				const state = await finishInFlight;
				return workspaceResult({
					runId: options.run.runId,
					runtime: state.runtime,
					settings: state.settings,
				});
			},
			label: "Hygiene run finish",
			name: "hygiene_run_finish",
			parameters: Type.Object({
				failed: Type.Optional(Type.Boolean()),
				mutatedCount: Type.Number({ minimum: 0 }),
				summary: Type.Optional(Type.String({ maxLength: 4_000 })),
			}),
		}),
	];
}

export interface DataHygieneToolsPort {
	readonly checkHealth: () => Promise<unknown>;
	readonly getState: () => Promise<unknown>;
	readonly spawnHygieneWorkspace: (
		input?: DataHygieneSpawnInput,
		options?: { readonly requestedBy?: string },
	) => Promise<DataHygieneSpawnOutput>;
}

export interface DataHygieneAuthorization {
	readonly allowed: boolean;
	readonly callerId?: string;
	readonly channelId?: string;
	readonly chatKind?: string;
	readonly isAdmin?: boolean;
	readonly platformConversationId?: string;
	readonly reason?: string;
	readonly sessionId?: string;
}

export function authorizeDataHygieneToolCall(input: {
	readonly caller: ResolvedImCallerContext;
	readonly toolName: string;
}): DataHygieneAuthorization {
	const { caller, toolName } = input;
	const base = {
		...(caller.senderPlatformId === undefined ? {} : { callerId: caller.senderPlatformId }),
		...(caller.channelId === undefined ? {} : { channelId: caller.channelId }),
		...(caller.chatKind === undefined ? {} : { chatKind: caller.chatKind }),
		...(caller.isAdmin === undefined ? {} : { isAdmin: caller.isAdmin }),
		...(caller.platformConversationId === undefined
			? {}
			: { platformConversationId: caller.platformConversationId }),
		...(caller.domainConversationId === undefined
			? {}
			: { sessionId: caller.domainConversationId }),
	};
	if (!(DATA_HYGIENE_ADMIN_TOOL_NAMES as readonly string[]).includes(toolName)) {
		return { ...base, allowed: false, reason: "unknown_data_hygiene_tool" };
	}
	if (caller.chatKind === "webui") return { ...base, allowed: true };
	if (caller.chatKind === "workspace") {
		return caller.workspaceKind !== "maintenance" && caller.isAdmin === true
			? { ...base, allowed: true }
			: { ...base, allowed: false, reason: "admin_required" };
	}
	if (caller.chatKind !== "private" && caller.chatKind !== "group") {
		return { ...base, allowed: false, reason: "disallowed_chat_kind" };
	}
	if (caller.isAdmin !== true || caller.senderPlatformId === undefined) {
		return { ...base, allowed: false, reason: "admin_required" };
	}
	return { ...base, allowed: true };
}

export interface AdminDataHygieneToolsOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly authorize?: (
		durableConversationId: string,
		toolName: string,
	) => Promise<DataHygieneAuthorization>;
	readonly logger: Logger;
	readonly service: DataHygieneToolsPort;
}

function text(value: unknown) {
	return {
		output: [
			{ text: typeof value === "string" ? value : JSON.stringify(value), type: "text" as const },
		],
	};
}

function failure(error: unknown) {
	return {
		isError: true as const,
		output: [
			{
				text: JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
				type: "text" as const,
			},
		],
	};
}

function adminTool(config: {
	readonly description: string;
	readonly execute: DurableToolRegistration["execute"];
	readonly name: (typeof DATA_HYGIENE_ADMIN_TOOL_NAMES)[number];
	readonly parameters: Record<string, unknown>;
}): DurableToolRegistration {
	return {
		deferred: true,
		description: config.description,
		execute: config.execute,
		name: config.name,
		parameters: config.parameters,
		surface: "both",
	};
}

/** Admin-gated durable extension for status, checks, and maintenance workspace spawning. */
export function createDataHygieneToolsExtension(
	options: AdminDataHygieneToolsOptions,
): DurableExtension {
	const run = async (
		name: (typeof DATA_HYGIENE_ADMIN_TOOL_NAMES)[number],
		conversationId: string,
		body: (auth: DataHygieneAuthorization) => Promise<unknown>,
	) => {
		let auth: DataHygieneAuthorization;
		if (options.authorize === undefined) {
			auth = { allowed: false, reason: "authorization_unavailable" };
		} else {
			try {
				auth = await options.authorize(conversationId, name);
			} catch {
				auth = { allowed: false, reason: "authorization_check_failed" };
			}
		}
		if (!auth.allowed) {
			await options.audit?.({
				action: `data_hygiene_tool.${name}`,
				...(auth.callerId === undefined ? {} : { actorId: auth.callerId }),
				actorKind: auth.callerId === undefined ? "agent" : "user",
				payload: { conversationId, reason: auth.reason ?? "denied" },
				reason: auth.reason ?? "denied",
				result: "denied",
				targetKind: "data-hygiene",
			});
			return failure(new Error(auth.reason ?? "admin_required"));
		}
		try {
			return text(await body(auth));
		} catch (error) {
			options.logger.warn("data hygiene admin tool failed", {
				error: error instanceof Error ? error.message : String(error),
				tool: name,
			});
			return failure(error);
		}
	};
	return {
		name: DATA_HYGIENE_ADMIN_EXTENSION_NAME,
		tools: [
			adminTool({
				description:
					"Show persisted data hygiene settings, runtime state, and the last health snapshot.",
				execute: async (_args, api) =>
					run(
						"hygiene_status",
						String(api.conversationId),
						async () => await options.service.getState(),
					),
				name: "hygiene_status",
				parameters: { properties: {}, type: "object" },
			}),
			adminTool({
				description:
					"Run a fresh data hygiene health check over memory candidates, sticker metadata, embeddings, and migration state.",
				execute: async (_args, api) =>
					run(
						"hygiene_check",
						String(api.conversationId),
						async () => await options.service.checkHealth(),
					),
				name: "hygiene_check",
				parameters: { properties: {}, type: "object" },
			}),
			adminTool({
				description:
					"Spawn an isolated maintenance workspace for a forced or threshold-triggered data hygiene run.",
				execute: async (args, api) =>
					run("hygiene_spawn", String(api.conversationId), async (auth) => {
						const input = record(args);
						const instructions =
							typeof input.instructions === "string" ? input.instructions.trim() : undefined;
						const scope =
							input.scope === "memory" ||
							input.scope === "sticker" ||
							input.scope === "runtime" ||
							input.scope === "all"
								? input.scope
								: "all";
						return await options.service.spawnHygieneWorkspace(
							{
								dryRun: typeof input.dryRun === "boolean" ? input.dryRun : undefined,
								force: typeof input.force === "boolean" ? input.force : undefined,
								...(instructions === undefined || instructions.length === 0
									? {}
									: { instructions }),
								scope,
							},
							{ requestedBy: auth.callerId ?? auth.chatKind ?? "admin-tool" },
						);
					}),
				name: "hygiene_spawn",
				parameters: {
					properties: {
						dryRun: { type: "boolean" },
						force: { type: "boolean" },
						instructions: { type: "string" },
						scope: { enum: ["memory", "sticker", "runtime", "all"], type: "string" },
					},
					type: "object",
				},
			}),
		],
	};
}

export { workspaceResult };
