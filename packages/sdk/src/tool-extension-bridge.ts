import { isPlainObject } from "es-toolkit";
import type { AuditEntry } from "./host.ts";
import {
	resolveToolPolicy,
	resolveToolPolicyAccess,
	toolPayloadTooLarge,
	type ToolPolicyAccessContext,
} from "./policy.ts";
import type { PluginToolTaskExecutorPort } from "./task-policy-types.ts";
import {
	allocateModelToolNames,
	providerSafeToolName,
	providerToolNameAliases,
} from "./tool-names.ts";
import type {
	PluginTool,
	PluginToolInvocationResult,
	PluginToolRegistration,
	PluginToolsExtension,
	ToolInvocationContext,
} from "./types.ts";

class ToolSemaphore {
	readonly #limit: number;
	#active = 0;
	readonly #waiters: Array<{
		readonly reject: (error: Error) => void;
		readonly resolve: (release: () => void) => void;
	}> = [];

	constructor(limit: number) {
		this.#limit = Math.max(1, Math.floor(limit));
	}

	async acquire(signal?: AbortSignal): Promise<() => void> {
		if (this.#active < this.#limit) {
			this.#active += 1;
			return this.#releaseOnce();
		}
		if (signal?.aborted === true) throw new Error("Tool invocation timed out while queued");
		return await new Promise<() => void>((resolve, reject) => {
			const waiter = { reject, resolve };
			this.#waiters.push(waiter);
			const onAbort = () => {
				const index = this.#waiters.indexOf(waiter);
				if (index !== -1) this.#waiters.splice(index, 1);
				reject(new Error("Tool invocation timed out while queued"));
			};
			signal?.addEventListener("abort", onAbort, { once: true });
			const originalResolve = waiter.resolve;
			waiter.resolve = (release) => {
				signal?.removeEventListener("abort", onAbort);
				originalResolve(release);
			};
		});
	}

	#releaseOnce(): () => void {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const next = this.#waiters.shift();
			if (next === undefined) {
				this.#active -= 1;
				return;
			}
			next.resolve(this.#releaseOnce());
		};
	}
}

export const PLUGIN_TOOLS_EXTENSION_NAME = "tsukaima-plugin-tools";

export interface PluginToolsExtensionOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	/** Called only when auditing or a duplicate name fails; never affects the tool result. */
	readonly logger?: (message: string, error?: unknown) => void;
	/** Verbose per-invocation diagnostics (start, finish, denial). Failures are swallowed. */
	readonly debug?: (message: string, fields?: Record<string, unknown>) => void;
	/** Trace-level per-invocation diagnostics. Failures are swallowed. */
	readonly trace?: (message: string, fields?: Record<string, unknown>) => void;
	readonly name?: string;
	/** Additional policy context or a resolver invoked per tool execution. */
	readonly policyContext?:
		| ToolPolicyAccessContext
		| ((
				tool: PluginTool,
				context: ToolInvocationContext,
		  ) => ToolPolicyAccessContext | Promise<ToolPolicyAccessContext>);
	/** Model-visibility filter; defaults to the tool policy's `visibility === "model"`. */
	readonly filter?: (tool: PluginTool) => boolean;
	/**
	 * Built-in model tool names that plugin shorthands must not shadow. The server passes the
	 * prompt, workspace, schedule, coding, and `tool_search` names; standalone embedders may omit it.
	 */
	readonly reservedNames?: readonly string[] | (() => readonly string[]);
	/** Optional AgentTaskManager bridge used only when a tool explicitly opts into async/auto_detach. */
	readonly taskExecutor?: PluginToolTaskExecutorPort | undefined;
}

type PluginToolSource = () => readonly PluginTool[];
type PluginToolInvoker = (
	name: string,
	input: Record<string, unknown>,
	context?: ToolInvocationContext,
) => Promise<PluginToolInvocationResult>;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function textOutput(text: string): { readonly type: "text"; readonly text: string }[] {
	return [{ text, type: "text" }];
}

function readAbortSignal(value: unknown): AbortSignal | undefined {
	if (!isPlainObject(value)) return undefined;
	const candidate = value.abortSignal;
	if (typeof candidate !== "object" || candidate === null) return undefined;
	if (
		"aborted" in candidate &&
		typeof candidate.aborted === "boolean" &&
		"addEventListener" in candidate &&
		typeof candidate.addEventListener === "function" &&
		"removeEventListener" in candidate &&
		typeof candidate.removeEventListener === "function"
	) {
		return candidate as AbortSignal;
	}
	return undefined;
}

function warn(
	logger: PluginToolsExtensionOptions["logger"],
	message: string,
	error?: unknown,
): void {
	try {
		logger?.(message, error);
	} catch {}
}

function toolLog(
	logger: PluginToolsExtensionOptions["debug"],
	message: string,
	fields: Record<string, unknown>,
): void {
	try {
		logger?.(message, fields);
	} catch {}
}

/**
 * Adapts the plugin tool registry to one pi-durable extension. The tool list is read
 * lazily on every resolution, so a plugin that registers or removes a tool while the
 * process runs is reflected on the next model request without reinstalling the extension.
 */
export function createPluginToolsExtension(
	source: PluginToolSource,
	invoke: PluginToolInvoker,
	options: PluginToolsExtensionOptions = {},
): PluginToolsExtension {
	const registrations = new Map<
		string,
		{
			readonly modelName: string;
			readonly tool: PluginTool;
			readonly registration: PluginToolRegistration;
		}
	>();

	const audit = async (entry: AuditEntry): Promise<void> => {
		if (options.audit === undefined) return;
		try {
			await options.audit(entry);
		} catch (error) {
			warn(options.logger, "plugin tool audit failed", error);
		}
	};

	const semaphores = new Map<string, ToolSemaphore>();
	const semaphoreFor = (tool: PluginTool): ToolSemaphore => {
		const policy = resolveToolPolicy(tool);
		const key = `${tool.name}:${policy.maxConcurrent}`;
		const existing = semaphores.get(key);
		if (existing !== undefined) return existing;
		const created = new ToolSemaphore(policy.maxConcurrent);
		semaphores.set(key, created);
		return created;
	};

	const policyContextFor = async (
		tool: PluginTool,
		context: ToolInvocationContext,
	): Promise<ToolPolicyAccessContext> =>
		typeof options.policyContext === "function"
			? options.policyContext(tool, context)
			: (options.policyContext ?? {});

	const registrationFor = (
		tool: PluginTool,
		modelName: string,
		aliases: readonly string[],
	): PluginToolRegistration => {
		const existing = registrations.get(tool.name);
		if (
			existing?.tool === tool &&
			existing.modelName === modelName &&
			existing.registration.aliases?.join("\0") === aliases.join("\0")
		) {
			return existing.registration;
		}
		const resolvedPolicy = resolveToolPolicy(tool);
		const registration: PluginToolRegistration = {
			description: tool.description,
			...(resolvedPolicy.lazy ? { deferred: true as const } : {}),
			...(resolvedPolicy.silentBackground === true ? { silentBackground: true as const } : {}),
			surface: resolvedPolicy.surface ?? "both",
			async execute(args, api, toolContext) {
				const input = isPlainObject(args) ? args : {};
				const conversationId = String(api.conversationId);
				const callId = api.callId === undefined ? undefined : String(api.callId);
				const callerSignal = readAbortSignal(toolContext);
				const invocationContext: ToolInvocationContext = {
					...(callId === undefined ? {} : { callId }),
					conversationId,
				};
				const startedAtMs = Date.now();
				const logDenied = (reason: string): void => {
					toolLog(options.debug, "plugin tool invocation denied", {
						conversationId,
						durationMs: Date.now() - startedAtMs,
						ok: false,
						reason,
						tool: tool.name,
					});
				};
				toolLog(options.trace, "plugin tool invocation started", {
					conversationId,
					inputKeys: Object.keys(input),
					tool: tool.name,
				});
				const policy = resolveToolPolicy(tool);
				const resolvedPolicyContext = await policyContextFor(tool, invocationContext);
				const mergedCapabilities =
					resolvedPolicyContext.channelCapabilities !== undefined ||
					resolvedPolicyContext.conversationCapabilities !== undefined ||
					invocationContext.conversationCapabilities !== undefined
						? [
								...new Set([
									...(invocationContext.conversationCapabilities ?? []),
									...(resolvedPolicyContext.channelCapabilities ?? []),
									...(resolvedPolicyContext.conversationCapabilities ?? []),
								]),
							]
						: undefined;
				const mergedAllowedTools =
					resolvedPolicyContext.allowedTools ??
					resolvedPolicyContext.conversationAllowedTools ??
					invocationContext.allowedTools;
				const effectiveInvocationContext: ToolInvocationContext = {
					...invocationContext,
					...(resolvedPolicyContext.platformConversationId === undefined
						? {}
						: { platformConversationId: resolvedPolicyContext.platformConversationId }),
					...(resolvedPolicyContext.chatKind === undefined
						? {}
						: { chatKind: resolvedPolicyContext.chatKind }),
					...(resolvedPolicyContext.channelId === undefined
						? {}
						: { channelId: resolvedPolicyContext.channelId }),
					...(resolvedPolicyContext.senderPlatformId === undefined
						? {}
						: { senderPlatformId: resolvedPolicyContext.senderPlatformId }),
					...(resolvedPolicyContext.userId === undefined
						? {}
						: { userId: resolvedPolicyContext.userId }),
					...(resolvedPolicyContext.isAdmin === undefined
						? {}
						: { isAdmin: resolvedPolicyContext.isAdmin }),
					...(resolvedPolicyContext.role === undefined ? {} : { role: resolvedPolicyContext.role }),
					...(resolvedPolicyContext.taskKind === undefined
						? {}
						: { taskKind: resolvedPolicyContext.taskKind }),
					...(mergedAllowedTools === undefined ? {} : { allowedTools: mergedAllowedTools }),
					...(mergedCapabilities === undefined
						? {}
						: { conversationCapabilities: mergedCapabilities }),
				};
				const decision = resolveToolPolicyAccess(tool, {
					...effectiveInvocationContext,
					...resolvedPolicyContext,
				});
				if (!decision.allowed) {
					logDenied(decision.reason ?? "denied");
					await audit({
						action: "plugin.tool.invoke",
						payload: { conversationId, tool: tool.name },
						reason: decision.reason ?? "denied",
						result: "denied",
						targetId: tool.name,
						targetKind: "plugin-tool",
					});
					return {
						isError: true,
						output: textOutput(
							`Tool ${tool.name} is not available: ${decision.reason ?? "denied"}`,
						),
					};
				}
				if (toolPayloadTooLarge(tool, input)) {
					logDenied(`payload_too_large:${policy.maxPayloadBytes}`);
					await audit({
						action: "plugin.tool.invoke",
						payload: { conversationId, tool: tool.name },
						reason: `payload_too_large:${policy.maxPayloadBytes}`,
						result: "denied",
						targetId: tool.name,
						targetKind: "plugin-tool",
					});
					return {
						isError: true,
						output: textOutput(`Tool ${tool.name} input exceeds ${policy.maxPayloadBytes} bytes`),
					};
				}
				const semaphore = semaphoreFor(tool);
				const taskPolicy = policy.task;
				if (
					options.taskExecutor !== undefined &&
					taskPolicy !== undefined &&
					(taskPolicy.blockingMode === "auto_detach" || taskPolicy.blockingMode === "always_async")
				) {
					const acquireTimeoutMs = Math.max(
						0,
						Math.floor(taskPolicy.inlineGraceMs ?? policy.timeoutMs),
					);
					const acquireController = new AbortController();
					let acquireTimedOut = false;
					let acquireAborted = false;
					const onAcquireAbort = (): void => {
						acquireAborted = true;
						acquireController.abort(callerSignal?.reason);
					};
					if (callerSignal !== undefined) {
						if (callerSignal.aborted) {
							onAcquireAbort();
						} else {
							callerSignal.addEventListener("abort", onAcquireAbort, { once: true });
						}
					}
					let acquireTimer: ReturnType<typeof setTimeout> | undefined;
					if (acquireTimeoutMs === 0) {
						acquireTimedOut = true;
						acquireController.abort();
					} else {
						acquireTimer = setTimeout(() => {
							acquireTimedOut = true;
							acquireController.abort();
						}, acquireTimeoutMs);
					}
					let release: (() => void) | undefined;
					try {
						release = await semaphore.acquire(acquireController.signal);
					} catch (error) {
						const message = acquireAborted
							? `Tool ${tool.name} aborted`
							: acquireTimedOut
								? `Tool ${tool.name} timed out while waiting for concurrency slot`
								: errorText(error);
						toolLog(options.debug, "plugin tool invocation failed", {
							conversationId,
							durationMs: Date.now() - startedAtMs,
							ok: false,
							reason: message,
							tool: tool.name,
						});
						await audit({
							action: "plugin.tool.invoke",
							payload: { conversationId, tool: tool.name },
							reason: message,
							result: "failed",
							targetId: tool.name,
							targetKind: "plugin-tool",
						});
						return {
							isError: true,
							output: textOutput(`Tool ${tool.name} failed: ${message}`),
						};
					} finally {
						if (acquireTimer !== undefined) clearTimeout(acquireTimer);
						callerSignal?.removeEventListener("abort", onAcquireAbort);
					}
					try {
						const result = await options.taskExecutor.runManagedTool({
							args: input,
							...(callId === undefined ? {} : { callId }),
							executeTool: (signal, reporter) =>
								invoke(tool.name, input, {
									...effectiveInvocationContext,
									signal,
									task: reporter,
								}),
							invocationContext: effectiveInvocationContext,
							policy,
							releaseSemaphore: release,
							taskPolicy: {
								blockingMode: taskPolicy.blockingMode,
								cancelOnParentInterrupt: taskPolicy.cancelOnParentInterrupt ?? false,
								...(taskPolicy.inlineGraceMs === undefined
									? {}
									: { inlineGraceMs: taskPolicy.inlineGraceMs }),
								...(taskPolicy.maxTaskDurationMs === undefined
									? {}
									: { maxTaskDurationMs: taskPolicy.maxTaskDurationMs }),
								sideEffect: taskPolicy.sideEffect ?? "mutating",
								wakeupPolicy: taskPolicy.wakeupPolicy ?? "auto_wake",
							},
							tool,
							...(callerSignal === undefined ? {} : { turnSignal: callerSignal }),
						});
						await audit({
							action: "plugin.tool.invoke",
							payload: { conversationId, tool: tool.name },
							result: result.isError === true ? "failed" : "ok",
							targetId: tool.name,
							targetKind: "plugin-tool",
						});
						toolLog(options.debug, "plugin tool managed invocation finished", {
							conversationId,
							durationMs: Date.now() - startedAtMs,
							ok: result.isError !== true,
							tool: tool.name,
						});
						return result;
					} catch (error) {
						release();
						const message = errorText(error);
						toolLog(options.debug, "plugin tool managed invocation failed", {
							conversationId,
							durationMs: Date.now() - startedAtMs,
							ok: false,
							reason: message,
							tool: tool.name,
						});
						await audit({
							action: "plugin.tool.invoke",
							payload: { conversationId, tool: tool.name },
							reason: message,
							result: "failed",
							targetId: tool.name,
							targetKind: "plugin-tool",
						});
						return {
							isError: true,
							output: textOutput(`Tool ${tool.name} failed: ${message}`),
						};
					}
				}
				const controller = new AbortController();
				let timedOut = false;
				let callerAborted = false;
				const onCallerAbort = (): void => {
					callerAborted = true;
					controller.abort(callerSignal?.reason);
				};
				if (callerSignal !== undefined) {
					if (callerSignal.aborted) {
						onCallerAbort();
					} else {
						callerSignal.addEventListener("abort", onCallerAbort, { once: true });
					}
				}
				const timer = setTimeout(() => {
					timedOut = true;
					controller.abort();
				}, policy.timeoutMs);
				let release: (() => void) | undefined;
				try {
					release = await semaphore.acquire(controller.signal);
					if (timedOut) throw new Error(`Tool ${tool.name} timed out after ${policy.timeoutMs}ms`);
					if (callerAborted) throw new Error(`Tool ${tool.name} aborted`);
					const toolAbortError = (): Error =>
						timedOut
							? new Error(`Tool ${tool.name} timed out after ${policy.timeoutMs}ms`)
							: new Error(`Tool ${tool.name} aborted`);
					const execution = Promise.resolve().then(() =>
						invoke(tool.name, input, {
							...effectiveInvocationContext,
							signal: controller.signal,
						}),
					);
					const timeout = new Promise<never>((_resolve, reject) => {
						if (controller.signal.aborted) {
							reject(toolAbortError());
							return;
						}
						controller.signal.addEventListener("abort", () => reject(toolAbortError()), {
							once: true,
						});
					});
					void execution.catch(() => undefined);
					const outcome = await Promise.race([execution, timeout]);
					if (!outcome.ok) {
						if (outcome.reason === "permission_denied") {
							logDenied(`permission_denied:${outcome.permission}`);
							await audit({
								action: "plugin.tool.invoke",
								payload: { conversationId, tool: tool.name },
								reason: `permission_denied:${outcome.permission}`,
								result: "denied",
								targetId: tool.name,
								targetKind: "plugin-tool",
							});
							return {
								isError: true,
								output: textOutput(
									`Permission denied for tool ${tool.name}: ${outcome.permission}`,
								),
							};
						}
						const reason = `${outcome.reason}${outcome.message === undefined ? "" : `:${outcome.message}`}`;
						logDenied(reason);
						await audit({
							action: "plugin.tool.invoke",
							payload: { conversationId, tool: tool.name },
							reason,
							result: "denied",
							targetId: tool.name,
							targetKind: "plugin-tool",
						});
						return {
							isError: true,
							output: textOutput(
								`Tool ${tool.name} is not available: ${outcome.message ?? outcome.reason}`,
							),
						};
					}
					await audit({
						action: "plugin.tool.invoke",
						payload: { conversationId, tool: tool.name },
						result: "ok",
						targetId: tool.name,
						targetKind: "plugin-tool",
					});
					toolLog(options.debug, "plugin tool invocation finished", {
						conversationId,
						durationMs: Date.now() - startedAtMs,
						ok: true,
						tool: tool.name,
					});
					return {
						output: [
							...outcome.result.content.map((part) => ({
								text: part.text,
								type: "text" as const,
							})),
							...(outcome.result.images ?? []).map((image) => ({
								data: image.data,
								mimeType: image.mimeType,
								type: "image" as const,
							})),
						],
					};
				} catch (error) {
					const message = errorText(error);
					const reason = timedOut ? `timeout:${policy.timeoutMs}` : message;
					toolLog(
						options.debug,
						timedOut ? "plugin tool invocation timed out" : "plugin tool invocation failed",
						{
							conversationId,
							durationMs: Date.now() - startedAtMs,
							ok: false,
							reason,
							tool: tool.name,
						},
					);
					await audit({
						action: "plugin.tool.invoke",
						payload: { conversationId, tool: tool.name },
						reason,
						result: "failed",
						targetId: tool.name,
						targetKind: "plugin-tool",
					});
					return {
						isError: true,
						output: textOutput(`Tool ${tool.name} failed: ${message}`),
					};
				} finally {
					clearTimeout(timer);
					callerSignal?.removeEventListener("abort", onCallerAbort);
					release?.();
				}
			},
			name: modelName,
			parameters: tool.parameters,
			canonicalName: tool.name,
			aliases,
		};
		registrations.set(tool.name, { modelName, registration, tool });
		return registration;
	};

	const extension: PluginToolsExtension = {
		name: options.name ?? PLUGIN_TOOLS_EXTENSION_NAME,
		get tools() {
			let current: readonly PluginTool[];
			try {
				current = source();
			} catch (error) {
				warn(options.logger, "plugin tool listing failed", error);
				return [];
			}
			const names = new Set<string>();
			const filtered: PluginTool[] = [];
			for (const tool of current) {
				if (names.has(tool.name)) {
					warn(options.logger, `duplicate plugin tool name ${tool.name}`);
					continue;
				}
				if (!(options.filter?.(tool) ?? resolveToolPolicy(tool).visibility === "model")) {
					continue;
				}
				names.add(tool.name);
				filtered.push(tool);
			}
			const reservedNames =
				typeof options.reservedNames === "function"
					? options.reservedNames()
					: (options.reservedNames ?? []);
			const allocated = allocateModelToolNames(filtered, { reservedNames });
			const canonicalNames = new Set(filtered.map((tool) => tool.name));
			const reserved = new Set(reservedNames);
			const claims = new Map<string, Set<string>>();
			for (const tool of filtered) {
				for (const alias of providerToolNameAliases(tool)) {
					const owners = claims.get(alias) ?? new Set<string>();
					owners.add(tool.name);
					claims.set(alias, owners);
				}
			}
			const tools = filtered.map((tool) => {
				const modelName = allocated.get(tool.name) ?? providerSafeToolName(tool.name);
				const aliases = providerToolNameAliases(tool).filter(
					(alias) =>
						alias === tool.name ||
						(!reserved.has(alias) && !canonicalNames.has(alias) && claims.get(alias)?.size === 1),
				);
				return registrationFor(tool, modelName, aliases);
			});
			for (const name of registrations.keys()) {
				if (!names.has(name)) registrations.delete(name);
			}
			return tools;
		},
	};
	return extension;
}
