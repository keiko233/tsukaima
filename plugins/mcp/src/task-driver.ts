import { isPlainObject } from "es-toolkit";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
	CallToolResultSchema,
	RELATED_TASK_META_KEY,
	type ElicitRequest,
	type ElicitResult,
	type Progress,
} from "@modelcontextprotocol/sdk/types.js";
import type {
	McpMediaBridgeResult,
	McpServerConfig,
	McpSideEffect,
	McpTaskMode,
	McpToolInfo,
} from "@tsukaima/contracts";
import type { ToolTaskReporter } from "@tsukaima/sdk";
import type { McpMediaBridge } from "./media-bridge.ts";
import { normalizedContent, type McpToolContent } from "./transport-helpers.ts";

export const DEFAULT_MCP_MAX_TASK_DURATION_MS = 600_000;
const MCP_META_KEY = "_meta" as const;

export interface McpToolCallResult {
	readonly content: readonly McpToolContent[];
	readonly isError: boolean;
	readonly mediaBridge?: McpMediaBridgeResult | undefined;
}

export interface EffectiveMcpTaskPolicy {
	readonly inlineGraceMs?: number | undefined;
	readonly maxTaskDurationMs: number;
	readonly sideEffect: McpSideEffect;
	readonly taskMode: McpTaskMode;
}

export type McpRemoteTaskReconcileResult =
	| {
			readonly result: McpToolCallResult;
			readonly status: "completed";
	  }
	| {
			readonly message?: string | undefined;
			readonly status: "cancelled" | "failed" | "input_required" | "running";
	  };

interface ActiveElicitationEntry {
	readonly reporter: ToolTaskReporter | undefined;
	readonly taskMode: McpTaskMode;
}

type ElicitContentValue = string | number | boolean | string[];

function isElicitContentValue(value: unknown): value is ElicitContentValue {
	return (
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean" ||
		(Array.isArray(value) && value.every((entry) => typeof entry === "string"))
	);
}

function toElicitContent(input: Record<string, unknown>): Record<string, ElicitContentValue> {
	const content: Record<string, ElicitContentValue> = {};
	for (const [key, value] of Object.entries(input)) {
		if (isElicitContentValue(value)) content[key] = value;
	}
	return content;
}

function registryKey(serverId: string, externalTaskId: string): string {
	return `${serverId}\0${externalTaskId}`;
}

function progressHandlerFor(
	reporter: ToolTaskReporter | undefined,
): ((progress: Progress) => void) | undefined {
	if (reporter === undefined) return undefined;
	return (progress) => {
		reporter.reportProgress({
			...(progress.progress === undefined ? {} : { current: progress.progress }),
			...(progress.message === undefined ? {} : { message: progress.message }),
			...(progress.total === undefined ? {} : { total: progress.total }),
		});
	};
}

async function finalizeToolResult(options: {
	readonly conversationId?: string | undefined;
	readonly mediaBridge?: McpMediaBridge | undefined;
	readonly rawResult: { readonly content?: readonly unknown[]; readonly isError?: boolean };
	readonly stagedInputMediaIds?: readonly string[] | undefined;
}): Promise<McpToolCallResult> {
	const normalized = normalizedContent(options.rawResult.content ?? []);
	const isError = options.rawResult.isError === true;
	if (options.mediaBridge === undefined) {
		return { content: normalized, isError };
	}
	const ingested = await options.mediaBridge.ingestToolOutput({
		content: normalized,
		conversationId: options.conversationId,
		isError,
		stagedInputMediaIds: options.stagedInputMediaIds,
	});
	return {
		content: ingested.content,
		isError,
		mediaBridge: ingested.bridge,
	};
}

/** Resolves effective MCP task policy for a single tool, strictly defaulting to `sync_only`. */
export function resolveEffectiveMcpTaskPolicy(
	config: McpServerConfig,
	toolName: string,
): EffectiveMcpTaskPolicy {
	const override = config.taskTools?.[toolName];
	const inlineGraceMs = override?.inlineGraceMs ?? config.inlineGraceMs;
	return {
		...(inlineGraceMs === undefined ? {} : { inlineGraceMs }),
		maxTaskDurationMs:
			override?.maxTaskDurationMs ?? config.maxTaskDurationMs ?? DEFAULT_MCP_MAX_TASK_DURATION_MS,
		sideEffect: override?.sideEffect ?? config.defaultSideEffect ?? "mutating",
		taskMode: override?.taskMode ?? config.taskMode ?? "sync_only",
	};
}

/** Returns true only when both the server and the tool declare SEP-1686 task-augmented calls. */
export function isNativeMcpTaskEligible(client: Client, tool: McpToolInfo | undefined): boolean {
	if (tool === undefined) return false;
	const supportsToolTasks = Boolean(client.getServerCapabilities()?.tasks?.requests?.tools?.call);
	return supportsToolTasks && (tool.taskSupport === "optional" || tool.taskSupport === "required");
}

export interface ExecuteNativeMcpTaskOptions {
	readonly args: Record<string, unknown>;
	readonly client: Client;
	readonly conversationId?: string | undefined;
	readonly maxTaskDurationMs: number;
	readonly mediaBridge?: McpMediaBridge | undefined;
	readonly reporter?: ToolTaskReporter | undefined;
	readonly serverId: string;
	readonly signal?: AbortSignal | undefined;
	readonly taskMode: McpTaskMode;
	readonly toolName: string;
}

export interface ExecuteDetachedMcpCallOptions {
	readonly args: Record<string, unknown>;
	readonly client: Client;
	readonly conversationId?: string | undefined;
	readonly maxTaskDurationMs: number;
	readonly mediaBridge?: McpMediaBridge | undefined;
	readonly reporter?: ToolTaskReporter | undefined;
	readonly serverId: string;
	readonly signal?: AbortSignal | undefined;
	readonly toolName: string;
}

export interface ReconcileRemoteMcpTaskOptions {
	readonly client: Client;
	readonly conversationId?: string | undefined;
	readonly externalTaskId: string;
	readonly mediaBridge?: McpMediaBridge | undefined;
	readonly serverId: string;
	readonly signal?: AbortSignal | undefined;
	readonly timeoutMs?: number | undefined;
}

/**
 * Coordinates SEP-1686 native MCP task execution, task-scoped elicitation routing, detached
 * legacy calls with progress streaming, cancellation, and post-restart task reconciliation.
 */
export class McpTaskDriver {
	readonly #activeElicitations = new Map<string, ActiveElicitationEntry>();

	clearServer(serverId: string): void {
		const prefix = `${serverId}\0`;
		for (const key of this.#activeElicitations.keys()) {
			if (key.startsWith(prefix)) this.#activeElicitations.delete(key);
		}
	}

	async handleElicitRequest(serverId: string, request: ElicitRequest): Promise<ElicitResult> {
		const externalTaskId = request.params[MCP_META_KEY]?.[RELATED_TASK_META_KEY]?.taskId;
		if (typeof externalTaskId !== "string" || externalTaskId.length === 0) {
			return { action: "decline" };
		}
		const entry = this.#activeElicitations.get(registryKey(serverId, externalTaskId));
		if (entry === undefined || entry.taskMode === "sync_only" || entry.reporter === undefined) {
			return { action: "decline" };
		}
		const schema =
			request.params.mode !== "url"
				? (request.params.requestedSchema as unknown as Record<string, unknown>)
				: undefined;
		try {
			const response = await entry.reporter.requestInput({
				kind: "elicitation",
				prompt: request.params.message,
				...(schema === undefined ? {} : { schema }),
			});
			if (response.approved === false) {
				return { action: "decline" };
			}
			if (isPlainObject(response.input)) {
				return { action: "accept", content: toElicitContent(response.input) };
			}
			return { action: "cancel" };
		} catch {
			return { action: "cancel" };
		}
	}

	async executeNativeTaskCall(options: ExecuteNativeMcpTaskOptions): Promise<McpToolCallResult> {
		const onprogress = progressHandlerFor(options.reporter);
		let staged: Awaited<ReturnType<McpMediaBridge["stageInputArguments"]>> | undefined;
		let registeredKey: string | undefined;
		let registeredEntry: ActiveElicitationEntry | undefined;
		try {
			staged =
				options.mediaBridge === undefined
					? undefined
					: await options.mediaBridge.stageInputArguments(options.args, {
							ttlMs: options.maxTaskDurationMs,
						});
			const stream = options.client.experimental.tasks.callToolStream(
				{ arguments: staged?.args ?? options.args, name: options.toolName },
				CallToolResultSchema,
				{
					...(onprogress === undefined ? {} : { onprogress }),
					...(options.signal === undefined ? {} : { signal: options.signal }),
					task: { ttl: options.maxTaskDurationMs },
					timeout: options.maxTaskDurationMs,
				},
			);
			for await (const message of stream) {
				switch (message.type) {
					case "taskCreated": {
						const externalTaskId = message.task.taskId;
						const key = registryKey(options.serverId, externalTaskId);
						const entry: ActiveElicitationEntry = {
							reporter: options.reporter,
							taskMode: options.taskMode,
						};
						this.#activeElicitations.set(key, entry);
						registeredKey = key;
						registeredEntry = entry;
						await options.reporter?.bindExternalTask({
							driver: "mcp_native",
							externalTaskId,
						});
						break;
					}
					case "taskStatus": {
						// Do not await requestInput here: letting the generator proceed lets requestStream
						// issue tasks/result and flush queued elicitation/create requests to the handler.
						options.reporter?.heartbeat();
						if (message.task.statusMessage !== undefined) {
							options.reporter?.reportProgress({ message: message.task.statusMessage });
						}
						break;
					}
					case "result": {
						return await finalizeToolResult({
							conversationId: options.conversationId,
							mediaBridge: options.mediaBridge,
							rawResult: message.result as {
								content?: readonly unknown[];
								isError?: boolean;
							},
							stagedInputMediaIds: staged?.stagedFiles.map((file) => file.mediaId),
						});
					}
					case "error": {
						throw message.error;
					}
				}
			}
			throw new Error(`MCP native task stream ended without a terminal result`);
		} finally {
			if (
				registeredKey !== undefined &&
				this.#activeElicitations.get(registeredKey) === registeredEntry
			) {
				this.#activeElicitations.delete(registeredKey);
			}
			await staged?.cleanup().catch(() => undefined);
		}
	}

	async executeDetachedCall(options: ExecuteDetachedMcpCallOptions): Promise<McpToolCallResult> {
		const onprogress = progressHandlerFor(options.reporter);
		let staged: Awaited<ReturnType<McpMediaBridge["stageInputArguments"]>> | undefined;
		try {
			staged =
				options.mediaBridge === undefined
					? undefined
					: await options.mediaBridge.stageInputArguments(options.args, {
							ttlMs: options.maxTaskDurationMs,
						});
			const result = (await options.client.callTool(
				{ arguments: staged?.args ?? options.args, name: options.toolName },
				undefined,
				{
					...(onprogress === undefined ? {} : { onprogress }),
					...(options.signal === undefined ? {} : { signal: options.signal }),
					timeout: options.maxTaskDurationMs,
				},
			)) as unknown as { content?: readonly unknown[]; isError?: boolean };
			return await finalizeToolResult({
				conversationId: options.conversationId,
				mediaBridge: options.mediaBridge,
				rawResult: result,
				stagedInputMediaIds: staged?.stagedFiles.map((file) => file.mediaId),
			});
		} finally {
			await staged?.cleanup().catch(() => undefined);
		}
	}

	async cancelRemoteTask(client: Client, externalTaskId: string, timeoutMs: number): Promise<void> {
		await client.experimental.tasks.cancelTask(externalTaskId, { timeout: timeoutMs });
	}

	async reconcileRemoteTask(
		options: ReconcileRemoteMcpTaskOptions,
	): Promise<McpRemoteTaskReconcileResult> {
		const requestOptions = {
			...(options.signal === undefined ? {} : { signal: options.signal }),
			...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
		};
		const task = await options.client.experimental.tasks.getTask(
			options.externalTaskId,
			requestOptions,
		);
		switch (task.status) {
			case "completed": {
				// CallToolResultSchema is mandatory here so the SDK does not throw reading undefined._zod.
				const rawResult = await options.client.experimental.tasks.getTaskResult(
					options.externalTaskId,
					CallToolResultSchema,
					requestOptions,
				);
				const result = await finalizeToolResult({
					conversationId: options.conversationId,
					mediaBridge: options.mediaBridge,
					rawResult: rawResult as {
						content?: readonly unknown[];
						isError?: boolean;
					},
				});
				return { result, status: "completed" };
			}
			case "failed":
				return {
					...(task.statusMessage === undefined ? {} : { message: task.statusMessage }),
					status: "failed",
				};
			case "cancelled":
				return {
					...(task.statusMessage === undefined ? {} : { message: task.statusMessage }),
					status: "cancelled",
				};
			case "input_required":
				return {
					...(task.statusMessage === undefined ? {} : { message: task.statusMessage }),
					status: "input_required",
				};
			case "working":
				return {
					...(task.statusMessage === undefined ? {} : { message: task.statusMessage }),
					status: "running",
				};
		}
	}
}

export const McpTaskBridge = McpTaskDriver;
