import { Type } from "typebox";
import type { DurableExtension, DurableToolRegistration } from "@tsukaima/core";
import type {
	ToolCompressionSpawnInput,
	ToolCompressionState,
	ToolSourceKind,
	ToolCompressionStatus,
} from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { record } from "../records.ts";
import type { ResolvedImCallerContext } from "./im-caller-context.ts";
import type { ToolCompressionService } from "./tool-compression.ts";

export const TOOL_COMPRESSION_ADMIN_EXTENSION_NAME = "tsukaima-tool-compression-tools";
export const TOOL_COMPRESSION_ADMIN_TOOL_NAMES = [
	"tool_compression_list",
	"tool_compression_check",
	"tool_compression_save",
	"tool_compression_reset",
	"tool_compression_spawn",
] as const;

export interface ToolCompressionToolsPort {
	readonly checkForUpdates: (options?: {
		readonly allowAutoCompress?: boolean;
		readonly emitAlert?: boolean;
		readonly reason?: string;
	}) => Promise<ToolCompressionState>;
	readonly getState: () => Promise<ToolCompressionState>;
	readonly resetOverride: (toolName: string) => Promise<ToolCompressionState>;
	readonly saveOverride: (input: {
		readonly compressedDescription: string;
		readonly enabled?: boolean;
		readonly mode?: "manual" | "workspace_agent" | "auto_hook";
		readonly toolName: string;
	}) => Promise<ToolCompressionState>;
	readonly spawnCompressionWorkspace: (
		input?: ToolCompressionSpawnInput,
		options?: {
			readonly mode?: "manual" | "workspace_agent" | "auto_hook";
			readonly requestedBy?: string;
		},
	) => Promise<{
		readonly chatId: string;
		readonly sessionId: string;
		readonly targetTools: readonly string[];
		readonly taskId: string | null;
	}>;
}

export interface ToolCompressionAuthorization {
	readonly allowed: boolean;
	readonly callerId?: string;
	readonly channelId?: string;
	readonly chatKind?: string;
	readonly isAdmin?: boolean;
	readonly platformConversationId?: string;
	readonly reason?: string;
	readonly sessionId?: string;
}

export function authorizeToolCompressionToolCall(input: {
	readonly caller: ResolvedImCallerContext;
	readonly toolName: string;
}): ToolCompressionAuthorization {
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
	if (!(TOOL_COMPRESSION_ADMIN_TOOL_NAMES as readonly string[]).includes(toolName)) {
		return { ...base, allowed: false, reason: "unknown_tool_compression_tool" };
	}
	if (caller.chatKind === "webui") return { ...base, allowed: true };
	if (caller.chatKind === "workspace") {
		return caller.isAdmin === true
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

function summarizeCatalog(
	state: ToolCompressionState,
	filter: {
		readonly onlyPending?: boolean;
		readonly sourceKind?: ToolSourceKind;
		readonly status?: ToolCompressionStatus;
	} = {},
) {
	const tools = state.tools
		.filter((tool) =>
			filter.sourceKind === undefined ? true : tool.sourceKind === filter.sourceKind,
		)
		.filter((tool) => (filter.status === undefined ? true : tool.status === filter.status))
		.filter((tool) => (filter.onlyPending === true ? tool.needsCompression : true))
		.map((tool) => ({
			compressedChars: tool.compressedChars,
			compressedTokens: tool.compressedTokens,
			effectiveTokens: tool.effectiveTokens,
			inScope: tool.inScope,
			name: tool.name,
			needsCompression: tool.needsCompression,
			originalChars: tool.originalChars,
			originalTokens: tool.originalTokens,
			overrideEnabled: tool.overrideEnabled,
			savedTokens: tool.savedTokens,
			sourceId: tool.sourceId,
			sourceKind: tool.sourceKind,
			status: tool.status,
		}));
	return {
		alert: state.alert,
		count: tools.length,
		settings: state.settings,
		tools,
	};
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

/**
 * Tools attached to coding workspaces so a spawned Workspace Agent can inspect original tool
 * descriptions + parameter schemas and write compressed descriptions straight to the database.
 */
export function createWorkspaceToolCompressionTools(
	service: Pick<ToolCompressionService, "getState" | "resetOverride" | "saveOverride">,
): WorkspaceToolDefinition[] {
	return [
		defineTool({
			description:
				"List tools tracked for description compression with token counts, source kind, and status (uncompressed, compressed, stale, disabled).",
			execute: async (_id, args) => {
				const input = record(args);
				const state = await service.getState();
				const sourceKind =
					input.sourceKind === "mcp" ||
					input.sourceKind === "plugin" ||
					input.sourceKind === "builtin"
						? input.sourceKind
						: undefined;
				const status =
					input.status === "uncompressed" ||
					input.status === "compressed" ||
					input.status === "stale" ||
					input.status === "disabled"
						? input.status
						: undefined;
				return workspaceResult(
					summarizeCatalog(state, {
						...(input.onlyPending === true ? { onlyPending: true } : {}),
						...(sourceKind === undefined ? {} : { sourceKind }),
						...(status === undefined ? {} : { status }),
					}),
				);
			},
			label: "Tool compression list",
			name: "tool_compression_list",
			parameters: Type.Object({
				onlyPending: Type.Optional(Type.Boolean()),
				sourceKind: Type.Optional(
					Type.Union([Type.Literal("mcp"), Type.Literal("plugin"), Type.Literal("builtin")]),
				),
				status: Type.Optional(
					Type.Union([
						Type.Literal("uncompressed"),
						Type.Literal("compressed"),
						Type.Literal("stale"),
						Type.Literal("disabled"),
					]),
				),
			}),
		}),
		defineTool({
			description:
				"Read the full original description, parameter summary, current compressed description, and hash/status of one tool.",
			execute: async (_id, args) => {
				const input = record(args);
				const toolName = typeof input.toolName === "string" ? input.toolName.trim() : "";
				if (toolName.length === 0) throw new Error("toolName is required");
				const state = await service.getState();
				const entry = state.tools.find(
					(tool) => tool.name === toolName || tool.modelName === toolName,
				);
				if (entry === undefined) throw new Error(`Unknown tool: ${toolName}`);
				return workspaceResult(entry);
			},
			label: "Tool compression get",
			name: "tool_compression_get",
			parameters: Type.Object({
				toolName: Type.String(),
			}),
		}),
		defineTool({
			description:
				"Save a compressed description override for one tool into the database. Takes effect immediately on subsequent model turns.",
			execute: async (_id, args) => {
				const input = record(args);
				const toolName = typeof input.toolName === "string" ? input.toolName.trim() : "";
				const compressedDescription =
					typeof input.compressedDescription === "string" ? input.compressedDescription.trim() : "";
				if (toolName.length === 0) throw new Error("toolName is required");
				if (compressedDescription.length === 0) {
					throw new Error("compressedDescription is required");
				}
				const state = await service.saveOverride({
					compressedDescription,
					...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
					mode: "workspace_agent",
					toolName,
				});
				const saved = state.tools.find(
					(tool) => tool.name === toolName || tool.modelName === toolName,
				);
				return workspaceResult({
					saved,
					totalSavedTokens: state.alert.totalSavedTokens,
				});
			},
			label: "Tool compression save",
			name: "tool_compression_save",
			parameters: Type.Object({
				compressedDescription: Type.String(),
				enabled: Type.Optional(Type.Boolean()),
				toolName: Type.String(),
			}),
		}),
		defineTool({
			description:
				"Reset one tool's compressed description override back to its original description.",
			execute: async (_id, args) => {
				const input = record(args);
				const toolName = typeof input.toolName === "string" ? input.toolName.trim() : "";
				if (toolName.length === 0) throw new Error("toolName is required");
				const state = await service.resetOverride(toolName);
				return workspaceResult({ alert: state.alert, reset: toolName });
			},
			label: "Tool compression reset",
			name: "tool_compression_reset",
			parameters: Type.Object({
				toolName: Type.String(),
			}),
		}),
	];
}

export interface AdminToolCompressionToolsOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly authorize?: (
		durableConversationId: string,
		toolName: string,
	) => Promise<ToolCompressionAuthorization>;
	readonly logger: Logger;
	readonly service: ToolCompressionToolsPort;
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
	readonly name: (typeof TOOL_COMPRESSION_ADMIN_TOOL_NAMES)[number];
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

/**
 * Admin-gated durable extension so chat/WebUI administrators can inspect tool compression
 * state, check for upstream updates, rewrite descriptions, or spawn a compression workspace.
 */
export function createToolCompressionToolsExtension(
	options: AdminToolCompressionToolsOptions,
): DurableExtension {
	const run = async (
		name: (typeof TOOL_COMPRESSION_ADMIN_TOOL_NAMES)[number],
		conversationId: string,
		body: (auth: ToolCompressionAuthorization) => Promise<unknown>,
	) => {
		let auth: ToolCompressionAuthorization;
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
				action: `tool_compression_tool.${name}`,
				...(auth.callerId === undefined ? {} : { actorId: auth.callerId }),
				actorKind: auth.callerId === undefined ? "agent" : "user",
				payload: { conversationId, reason: auth.reason ?? "denied" },
				reason: auth.reason ?? "denied",
				result: "denied",
				targetKind: "tool-compression",
			});
			return failure(new Error(auth.reason ?? "admin_required"));
		}
		try {
			return text(await body(auth));
		} catch (error) {
			options.logger.warn("tool compression admin tool failed", {
				error: error instanceof Error ? error.message : String(error),
				tool: name,
			});
			return failure(error);
		}
	};

	return {
		name: TOOL_COMPRESSION_ADMIN_EXTENSION_NAME,
		tools: [
			adminTool({
				description:
					"List model tools and their compression state, token counts, and pending/stale alerts.",
				name: "tool_compression_list",
				parameters: {
					properties: {
						onlyPending: { type: "boolean" },
						sourceKind: { enum: ["mcp", "plugin", "builtin"], type: "string" },
					},
					type: "object",
				},
				execute: async (args, api) =>
					run("tool_compression_list", String(api.conversationId), async () => {
						const input = record(args);
						const state = await options.service.getState();
						const sourceKind =
							input.sourceKind === "mcp" ||
							input.sourceKind === "plugin" ||
							input.sourceKind === "builtin"
								? input.sourceKind
								: undefined;
						return summarizeCatalog(state, {
							...(input.onlyPending === true ? { onlyPending: true } : {}),
							...(sourceKind === undefined ? {} : { sourceKind }),
						});
					}),
			}),
			adminTool({
				description: "Scan current tools for description updates or newly added long descriptions.",
				name: "tool_compression_check",
				parameters: { properties: {}, type: "object" },
				execute: async (_args, api) =>
					run("tool_compression_check", String(api.conversationId), async () => {
						const state = await options.service.checkForUpdates({
							allowAutoCompress: false,
							emitAlert: true,
							reason: "admin_tool_check",
						});
						return { alert: state.alert, settings: state.settings };
					}),
			}),
			adminTool({
				description: "Save a compressed description override for one tool into the database.",
				name: "tool_compression_save",
				parameters: {
					properties: {
						compressedDescription: { type: "string" },
						enabled: { type: "boolean" },
						toolName: { type: "string" },
					},
					required: ["toolName", "compressedDescription"],
					type: "object",
				},
				execute: async (args, api) =>
					run("tool_compression_save", String(api.conversationId), async () => {
						const input = record(args);
						const toolName = typeof input.toolName === "string" ? input.toolName.trim() : "";
						const compressedDescription =
							typeof input.compressedDescription === "string"
								? input.compressedDescription.trim()
								: "";
						const state = await options.service.saveOverride({
							compressedDescription,
							...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
							mode: "manual",
							toolName,
						});
						return {
							alert: state.alert,
							tool: state.tools.find((entry) => entry.name === toolName),
						};
					}),
			}),
			adminTool({
				description: "Reset one tool's compressed description override back to its original text.",
				name: "tool_compression_reset",
				parameters: {
					properties: { toolName: { type: "string" } },
					required: ["toolName"],
					type: "object",
				},
				execute: async (args, api) =>
					run("tool_compression_reset", String(api.conversationId), async () => {
						const input = record(args);
						const toolName = typeof input.toolName === "string" ? input.toolName.trim() : "";
						const state = await options.service.resetOverride(toolName);
						return { alert: state.alert };
					}),
			}),
			adminTool({
				description:
					"Immediately spawn a Workspace Agent session to inspect and compress pending or specified tool descriptions.",
				name: "tool_compression_spawn",
				parameters: {
					properties: {
						instructions: { type: "string" },
						onlyPending: { type: "boolean" },
						toolNames: { items: { type: "string" }, type: "array" },
					},
					type: "object",
				},
				execute: async (args, api) =>
					run("tool_compression_spawn", String(api.conversationId), async (auth) => {
						const input = record(args);
						const toolNames = Array.isArray(input.toolNames)
							? input.toolNames.filter((entry): entry is string => typeof entry === "string")
							: undefined;
						const instructions =
							typeof input.instructions === "string" ? input.instructions.trim() : undefined;
						return await options.service.spawnCompressionWorkspace(
							{
								...(instructions === undefined || instructions.length === 0
									? {}
									: { instructions }),
								...(typeof input.onlyPending === "boolean"
									? { onlyPending: input.onlyPending }
									: {}),
								...(toolNames === undefined || toolNames.length === 0 ? {} : { toolNames }),
							},
							{
								mode: "workspace_agent",
								requestedBy: auth.callerId ?? auth.chatKind ?? "admin-tool",
							},
						);
					}),
			}),
		],
	};
}
