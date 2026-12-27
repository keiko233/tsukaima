import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SandboxUnavailableError, type ProcessExecutor } from "@tsukaima/coding";
import type {
	AuthChain,
	DurableToolRegistration,
	JsonObject,
	JsonValue,
	ToolGateRequest,
	ToolPolicyGate,
} from "@tsukaima/core";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type { Logger } from "../logging.ts";
import type { MediaService } from "./media-service.ts";
import {
	collectSandboxOutputs,
	stageSandboxInputs,
	type SandboxOutputFile,
} from "./sandbox-files.ts";
import type { AgentTaskManager } from "./tasks/agent-task-manager.ts";
import { executeManagedProcess } from "./tasks/exec-process-driver.ts";
import { adaptDurableToolRegistration } from "./tool-registration-adapter.ts";

export const CODE_RUN_TOOL_NAME = "code_run";

const DEFAULT_CODE_RUN_TIMEOUT_MS = 30_000;
const MAX_CODE_RUN_TIMEOUT_MS = 120_000;
const MAX_CODE_RUN_OUTPUT_BYTES = 64 * 1024;
const MAX_CODE_BYTES = 256 * 1024;

export type CodeRunRuntime = "python" | "bun" | "bash";

export interface CodeRunToolOptions {
	/**
	 * Explicit opt-in for admin-only DirectExecutor fallback (mirrors TSUKAIMA_CODE_RUN_ALLOW_HOST=1).
	 * Non-admin / IM chat surfaces NEVER fall back to DirectExecutor.
	 */
	readonly allowAdminHostFallback?: boolean | undefined;
	readonly database?: (() => TsukaimaDatabase | undefined) | undefined;
	readonly directExecutor?: ProcessExecutor | undefined;
	readonly gate: ToolPolicyGate;
	readonly isolatedExecutor: ProcessExecutor;
	readonly logger: Logger;
	readonly media?: MediaService | undefined;
	readonly resolveAuthChain: (durableConversationId: string) => Promise<AuthChain>;
	readonly resolveOriginRunId?: ((durableConversationId: string) => string | undefined) | undefined;
	readonly scratchParentDir?: string | undefined;
	readonly taskManager?: AgentTaskManager | undefined;
}

function sanitizeCodeRunArgs(args: Readonly<JsonObject>): JsonValue {
	return {
		runtime: typeof args.runtime === "string" ? args.runtime : "unknown",
		codeBytes: typeof args.code === "string" ? Buffer.byteLength(args.code, "utf8") : 0,
		network: args.network === "outbound" ? "outbound" : "none",
		inputFileCount: Array.isArray(args.inputFiles) ? args.inputFiles.length : 0,
	};
}

function runtimeCommand(
	runtime: CodeRunRuntime,
	scriptPath: string,
): { readonly command: string; readonly args: readonly string[] } {
	switch (runtime) {
		case "python":
			return { command: "python3", args: [scriptPath] };
		case "bun":
			return { command: "bun", args: ["run", scriptPath] };
		case "bash":
			return { command: "/bin/sh", args: [scriptPath] };
	}
}

function scriptExtension(runtime: CodeRunRuntime): string {
	switch (runtime) {
		case "python":
			return ".py";
		case "bun":
			return ".ts";
		case "bash":
			return ".sh";
	}
}

/**
 * Single-turn isolated script execution tool replacing heavyweight sandbox_spawn/status/send
 * sessions for quick calculations, data processing, and MediaStore file transformations.
 */
export function createCodeRunToolRegistration(
	options: CodeRunToolOptions,
): DurableToolRegistration {
	return adaptDurableToolRegistration({
		name: CODE_RUN_TOOL_NAME,
		surface: "both",
		tool: {
			name: CODE_RUN_TOOL_NAME,
			description:
				"Run a single-turn Python, Bun, or Bash script in an isolated ephemeral workspace. inputFiles takes mediaIds from this conversation and stages them under inputs/; files written to output/ come back with a mediaId that other media tools accept directly.",
			parameters: {
				type: "object",
				properties: {
					runtime: { type: "string", enum: ["python", "bun", "bash"] },
					code: { type: "string" },
					timeoutMs: { type: "number" },
					inputFiles: { type: "array", items: { type: "string" } },
					network: { type: "string", enum: ["none", "outbound"] },
					asyncMode: {
						type: "string",
						enum: ["sync", "auto_detach", "background"],
						description:
							"Defaults to 'sync'. Set 'auto_detach' to detach long scripts into a managed background task after the grace window, or 'background' to detach immediately.",
					},
				},
				required: ["runtime", "code"],
			},
			execute: async (rawArgs, ctx) => {
				const args = (rawArgs ?? {}) as JsonObject;
				const runtime = args.runtime;
				const code = typeof args.code === "string" ? args.code : "";
				const requestedNetwork = args.network === "outbound" ? "outbound" : "none";
				const chain = await options.resolveAuthChain(ctx.conversationId);

				const requiredCapabilities =
					requestedNetwork === "outbound"
						? (["code.run", "code.run.network"] as const)
						: (["code.run"] as const);

				const gateReq: ToolGateRequest = {
					chain,
					toolName: CODE_RUN_TOOL_NAME,
					canonicalToolName: CODE_RUN_TOOL_NAME,
					action: typeof runtime === "string" ? runtime : "invalid",
					args,
					requiredCapabilities,
					actorKind: "agent",
					...(chain.principal.sessionId !== undefined
						? { originSessionId: chain.principal.sessionId }
						: {}),
					sanitizeArgsForAudit: sanitizeCodeRunArgs,
				};

				const decision = await options.gate.evaluate(gateReq);
				if (!decision.allowed) {
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									ok: false,
									error: decision.code,
									reason: decision.reason ?? "denied",
								}),
							},
						],
					};
				}

				const startMs = Date.now();
				let workDir: string | undefined;
				let workDirHandedOff = false;
				const cleanupWorkDir = async (): Promise<void> => {
					const dir = workDir;
					workDir = undefined;
					if (dir !== undefined) {
						await rm(dir, { recursive: true, force: true }).catch(() => undefined);
					}
				};
				try {
					if (runtime !== "python" && runtime !== "bun" && runtime !== "bash") {
						throw new Error(`Unsupported runtime "${String(runtime)}"`);
					}
					if (code.trim().length === 0) {
						throw new Error("code must be non-empty");
					}
					if (Buffer.byteLength(code, "utf8") > MAX_CODE_BYTES) {
						throw new Error(`code exceeds max size (${MAX_CODE_BYTES} bytes)`);
					}

					// Select executor: unconditionally require isolated executor on non-admin surfaces.
					let executor: ProcessExecutor = options.isolatedExecutor;
					const isolatedProbe = await options.isolatedExecutor.probe();
					if (!isolatedProbe.available) {
						const canUseDirect =
							options.allowAdminHostFallback === true &&
							options.directExecutor !== undefined &&
							chain.principal.isAdmin &&
							!chain.tainted;
						if (!canUseDirect) {
							throw new SandboxUnavailableError(
								isolatedProbe.reason ?? "Isolated bwrap executor is unavailable for code_run",
								{ code: "bwrap_missing" },
							);
						}
						executor = options.directExecutor!;
					}

					const parentDir = options.scratchParentDir ?? tmpdir();
					await mkdir(parentDir, { recursive: true });
					workDir = await mkdtemp(join(parentDir, "tsukaima-coderun-"));
					await mkdir(join(workDir, "inputs"), { recursive: true });
					await mkdir(join(workDir, "output"), { recursive: true });

					const inputIds = Array.isArray(args.inputFiles)
						? args.inputFiles.filter((v): v is string => typeof v === "string" && v.length > 0)
						: [];
					if (
						inputIds.length > 0 &&
						options.database !== undefined &&
						options.media !== undefined
					) {
						const db = options.database();
						const sessionId = chain.principal.sessionId;
						if (db !== undefined && sessionId !== undefined) {
							await stageSandboxInputs({
								database: db,
								logger: options.logger,
								media: options.media,
								mediaIds: inputIds,
								sandboxPath: workDir,
								sourceSessionId: sessionId,
							});
						}
					}

					const scriptPath = join(workDir, `script${scriptExtension(runtime)}`);
					await writeFile(scriptPath, code, { encoding: "utf8", mode: 0o600 });

					const timeoutMs =
						typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
							? Math.max(200, Math.min(Math.trunc(args.timeoutMs), MAX_CODE_RUN_TIMEOUT_MS))
							: DEFAULT_CODE_RUN_TIMEOUT_MS;

					const { command, args: cmdArgs } = runtimeCommand(runtime, scriptPath);
					const asyncMode =
						args.asyncMode === "auto_detach" || args.asyncMode === "background"
							? args.asyncMode
							: "sync";

					if (asyncMode !== "sync" && options.taskManager !== undefined) {
						const capturedDir = workDir;
						workDirHandedOff = true;
						let outcome: Awaited<ReturnType<typeof executeManagedProcess>>;
						try {
							outcome = await executeManagedProcess(options.taskManager, {
								authChain: chain,
								blockingMode: asyncMode === "background" ? "always_async" : "auto_detach",
								canonicalName: CODE_RUN_TOOL_NAME,
								execRequest: {
									args: cmdArgs,
									command,
									confineRoot: capturedDir,
									cwd: capturedDir,
									maxOutputBytes: MAX_CODE_RUN_OUTPUT_BYTES,
									network: requestedNetwork,
									timeoutMs,
									writableCwd: true,
								},
								executor,
								maxDurationMs: Math.max(timeoutMs, 120_000),
								onAfterExec: async (execRes) => {
									let outputFiles: readonly SandboxOutputFile[] = [];
									if (options.media !== undefined && chain.principal.sessionId !== undefined) {
										outputFiles = await collectSandboxOutputs({
											logger: options.logger,
											media: options.media,
											ownerConversationId: ctx.conversationId,
											sandboxPath: capturedDir,
											sandboxSessionId: chain.principal.sessionId,
										});
									}
									const ok =
										execRes.exitCode === 0 && !execRes.timedOut && execRes.cancelled !== true;
									await options.gate.recordOutcome(decision.auditId, gateReq, {
										durationMs: Date.now() - startMs,
										ok,
										outcomeMeta: {
											backend: execRes.backend,
											exitCode: execRes.exitCode,
											outputFileCount: outputFiles.length,
											timedOut: execRes.timedOut,
										},
									});
									const payload = {
										backend: execRes.backend,
										exitCode: execRes.exitCode,
										ok,
										outputFiles,
										stderr: execRes.stderr,
										stdout: execRes.stdout,
										timedOut: execRes.timedOut,
										truncated: execRes.truncated,
									};
									return {
										outputMediaIds: outputFiles.map((file) => file.mediaId),
										summary: payload,
										text: JSON.stringify(payload),
									};
								},
								onFinally: cleanupWorkDir,
								originRunId: options.resolveOriginRunId?.(ctx.conversationId),
								originToolCallId: ctx.callId,
								ownerDurableConversationId: ctx.conversationId,
								sideEffect: "mutating",
								toolName: CODE_RUN_TOOL_NAME,
								turnSignal: ctx.signal,
							});
						} catch (err) {
							workDirHandedOff = false;
							throw err;
						}
						if (outcome.mode === "inline") {
							const textOut =
								outcome.result.output.find((p) => p.type === "text")?.text ??
								JSON.stringify({ ok: outcome.result.isError !== true });
							return { content: [{ text: textOut, type: "text" }] };
						}
						return { content: [{ text: JSON.stringify(outcome.handle), type: "text" }] };
					}

					const execRes = await executor.exec({
						command,
						args: cmdArgs,
						cwd: workDir,
						confineRoot: workDir,
						writableCwd: true,
						network: requestedNetwork,
						timeoutMs,
						maxOutputBytes: MAX_CODE_RUN_OUTPUT_BYTES,
					});

					let outputFiles: readonly SandboxOutputFile[] = [];
					if (options.media !== undefined) {
						const outputSessionId = chain.principal.sessionId;
						if (outputSessionId !== undefined) {
							outputFiles = await collectSandboxOutputs({
								logger: options.logger,
								media: options.media,
								ownerConversationId: ctx.conversationId,
								sandboxPath: workDir,
								sandboxSessionId: outputSessionId,
							});
						}
					}

					const ok = execRes.exitCode === 0 && !execRes.timedOut;
					await options.gate.recordOutcome(decision.auditId, gateReq, {
						ok,
						durationMs: Date.now() - startMs,
						outcomeMeta: {
							backend: execRes.backend,
							exitCode: execRes.exitCode,
							timedOut: execRes.timedOut,
							outputFileCount: outputFiles.length,
						},
					});

					return {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									ok,
									backend: execRes.backend,
									exitCode: execRes.exitCode,
									timedOut: execRes.timedOut,
									truncated: execRes.truncated,
									stdout: execRes.stdout,
									stderr: execRes.stderr,
									outputFiles,
								}),
							},
						],
					};
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					await options.gate.recordOutcome(decision.auditId, gateReq, {
						ok: false,
						durationMs: Date.now() - startMs,
						reason: message,
					});
					return {
						content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],
					};
				} finally {
					if (!workDirHandedOff) {
						await cleanupWorkDir();
					}
				}
			},
		},
	});
}
