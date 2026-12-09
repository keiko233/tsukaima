import { spawn } from "node:child_process";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
	toolDefinition,
	type AnyTextAdapter,
	type AnyTool,
	type ContentPart,
	type StreamChunk,
} from "@tanstack/ai";
import {
	createHarnessHost,
	defineHarness,
	type AnyHarness,
	type HarnessPersistence,
} from "@tanstack/ai-harness";
import { memoryPersistence } from "@tanstack/ai-persistence";
import { z } from "zod";
import { CodingRunner, CommandRejectedError, SCRUBBED_COMMAND_ENV } from "./runner.ts";
import { SandboxUnavailableError, type SandboxExecutor } from "./sandbox.ts";
import { assertSafeWorktreePath } from "./worktree.ts";
import {
	GOVERNED_SHELL_MAX_COMMAND_LENGTH,
	GovernedShellError,
	parseGovernedShellCommand,
	WORKSPACE_DEFAULT_MAX_FILE_BYTES,
	WORKSPACE_DEFAULT_MAX_OUTPUT_BYTES,
	WORKSPACE_DEFAULT_MAX_WRITE_BYTES,
	WORKSPACE_DEFAULT_TIMEOUT_MS,
} from "./governed-shell.ts";

/**
 * A governed TanStack AI workspace runner.
 *
 * `@tanstack/ai-harness` owns the agent loop, the transcript, steer and follow-up delivery, and
 * the session log. This module supplies the four native coding tools behind that loop and keeps
 * every security decision in Tsukaima's own primitives:
 *
 * - `read`, `edit`, and `write` enforce the worktree path allowlist and reject symlink escapes
 *   through `assertSafeWorktreePath`.
 * - `bash` runs either one restricted simple command through the configured
 *   {@link SandboxExecutor} (`governed`), a full shell script inside the isolated offline
 *   sandbox (`sandbox-shell`), or a scrubbed host shell in the worktree (`host`).
 *
 * The agent loop and the model request run in the server process; the side effects are governed by
 * the sandbox and the allowlists. A deployment that needs OS isolation for the loop itself must run
 * the runner inside its own sandbox.
 */

/** Harness name of the governed workspace surface (see `packages/contracts` `HARNESS_NAMES`). */
export const TANSTACK_WORKSPACE_HARNESS_NAME = "tsukaima/workspace";

/** Native tools the runner implements itself. */
export type TanStackWorkspaceNativeToolName = "bash" | "edit" | "read" | "write";

const NATIVE_TOOL_NAMES: readonly TanStackWorkspaceNativeToolName[] = Object.freeze([
	"read",
	"bash",
	"edit",
	"write",
]);

/** Built-in names a caller may not shadow with an added tool. */
export const RESERVED_WORKSPACE_TOOL_NAMES: ReadonlySet<string> = new Set([
	"bash",
	"edit",
	"find",
	"grep",
	"ls",
	"powershell",
	"read",
	"write",
]);

export { GOVERNED_SHELL_MAX_COMMAND_LENGTH, GovernedShellError, parseGovernedShellCommand };

export const TANSTACK_WORKSPACE_DEFAULT_MAX_OUTPUT_BYTES = WORKSPACE_DEFAULT_MAX_OUTPUT_BYTES;
export const TANSTACK_WORKSPACE_DEFAULT_TIMEOUT_MS = WORKSPACE_DEFAULT_TIMEOUT_MS;
export const TANSTACK_WORKSPACE_DEFAULT_MAX_FILE_BYTES = WORKSPACE_DEFAULT_MAX_FILE_BYTES;
export const TANSTACK_WORKSPACE_DEFAULT_MAX_WRITE_BYTES = WORKSPACE_DEFAULT_MAX_WRITE_BYTES;

/** Image types `read` returns as base64 data URLs, detected from magic bytes. */
const SUPPORTED_IMAGES: readonly {
	readonly magic: readonly number[];
	readonly mimeType: string;
}[] = Object.freeze([
	{ magic: [0x89, 0x50, 0x4e, 0x47], mimeType: "image/png" },
	{ magic: [0xff, 0xd8, 0xff], mimeType: "image/jpeg" },
	{ magic: [0x47, 0x49, 0x46, 0x38], mimeType: "image/gif" },
	{ magic: [0x52, 0x49, 0x46, 0x46, 0x46, 0x49, 0x4c], mimeType: "image/webp" },
]);

/** Bytes inspected to tell a text file from a binary one. */
const BINARY_SNIFF_BYTES = 8192;

export type TanStackWorkspaceRunnerErrorCode = "already_running" | "invalid_config" | "not_started";

export class TanStackWorkspaceRunnerError extends Error {
	readonly code: TanStackWorkspaceRunnerErrorCode;

	constructor(code: TanStackWorkspaceRunnerErrorCode, message: string) {
		super(message);
		this.name = "TanStackWorkspaceRunnerError";
		this.code = code;
	}
}

function invalidConfig(message: string): TanStackWorkspaceRunnerError {
	return new TanStackWorkspaceRunnerError("invalid_config", message);
}

/** One structured event of a workspace run, projected from the harness AG-UI stream. */
export type TanStackWorkspaceEvent =
	| {
			readonly type: "turn_start";
			/** Model call index within the run, starting at 1. */
			readonly turn: number;
	  }
	| {
			readonly type: "text_delta";
			readonly delta: string;
			/** Text streamed so far in the current model call. */
			readonly text: string;
	  }
	| {
			readonly type: "thinking_delta";
			readonly delta: string;
			/** Reasoning streamed so far in the current model call. */
			readonly text: string;
	  }
	| {
			readonly type: "tool_start";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly args: unknown;
	  }
	| {
			readonly type: "tool_end";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly output: string;
			readonly isError: boolean;
	  }
	| {
			readonly type: "message_end";
			/** Assistant text of the model call that just ended. */
			readonly text: string;
			readonly thinking: string;
	  }
	| { readonly type: "turn_end"; readonly turn: number }
	| {
			readonly type: "run_finished";
			readonly aborted: boolean;
			readonly stopReason: string | undefined;
	  };

export interface TanStackWorkspaceRunOptions {
	/** Stop the active turn; the in-flight `run()` still resolves with its summary. */
	readonly abortSignal?: AbortSignal;
	/** How the prompt joins a running turn: `steer` joins the next model call, `followUp` queues. */
	readonly streamingBehavior?: "followUp" | "steer";
	/** Structured events of this run, in stream order. */
	readonly onEvent?: (event: TanStackWorkspaceEvent) => void;
}

export interface TanStackWorkspaceRunResult {
	/** True when the run stopped because the caller aborted it. */
	readonly aborted: boolean;
	/** Last assistant text produced in the run, after any tool turns. */
	readonly assistantText: string;
	readonly durationMs: number;
	readonly sessionId: string;
	readonly stopReason: string | undefined;
	readonly toolCalls: number;
	readonly toolErrors: number;
}

export interface TanStackWorkspaceRunnerConfig {
	/** Absolute worktree the agent works in. It must exist and be a directory. */
	readonly worktreePath: string;
	/** Worktree-relative path prefixes the native file tools may read or modify. */
	readonly pathAllowlist: readonly string[];
	/** Commands the native `bash` tool may run in governed mode. */
	readonly allowedCommands: readonly string[];
	/**
	 * Scratch workspace mode. Requires the executor to be OS-isolated with governed or
	 * sandbox-shell bash. Traversal, absolute escapes, and symlinks are still rejected by the
	 * same allowlist check as coding worktrees.
	 */
	readonly sandboxMode?: boolean;
	/**
	 * How `bash` executes commands: `"governed"` (default, one allowlisted simple command),
	 * `"sandbox-shell"` (full shell inside the isolated offline sandbox), or `"host"` (direct
	 * shell in the worktree).
	 */
	readonly bashMode?: "governed" | "sandbox-shell" | "host";
	/**
	 * Allow `read` to inspect absolute host paths outside the worktree. `edit` and `write` never
	 * leave the worktree, and relative traversal is still rejected. Defaults to `false`.
	 */
	readonly allowHostRead?: boolean;
	/**
	 * Isolation provider for model-influenced command execution. The provider is resolved during
	 * `start()`; a provider that cannot isolate fails startup instead of falling back to the host.
	 */
	readonly executor: () => Promise<SandboxExecutor>;
	/**
	 * Require the executor to be OS-isolated. Defaults to true: a host-only backend may read files
	 * outside the worktree and must be opted into explicitly with `false`.
	 */
	readonly requireIsolatedSandbox?: boolean;
	/** The model that answers workspace turns. */
	readonly adapter: AnyTextAdapter;
	/** Text appended after the built-in workspace system prompt. */
	readonly appendPrompt?: readonly string[];
	/** Extra tools. A name that shadows a reserved native coding tool is rejected. */
	readonly additionalTools?: readonly AnyTool[];
	/** Native tools to expose. Defaults to read, bash, edit, and write. */
	readonly nativeTools?: readonly TanStackWorkspaceNativeToolName[];
	/** Optional shared HarnessHost. When omitted, the runner creates and owns its own host. */
	readonly host?: WorkspaceHost | undefined;
	/** Where session logs live. Defaults to `memoryPersistence()`, which is lost on restart. */
	readonly persistence?: HarnessPersistence;
	/** Stable identity of the workspace conversation inside the log store. */
	readonly threadId: string;
	/** Repository root. When set, the worktree may not be inside it. */
	readonly repositoryPath?: string;
	/** Worktree root. When set, the worktree must be inside it. */
	readonly worktreeRoot?: string;
	/** Requested reasoning effort, when the adapter supports reasoning. */
	readonly reasoning?: "high" | "low" | "max" | "medium" | "minimal" | "off" | "xhigh";
	readonly maxOutputBytes?: number;
	readonly timeoutMs?: number;
	readonly maxFileBytes?: number;
	readonly maxWriteBytes?: number;
}

interface ResolvedRunnerConfig {
	readonly additionalTools: readonly AnyTool[];
	readonly allowHostRead: boolean;
	readonly allowedCommands: readonly string[];
	readonly appendPrompt: readonly string[];
	readonly bashMode: "governed" | "sandbox-shell" | "host";
	readonly maxFileBytes: number;
	readonly maxOutputBytes: number;
	readonly maxWriteBytes: number;
	readonly nativeTools: readonly TanStackWorkspaceNativeToolName[];
	readonly pathAllowlist: readonly string[];
	readonly sandboxMode: boolean;
	readonly timeoutMs: number;
	readonly worktreePath: string;
}

/** Build the workspace system prompt from the resolved execution policy. */
function buildSystemPrompt(options: {
	readonly allowHostRead: boolean;
	readonly bashMode: "governed" | "sandbox-shell" | "host";
	readonly sandboxMode: boolean;
}): string {
	const role = options.sandboxMode
		? "You are a coding assistant working inside one governed scratch workspace."
		: "You are a coding assistant working inside one governed task worktree.";
	const fileBoundary = options.allowHostRead
		? "Use the read, edit, write, and bash tools inside this worktree; read may also inspect absolute host paths outside the worktree, while edit and write stay strictly inside the worktree."
		: "Use the read, edit, write, and bash tools only on files inside this worktree.";
	const bash =
		options.bashMode === "sandbox-shell"
			? "Run bash commands inside this isolated offline sandbox (standard shell features like pipes, redirection, globs, and installed utilities are supported)."
			: options.bashMode === "host"
				? "Run bash commands in the worktree (standard shell features are supported in a scrubbed environment)."
				: "Run one simple command per bash call: shell operators, pipes, globs, and redirection are rejected.";
	return [
		role,
		fileBoundary,
		bash,
		"Finish by stating what you changed and what still needs the user's attention.",
	].join("\n");
}

type WorkspaceHost = ReturnType<typeof createHarnessHost>;
type WorkspaceHarness = AnyHarness;
type WorkspaceSession = Awaited<ReturnType<WorkspaceHost["open"]>>;

/**
 * One long-lived workspace session.
 *
 * The class is a single-run surface: call `run()` for a prompt and `abort()` to stop the active
 * turn. A prompt that arrives while a turn runs is delivered the way `streamingBehavior` asks
 * (`steer` joins the running turn, `followUp` queues behind it), the same as the harness does.
 */
export class TanStackWorkspaceRunner {
	readonly #config: TanStackWorkspaceRunnerConfig;
	#host: WorkspaceHost | undefined;
	#harness: WorkspaceHarness | undefined;
	#ownsHost = false;
	#session: WorkspaceSession | undefined;
	#executor: SandboxExecutor | undefined;
	#activeRun: Promise<TanStackWorkspaceRunResult> | undefined;
	#abortActiveRun: (() => Promise<void>) | undefined;
	#closed = false;
	#tools: readonly AnyTool[] = [];

	constructor(config: TanStackWorkspaceRunnerConfig) {
		this.#config = config;
	}

	/** Build the harness host and open the session. Resolves the sandbox provider first. */
	async start(): Promise<void> {
		if (this.#session !== undefined) return;
		if (this.#closed) {
			throw new TanStackWorkspaceRunnerError("not_started", "runner is closed");
		}
		const resolved = await resolveConfig(this.#config);
		const executor =
			resolved.nativeTools.includes("bash") && resolved.bashMode !== "host"
				? await this.#config.executor()
				: undefined;
		if (
			resolved.bashMode === "sandbox-shell" &&
			resolved.nativeTools.includes("bash") &&
			(executor === undefined || !executor.isolated)
		) {
			throw new SandboxUnavailableError(
				`the configured coding sandbox backend "${executor?.id ?? "none"}" runs commands without OS isolation`,
				{ code: "backend_not_isolated" },
			);
		}
		if (
			resolved.sandboxMode &&
			((resolved.bashMode !== "governed" && resolved.bashMode !== "sandbox-shell") ||
				!resolved.nativeTools.includes("bash"))
		) {
			throw new SandboxUnavailableError("scratch sandbox mode requires an isolated bash tool", {
				code: "backend_not_isolated",
			});
		}
		if (
			executor !== undefined &&
			(this.#config.requireIsolatedSandbox ?? true) &&
			!executor.isolated
		) {
			throw new SandboxUnavailableError(
				`the configured coding sandbox backend "${executor.id}" runs commands without OS isolation`,
				{ code: "backend_not_isolated" },
			);
		}
		this.#executor = executor;
		const harness = defineHarness({
			adapter: this.#config.adapter,
			name: TANSTACK_WORKSPACE_HARNESS_NAME,
			...(this.#config.reasoning === undefined
				? {}
				: { reasoning: { level: this.#config.reasoning } }),
			systemPrompts: [
				buildSystemPrompt(resolved),
				...resolved.appendPrompt,
				`Worktree path: ${resolved.worktreePath}`,
			],
			tools: [...createNativeTools(resolved, executor), ...resolved.additionalTools],
		});
		this.#harness = harness;
		this.#ownsHost = this.#config.host === undefined;
		this.#host =
			this.#config.host ??
			createHarnessHost({
				persistence: this.#config.persistence ?? memoryPersistence(),
				harnesses: [harness],
			});
		this.#tools = harness.tools ?? [];
		this.#session = await this.#host.open(harness, { threadId: this.#config.threadId });
	}

	get host(): WorkspaceHost | undefined {
		return this.#host;
	}

	get harness(): WorkspaceHarness | undefined {
		return this.#harness;
	}

	get threadId(): string {
		return this.#requireSession().threadId;
	}

	/** Tool names offered to the model, in offer order. */
	get activeToolNames(): readonly string[] {
		return this.#toolNames();
	}

	get systemPrompt(): string {
		return [
			buildSystemPrompt({
				allowHostRead: this.#config.allowHostRead === true,
				bashMode: this.#config.bashMode ?? "governed",
				sandboxMode: this.#config.sandboxMode === true,
			}),
			...(this.#config.appendPrompt ?? []),
		].join("\n");
	}

	get sandboxIsolated(): boolean {
		return this.#executor?.isolated ?? false;
	}

	/** Names and descriptions of the offered tools, for context inspectors. */
	toolDescriptions(): readonly { readonly description: string; readonly name: string }[] {
		return this.#tools.map(({ description, name }) => ({ description, name }));
	}

	async run(
		prompt: string,
		options: TanStackWorkspaceRunOptions = {},
	): Promise<TanStackWorkspaceRunResult> {
		const session = this.#requireSession();
		const mode = options.streamingBehavior ?? "prompt";
		// A plain prompt claims the runner for one turn at a time. A steer or follow-up joins the
		// work of the active prompt, so it is allowed to arrive while that prompt still runs.
		const joinsActiveRun = this.#activeRun !== undefined;
		if (joinsActiveRun && mode === "prompt") {
			throw new TanStackWorkspaceRunnerError(
				"already_running",
				"A workspace run is already active on this runner",
			);
		}
		const startedAtMs = performance.now();
		if (options.abortSignal?.aborted === true) {
			return {
				aborted: true,
				assistantText: "",
				durationMs: 0,
				sessionId: session.threadId,
				stopReason: "aborted",
				toolCalls: 0,
				toolErrors: 0,
			};
		}
		// A steer joins the running turn, so its events are published under that turn's operation
		// rather than under the handle `send` returned. `harness.input.applied` names that
		// operation for the input id, and it precedes every event of the turn, so the listener is
		// registered before the send and the input id is chosen here.
		const inputId = `workspace-${crypto.randomUUID()}`;
		const tracker = new RunTracker(inputId, options.onEvent);
		const unsubscribe = session.onEvent(({ event, operationId }) =>
			tracker.handle(operationId, event),
		);
		const operation = session.send(prompt, mode === "prompt" ? { inputId } : { inputId, mode });
		const abort = (): void => {
			void session.cancel().catch(() => undefined);
		};
		options.abortSignal?.addEventListener("abort", abort, { once: true });
		const run = (async (): Promise<TanStackWorkspaceRunResult> => {
			try {
				await Promise.resolve(operation);
				tracker.finish(false, undefined);
				return tracker.result(Math.round(performance.now() - startedAtMs), session.threadId);
			} catch (error) {
				if (tracker.aborted || options.abortSignal?.aborted === true) {
					tracker.finish(true, "aborted");
					return tracker.result(Math.round(performance.now() - startedAtMs), session.threadId);
				}
				throw error;
			} finally {
				unsubscribe();
				options.abortSignal?.removeEventListener("abort", abort);
			}
		})();
		// Only the prompt that owns the runner tracks the active run, so a follow-up that outlives
		// its prompt does not clear the state of an unrelated run.
		if (!joinsActiveRun) {
			this.#activeRun = run;
			this.#abortActiveRun = async () => {
				await session.cancel();
			};
		}
		try {
			return await run;
		} finally {
			if (!joinsActiveRun) {
				this.#activeRun = undefined;
				this.#abortActiveRun = undefined;
			}
		}
	}

	/** Abort the active turn, if any. The in-flight `run()` still resolves with its summary. */
	async abort(): Promise<void> {
		const abort = this.#abortActiveRun;
		if (this.#activeRun === undefined || abort === undefined) return;
		await abort().catch(() => undefined);
	}

	/**
	 * Release the session. With `recoverable`, in-flight work is left unsettled in the log so the
	 * next host that opens the thread runs it again; without it, the work is cancelled.
	 */
	async close(options: { readonly recoverable?: boolean } = {}): Promise<void> {
		this.#closed = true;
		const session = this.#session;
		const host = this.#host;
		const ownsHost = this.#ownsHost;
		this.#session = undefined;
		this.#host = undefined;
		this.#harness = undefined;
		this.#ownsHost = false;
		this.#executor = undefined;
		this.#activeRun = undefined;
		this.#abortActiveRun = undefined;
		// The handle's `close()` only releases it; `host.close` is what stops the work and decides
		// whether in-flight turns stay recoverable in the log.
		const closeOptions: { recoverable?: boolean } =
			options.recoverable === undefined ? {} : { recoverable: options.recoverable };
		await session?.close();
		if (ownsHost) await host?.close(closeOptions);
	}

	#requireSession(): WorkspaceSession {
		if (this.#session === undefined) {
			throw new TanStackWorkspaceRunnerError(
				"not_started",
				"workspace runner must be started before use",
			);
		}
		return this.#session;
	}

	#toolNames(): readonly string[] {
		const session = this.#session;
		if (session === undefined) {
			return [
				...(this.#config.nativeTools ?? NATIVE_TOOL_NAMES),
				...(this.#config.additionalTools ?? []).map((tool) => tool.name),
			];
		}
		return session.describe().tools.map((tool) => tool.name);
	}
}

/** Convenience constructor that validates configuration and opens the session. */
export async function createTanStackWorkspaceRunner(
	config: TanStackWorkspaceRunnerConfig,
): Promise<TanStackWorkspaceRunner> {
	const runner = new TanStackWorkspaceRunner(config);
	await runner.start();
	return runner;
}

/** Folds the AG-UI stream of one run into the summary and the structured events Tsukaima emits. */
class RunTracker {
	readonly #inputId: string;
	readonly #onEvent: ((event: TanStackWorkspaceEvent) => void) | undefined;
	/** The operation the run's input joined, once the harness applied the input. */
	#operationId: string | undefined;
	readonly #pending = new Map<string, PendingToolCall>();
	#turn = 0;
	#turnText = "";
	#turnThinking = "";
	#assistantText = "";
	aborted = false;
	#stopReason: string | undefined;
	#toolCalls = 0;
	#toolErrors = 0;

	constructor(inputId: string, onEvent: ((event: TanStackWorkspaceEvent) => void) | undefined) {
		this.#inputId = inputId;
		this.#onEvent = onEvent;
	}

	handle(operationId: string, event: StreamChunk): void {
		if (event.type === "CUSTOM" && event.name === "harness.input.applied") {
			const value = event.value as { readonly inputId?: unknown; readonly operationId?: unknown };
			if (value.inputId === this.#inputId && typeof value.operationId === "string") {
				this.#operationId = value.operationId;
			}
			return;
		}
		if (event.type === "CUSTOM" && event.name === "harness.input.settled") {
			const value = event.value as { readonly inputId?: unknown; readonly outcome?: unknown };
			if (value.inputId === this.#inputId && value.outcome === "aborted") this.aborted = true;
			return;
		}
		// Events of other turns on the thread (an earlier turn a steer joins, or a queued turn)
		// are not part of this run's summary.
		if (this.#operationId === undefined || operationId !== this.#operationId) return;
		switch (event.type) {
			case "RUN_STARTED": {
				this.#turn += 1;
				this.#turnText = "";
				this.#turnThinking = "";
				this.#emit({ type: "turn_start", turn: this.#turn });
				return;
			}
			case "TEXT_MESSAGE_CONTENT": {
				const delta = text(event.delta);
				if (delta === undefined) return;
				this.#turnText += delta;
				this.#emit({ delta, text: this.#turnText, type: "text_delta" });
				return;
			}
			case "REASONING_MESSAGE_CONTENT": {
				const delta = text(event.delta);
				if (delta === undefined) return;
				this.#turnThinking += delta;
				this.#emit({ delta, text: this.#turnThinking, type: "thinking_delta" });
				return;
			}
			case "TOOL_CALL_START": {
				const toolCallId = text(event.toolCallId);
				if (toolCallId === undefined) return;
				const existing = this.#pending.get(toolCallId);
				this.#pending.set(toolCallId, {
					args: existing?.args,
					argsText: existing?.argsText ?? "",
					toolName: text(event.toolCallName) ?? "",
				});
				return;
			}
			case "TOOL_CALL_ARGS": {
				const toolCallId = text(event.toolCallId);
				const delta = text(event.delta);
				if (toolCallId === undefined || delta === undefined) return;
				const existing = this.#pending.get(toolCallId);
				const argsText = `${existing?.argsText ?? ""}${delta}`;
				this.#pending.set(toolCallId, {
					args: parseToolArguments(argsText),
					argsText,
					toolName: existing?.toolName ?? "",
				});
				return;
			}
			case "TOOL_CALL_END": {
				const toolCallId = text(event.toolCallId);
				if (toolCallId === undefined) return;
				const call = this.#pending.get(toolCallId);
				this.#emit({
					args: call?.args,
					toolCallId,
					toolName: call?.toolName ?? "",
					type: "tool_start",
				});
				return;
			}
			case "TOOL_CALL_RESULT": {
				const toolCallId = text(event.toolCallId) ?? "";
				const call = this.#pending.get(toolCallId);
				const isError = isToolError(event.metadata);
				this.#toolCalls += 1;
				if (isError) this.#toolErrors += 1;
				this.#emit({
					isError,
					output: toolResultText(event.content),
					toolCallId,
					toolName: call?.toolName ?? "",
					type: "tool_end",
				});
				this.#pending.delete(toolCallId);
				return;
			}
			case "RUN_FINISHED": {
				// The answer after the last tool call is what the user sees as the reply.
				if (this.#turnText.length > 0) this.#assistantText = this.#turnText;
				this.#emit({
					text: this.#turnText,
					thinking: this.#turnThinking,
					type: "message_end",
				});
				this.#emit({ type: "turn_end", turn: this.#turn });
				this.#turnText = "";
				this.#turnThinking = "";
				return;
			}
			case "RUN_ERROR":
				this.#stopReason = "error";
				return;
			default:
				return;
		}
	}

	finish(aborted: boolean, stopReason: string | undefined): void {
		this.aborted = aborted;
		if (stopReason !== undefined) this.#stopReason = stopReason;
		else if (this.#stopReason === undefined) this.#stopReason = aborted ? "aborted" : "stop";
		this.#emit({
			aborted: this.aborted,
			stopReason: this.#stopReason,
			type: "run_finished",
		});
	}

	result(durationMs: number, sessionId: string): TanStackWorkspaceRunResult {
		return {
			aborted: this.aborted,
			assistantText: this.#assistantText,
			durationMs,
			sessionId,
			stopReason: this.#stopReason,
			toolCalls: this.#toolCalls,
			toolErrors: this.#toolErrors,
		};
	}

	#emit(event: TanStackWorkspaceEvent): void {
		try {
			this.#onEvent?.(event);
		} catch {
			// An observer must never break the run it observes.
		}
	}
}

/** A tool call between its `TOOL_CALL_START` and its `TOOL_CALL_RESULT`. */
interface PendingToolCall {
	args: unknown;
	readonly argsText: string;
	readonly toolName: string;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function parseToolArguments(argsText: string): unknown {
	try {
		return JSON.parse(argsText) as unknown;
	} catch {
		return undefined;
	}
}

/** A failed tool call reports `{"error": ...}` under the harness `output-error` state. */
function isToolError(metadata: unknown): boolean {
	if (typeof metadata !== "object" || metadata === null) return false;
	const tanstack = (metadata as { readonly tanstack?: unknown }).tanstack;
	if (typeof tanstack !== "object" || tanstack === null) return false;
	return (tanstack as { readonly state?: unknown }).state === "output-error";
}

function toolResultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => text((part as { readonly text?: unknown }).text) ?? "").join("");
}

async function resolveConfig(config: TanStackWorkspaceRunnerConfig): Promise<ResolvedRunnerConfig> {
	if (!isAbsolute(config.worktreePath)) {
		throw invalidConfig("worktreePath must be absolute");
	}
	const worktreePath = await realpath(config.worktreePath).catch(() => {
		throw invalidConfig(`worktreePath does not exist: ${config.worktreePath}`);
	});
	const worktreeStats = await stat(worktreePath).catch(() => undefined);
	if (worktreeStats === undefined || !worktreeStats.isDirectory()) {
		throw invalidConfig(`worktreePath is not a directory: ${config.worktreePath}`);
	}
	if (config.repositoryPath !== undefined) {
		const repositoryPath = await realpath(config.repositoryPath).catch(() => {
			throw invalidConfig(`repositoryPath does not exist: ${config.repositoryPath}`);
		});
		if (samePath(repositoryPath, worktreePath) || isInside(repositoryPath, worktreePath)) {
			throw invalidConfig("worktreePath must not be the repository root or inside it");
		}
	}
	if (config.worktreeRoot !== undefined) {
		const worktreeRoot = await realpath(config.worktreeRoot).catch(() => {
			throw invalidConfig(`worktreeRoot does not exist: ${config.worktreeRoot}`);
		});
		if (!isInside(worktreeRoot, worktreePath)) {
			throw invalidConfig("worktreePath must be inside worktreeRoot");
		}
	}
	const bashMode = config.bashMode ?? "governed";
	const sandboxMode = config.sandboxMode === true;
	const allowHostRead = config.allowHostRead === true;
	const pathAllowlist = validateAllowlist(config.pathAllowlist, sandboxMode);
	if (sandboxMode && bashMode !== "governed" && bashMode !== "sandbox-shell") {
		throw invalidConfig("sandboxMode requires governed or sandbox-shell bash");
	}
	if (sandboxMode && allowHostRead) {
		throw invalidConfig("sandboxMode cannot enable allowHostRead");
	}
	if ((config.threadId ?? "").length === 0) {
		throw invalidConfig("threadId must not be empty");
	}
	const maxOutputBytes = config.maxOutputBytes ?? TANSTACK_WORKSPACE_DEFAULT_MAX_OUTPUT_BYTES;
	const timeoutMs = config.timeoutMs ?? TANSTACK_WORKSPACE_DEFAULT_TIMEOUT_MS;
	const maxFileBytes = config.maxFileBytes ?? TANSTACK_WORKSPACE_DEFAULT_MAX_FILE_BYTES;
	const maxWriteBytes = config.maxWriteBytes ?? TANSTACK_WORKSPACE_DEFAULT_MAX_WRITE_BYTES;
	for (const [name, value] of [
		["maxOutputBytes", maxOutputBytes],
		["timeoutMs", timeoutMs],
		["maxFileBytes", maxFileBytes],
		["maxWriteBytes", maxWriteBytes],
	] as const) {
		if (!Number.isSafeInteger(value) || value <= 0) {
			throw invalidConfig(`${name} must be a positive integer`);
		}
	}
	return {
		additionalTools: validateAdditionalTools(config.additionalTools),
		allowHostRead,
		allowedCommands: validateCommands(config.allowedCommands, bashMode === "governed"),
		appendPrompt: [...(config.appendPrompt ?? [])],
		bashMode,
		maxFileBytes,
		maxOutputBytes,
		maxWriteBytes,
		nativeTools: validateNativeTools(config.nativeTools),
		pathAllowlist,
		sandboxMode,
		timeoutMs,
		worktreePath,
	};
}

function validateAllowlist(entries: readonly string[], _sandboxMode: boolean): readonly string[] {
	if (entries.length === 0) throw invalidConfig("pathAllowlist must not be empty");
	const unique = new Set<string>();
	for (const entry of entries) {
		const normalized = entry.replace(/\/+$/u, "");
		if (normalized.length === 0) {
			throw invalidConfig(`pathAllowlist entry is invalid: ${entry}`);
		}
		if (normalized === ".") {
			unique.add(".");
			continue;
		}
		if (normalized.includes("\0") || isAbsolute(normalized) || normalized.startsWith("..")) {
			throw invalidConfig(`pathAllowlist entry must be worktree-relative: ${entry}`);
		}
		if (normalized.split(/[\\/]/u).includes("..")) {
			throw invalidConfig(`pathAllowlist entry must not traverse: ${entry}`);
		}
		unique.add(normalized);
	}
	return [...unique];
}

function validateCommands(entries: readonly string[], requireNonEmpty: boolean): readonly string[] {
	if (requireNonEmpty && entries.length === 0) {
		throw invalidConfig("allowedCommands must not be empty");
	}
	const unique = new Set<string>();
	for (const entry of entries) {
		if (entry.length === 0 || entry.includes("\0") || entry.includes("/") || entry.includes("\\")) {
			throw invalidConfig(`allowedCommands entry is invalid: ${entry}`);
		}
		unique.add(entry);
	}
	return [...unique];
}

function validateNativeTools(
	entries: readonly TanStackWorkspaceNativeToolName[] | undefined,
): readonly TanStackWorkspaceNativeToolName[] {
	const names = entries ?? NATIVE_TOOL_NAMES;
	const unique = new Set<TanStackWorkspaceNativeToolName>();
	for (const name of names) {
		if (!NATIVE_TOOL_NAMES.includes(name)) {
			throw invalidConfig(`unsupported native tool: ${String(name)}`);
		}
		unique.add(name);
	}
	return [...unique];
}

function validateAdditionalTools(entries: readonly AnyTool[] | undefined): readonly AnyTool[] {
	if (entries === undefined) return [];
	const names = new Set<string>();
	for (const tool of entries) {
		if (tool.name.length === 0 || tool.name.includes("\0")) {
			throw invalidConfig("additional tool names must be non-empty");
		}
		if (RESERVED_WORKSPACE_TOOL_NAMES.has(tool.name)) {
			throw invalidConfig(`additional tool may not shadow the reserved coding tool: ${tool.name}`);
		}
		if (names.has(tool.name)) {
			throw invalidConfig(`duplicate additional tool name: ${tool.name}`);
		}
		names.add(tool.name);
	}
	return [...entries];
}

function isInside(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function samePath(left: string, right: string): boolean {
	return relative(resolve(left), resolve(right)) === "";
}

/** Security limits and paths shared by the four governed tools. */
export interface GovernedToolDependencies {
	/**
	 * Allow `read` to inspect absolute host paths outside the worktree. Edit and write never
	 * leave the worktree. Defaults to `false`.
	 */
	readonly allowHostRead?: boolean;
	/**
	 * `governed` spawns one allowlisted command through `runner`; `sandbox-shell` runs
	 * `/bin/bash -c` through `executor`; `host` runs `/bin/bash -c` inside the worktree.
	 */
	readonly bashMode: "governed" | "sandbox-shell" | "host";
	/** The isolated sandbox executor; required by `sandbox-shell` and used by `governed`. */
	readonly executor?: SandboxExecutor;
	readonly maxFileBytes: number;
	readonly maxOutputBytes: number;
	readonly maxWriteBytes: number;
	readonly pathAllowlist: readonly string[];
	/** Resolved only in governed mode; `host` mode never calls an executor. */
	readonly runner?: CodingRunner;
	readonly timeoutMs: number;
	readonly worktreePath: string;
}

const NATIVE_TOOL_BUILDERS: Record<
	TanStackWorkspaceNativeToolName,
	(deps: GovernedToolDependencies) => AnyTool
> = {
	read: (deps) => createGovernedReadTool(deps) as unknown as AnyTool,
	bash: (deps) => createGovernedBashTool(deps) as unknown as AnyTool,
	edit: (deps) => createGovernedEditTool(deps) as unknown as AnyTool,
	write: (deps) => createGovernedWriteTool(deps) as unknown as AnyTool,
};

function createNativeTools(
	resolved: ResolvedRunnerConfig,
	executor: SandboxExecutor | undefined,
): AnyTool[] {
	const deps: GovernedToolDependencies = {
		allowHostRead: resolved.allowHostRead,
		bashMode: resolved.bashMode,
		maxFileBytes: resolved.maxFileBytes,
		maxOutputBytes: resolved.maxOutputBytes,
		maxWriteBytes: resolved.maxWriteBytes,
		pathAllowlist: resolved.pathAllowlist,
		...(executor === undefined
			? {}
			: {
					executor,
					runner: new CodingRunner({
						allowedCommands: resolved.allowedCommands,
						executor: async () => executor,
						maxOutputBytes: resolved.maxOutputBytes,
						// Scratch sandboxes bind their own session directory writable and are already
						// disposable, so a per-command snapshot would only fail closed.
						snapshot: executor.isolated && !resolved.sandboxMode,
						timeoutMs: resolved.timeoutMs,
						worktreePath: resolved.worktreePath,
						writable: true,
					}),
				}),
		timeoutMs: resolved.timeoutMs,
		worktreePath: resolved.worktreePath,
	};
	return NATIVE_TOOL_NAMES.filter((name) => resolved.nativeTools.includes(name)).map((name) =>
		NATIVE_TOOL_BUILDERS[name](deps),
	);
}

/** Resolve `candidatePath` against the worktree and refuse traversal and symlink escapes. */
async function assertAllowedPath(
	deps: GovernedToolDependencies,
	candidatePath: string,
): Promise<string> {
	if (candidatePath.length === 0 || candidatePath.includes("\0")) {
		throw new Error("Workspace tool path is empty or contains a null byte");
	}
	return await assertSafeWorktreePath(deps.worktreePath, deps.pathAllowlist, candidatePath);
}

/** The path of an existing regular file inside the allowlist that is not over `maxFileBytes`. */
async function assertExistingFile(
	deps: GovernedToolDependencies,
	candidatePath: string,
	options: { readonly allowHostRead?: boolean } = {},
): Promise<string> {
	const target =
		options.allowHostRead === true && isAbsolute(candidatePath)
			? assertHostReadablePath(candidatePath)
			: await assertAllowedPath(deps, candidatePath);
	const stats = await stat(target).catch(() => undefined);
	if (stats === undefined) throw new Error(`File does not exist: ${candidatePath}`);
	if (!stats.isFile()) throw new Error(`Workspace tool path is not a file: ${candidatePath}`);
	if (stats.size > deps.maxFileBytes) {
		throw new Error(`File exceeds ${deps.maxFileBytes} bytes: ${candidatePath}`);
	}
	return target;
}

/** Resolve an absolute host path `read` may inspect; edit and write never use this. */
function assertHostReadablePath(candidatePath: string): string {
	if (candidatePath.length === 0 || candidatePath.includes("\0")) {
		throw new Error("Workspace tool path is empty or contains a null byte");
	}
	return resolve(candidatePath);
}

/** Create the parent directories of an allowlisted target, never following a symlink out. */
async function mkdirAllowedParent(deps: GovernedToolDependencies, target: string): Promise<void> {
	const realWorktree = await realpath(deps.worktreePath);
	const parent = dirname(target);
	if (samePath(parent, realWorktree)) return;
	const relativeParent = relative(realWorktree, parent);
	if (relativeParent.startsWith("..") || isAbsolute(relativeParent)) {
		throw new Error(`Parent directory escapes the worktree: ${parent}`);
	}
	await mkdir(parent, { recursive: true });
}

async function writeGovernedFile(
	deps: GovernedToolDependencies,
	candidatePath: string,
	content: string,
): Promise<void> {
	if (Buffer.byteLength(content, "utf-8") > deps.maxWriteBytes) {
		throw new Error(`Write exceeds ${deps.maxWriteBytes} bytes`);
	}
	const target = await assertAllowedPath(deps, candidatePath);
	await mkdirAllowedParent(deps, target);
	await writeFile(target, content, "utf-8");
}

function detectImage(bytes: Uint8Array): string | undefined {
	return SUPPORTED_IMAGES.find((image) => image.magic.every((byte, index) => bytes[index] === byte))
		?.mimeType;
}

/** Lines of `content` from 1-based line `offset`, at most `limit` of them. */
function sliceLines(content: string, offset: number, limit: number): string {
	const lines = content.split("\n");
	const end = limit >= lines.length - (offset - 1) ? undefined : offset - 1 + limit;
	return lines.slice(offset - 1, end).join("\n");
}

const READ_INPUT = z.object({
	limit: z.number().int().positive().max(10_000).optional().describe("Most lines to return."),
	offset: z.number().int().positive().optional().describe("First line to return, from 1."),
	path: z.string().min(1).describe("Worktree-relative or absolute path inside the allowlist."),
});

/** Result of `read` for a text file. */
export interface GovernedReadResult {
	readonly content: string;
	readonly path: string;
	/** Present when `offset` or `limit` left lines of the file unread. */
	readonly truncated: boolean;
	readonly totalLines: number;
}

/**
 * `read`: UTF-8 text with optional line slicing, or a supported image as an image content part
 * that vision models see directly. Enforces the path allowlist, rejects symlink escapes, and
 * refuses files over `maxFileBytes`.
 */
export function createGovernedReadTool(deps: GovernedToolDependencies) {
	return toolDefinition({
		name: "read",
		description:
			deps.allowHostRead === true
				? "Read a file inside the worktree allowlist, or an absolute host path outside the worktree when host reads are enabled. Text files return their content, optionally a range of lines. PNG, JPEG, GIF, and WebP images are returned as images."
				: "Read a file inside the worktree allowlist. Text files return their content, optionally a range of lines. PNG, JPEG, GIF, and WebP images are returned as images.",
		inputSchema: READ_INPUT,
	}).server(async (args): Promise<GovernedReadResult | ContentPart[]> => {
		const target = await assertExistingFile(deps, args.path, {
			allowHostRead: deps.allowHostRead === true,
		});
		const bytes = new Uint8Array(await readFile(target));
		const image = detectImage(bytes);
		if (image !== undefined) {
			return [
				{
					source: { mimeType: image, type: "data", value: Buffer.from(bytes).toString("base64") },
					type: "image",
				},
			];
		}
		if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
			throw new Error(`Cannot read a binary file as text: ${args.path}`);
		}
		const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		const offset = args.offset ?? 1;
		const limit = args.limit ?? Number.MAX_SAFE_INTEGER;
		const totalLines = content.split("\n").length;
		return {
			content: sliceLines(content, offset, limit),
			path: args.path,
			totalLines,
			truncated: offset > 1 || offset - 1 + limit < totalLines,
		};
	});
}

const EDIT_INPUT = z.object({
	newText: z.string().describe("Replacement text."),
	oldText: z.string().min(1).describe("Exact text to replace. It must match exactly once."),
	path: z.string().min(1).describe("Worktree-relative or absolute path inside the allowlist."),
});

/** Result of a successful `edit`. */
export interface GovernedEditResult {
	readonly path: string;
	readonly replacements: 1;
}

/**
 * `edit`: replace one exact, unique substring of a file. A missing or ambiguous match is an
 * error and writes nothing. The rewritten file must stay within `maxWriteBytes`.
 */
export function createGovernedEditTool(deps: GovernedToolDependencies) {
	return toolDefinition({
		name: "edit",
		description:
			"Replace one exact, unique piece of text in a file inside the worktree allowlist. The old text must match exactly once; otherwise nothing is written.",
		inputSchema: EDIT_INPUT,
	}).server(async (args): Promise<GovernedEditResult> => {
		if (args.oldText === args.newText) {
			throw new Error("oldText and newText are identical");
		}
		const target = await assertExistingFile(deps, args.path);
		const original = await readFile(target, "utf-8");
		const first = original.indexOf(args.oldText);
		if (first === -1) {
			throw new Error(`oldText was not found in ${args.path}`);
		}
		if (original.indexOf(args.oldText, first + args.oldText.length) !== -1) {
			throw new Error(
				`oldText matches more than once in ${args.path}; include more surrounding text so it is unique`,
			);
		}
		const updated =
			original.slice(0, first) + args.newText + original.slice(first + args.oldText.length);
		await writeGovernedFile(deps, args.path, updated);
		return { path: args.path, replacements: 1 };
	});
}

const WRITE_INPUT = z.object({
	content: z.string().describe("Full UTF-8 content of the file."),
	path: z.string().min(1).describe("Worktree-relative or absolute path inside the allowlist."),
});

/** Result of a successful `write`. */
export interface GovernedWriteResult {
	readonly bytes: number;
	readonly path: string;
}

/**
 * `write`: create or overwrite a UTF-8 file, creating missing parent directories inside the
 * allowlist. Enforces `maxWriteBytes` and rejects symlink escapes.
 */
export function createGovernedWriteTool(deps: GovernedToolDependencies) {
	return toolDefinition({
		name: "write",
		description:
			"Create or overwrite a UTF-8 text file inside the worktree allowlist, creating missing parent directories.",
		inputSchema: WRITE_INPUT,
	}).server(async (args): Promise<GovernedWriteResult> => {
		await writeGovernedFile(deps, args.path, args.content);
		return { bytes: Buffer.byteLength(args.content, "utf-8"), path: args.path };
	});
}

const BASH_INPUT = z.object({
	command: z.string().min(1).describe("Command to run in the worktree."),
	/** Pi exposed a per-call timeout in seconds; the unit is kept so prompts stay valid. */
	timeout: z
		.number()
		.positive()
		.optional()
		.describe("Timeout in seconds, at most the runner limit."),
});

/** Result of `bash` when the command ran, whatever its exit code. */
export interface GovernedBashResult {
	readonly command: string;
	readonly exitCode: number;
	readonly stderr: string;
	readonly stdout: string;
	readonly timedOut: boolean;
}

/** Resolve the per-call timeout, never above the runner limit. */
function resolveTimeoutMs(deps: GovernedToolDependencies, timeoutSeconds: number | undefined) {
	if (timeoutSeconds === undefined) return deps.timeoutMs;
	const requestedMs = Math.round(timeoutSeconds * 1000);
	if (!Number.isFinite(requestedMs) || requestedMs <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}
	return Math.min(requestedMs, deps.timeoutMs);
}

/**
 * `bash`: run commands in the worktree.
 *
 * In `governed` mode the command must be one allowlisted executable with literal arguments. Shell
 * operators, command substitution, globs, pipes, and redirection are rejected before anything
 * spawns, and the command runs through the sandbox executor with a scrubbed environment.
 *
 * In `sandbox-shell` mode the command runs as a full shell script through `/bin/bash -c` inside
 * the isolated, offline sandbox executor. Pipes, redirection, globs, and installed utilities are
 * supported because the OS sandbox, not the parser, is the boundary.
 *
 * In `host` mode the command runs through `/bin/bash -c` directly in the worktree with a scrubbed
 * environment, bounded output, and a timeout. This is an explicit operator opt-in.
 */
export function createGovernedBashTool(deps: GovernedToolDependencies) {
	return toolDefinition({
		name: "bash",
		description:
			deps.bashMode === "host"
				? "Run a shell command in the worktree with a scrubbed environment."
				: deps.bashMode === "sandbox-shell"
					? "Run bash commands inside this isolated offline sandbox. Standard shell features like pipes, redirection, globs, and installed utilities are supported."
					: "Run one command in the worktree. Only allowlisted executables with literal arguments are accepted; shell operators, pipes, globs, and redirection are rejected.",
		inputSchema: BASH_INPUT,
		replay: "never",
	}).server(async (args, context): Promise<GovernedBashResult> => {
		const signal = context?.abortSignal;
		const timeoutMs = resolveTimeoutMs(deps, args.timeout);
		if (deps.bashMode === "host") {
			return await runHostCommand(deps, args.command, {
				...(signal === undefined ? {} : { signal }),
				timeoutMs,
			});
		}
		if (deps.bashMode === "sandbox-shell") {
			if (args.command.trim().length === 0) {
				throw new GovernedShellError("command is empty");
			}
			if (args.command.length > GOVERNED_SHELL_MAX_COMMAND_LENGTH) {
				throw new GovernedShellError(
					`command exceeds ${GOVERNED_SHELL_MAX_COMMAND_LENGTH} characters`,
				);
			}
			if (args.command.includes("\0")) {
				throw new GovernedShellError("command contains a null byte");
			}
			const executor = deps.executor;
			if (executor === undefined) {
				throw new GovernedShellError("the sandbox executor is unavailable");
			}
			const result = await executor.exec({
				args: ["--noprofile", "--norc", "-c", args.command],
				command: "bash",
				cwd: deps.worktreePath,
				maxOutputBytes: deps.maxOutputBytes,
				...(signal === undefined ? {} : { signal }),
				timeoutMs,
				writable: true,
			});
			if (signal?.aborted === true || result.cancelled === true) {
				throw new Error("aborted");
			}
			if (result.timedOut) {
				throw new Error(`timed out after ${Math.max(1, Math.round(timeoutMs / 1000))} seconds`);
			}
			return {
				command: args.command,
				exitCode: result.exitCode ?? (result.signal === "SIGKILL" ? 137 : 1),
				stderr: result.stderr,
				stdout: result.stdout,
				timedOut: false,
			};
		}
		const runner = deps.runner;
		const parsed = parseGovernedShellCommand(args.command);
		if (runner === undefined) {
			throw new GovernedShellError("the sandbox executor is unavailable");
		}
		// The parser rejects shell syntax, but the allowlist lives in `CodingRunner`. Surface its
		// refusal as the same governed rejection so every disallowed command reads consistently.
		const result = await runner
			.exec(parsed.command, parsed.args, {
				...(signal === undefined ? {} : { signal }),
				timeoutMs,
			})
			.catch((error: unknown) => {
				if (error instanceof CommandRejectedError) {
					throw new GovernedShellError(error.message);
				}
				throw error;
			});
		if (signal?.aborted === true || result.cancelled === true) {
			throw new Error("aborted");
		}
		if (result.timedOut) {
			throw new Error(`timed out after ${Math.max(1, Math.round(timeoutMs / 1000))} seconds`);
		}
		return {
			command: args.command,
			exitCode: result.exitCode ?? (result.signal === "SIGKILL" ? 137 : 1),
			stderr: result.stderr,
			stdout: result.stdout,
			timedOut: false,
		};
	});
}

/** Run `command` through `/bin/bash -c` in the worktree; the process group dies on timeout. */
async function runHostCommand(
	deps: GovernedToolDependencies,
	command: string,
	options: { readonly signal?: AbortSignal; readonly timeoutMs: number },
): Promise<GovernedBashResult> {
	const { signal, timeoutMs } = options;
	if (signal?.aborted === true) throw new Error("aborted");
	return await new Promise<GovernedBashResult>((resolvePromise, rejectPromise) => {
		const child = spawn("/bin/bash", ["-c", command], {
			cwd: deps.worktreePath,
			detached: true,
			env: SCRUBBED_COMMAND_ENV,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let timedOut = false;
		let aborted = false;
		let settled = false;
		const stdout: Uint8Array[] = [];
		const stderr: Uint8Array[] = [];
		let stdoutBytes = 0;
		let stderrBytes = 0;
		const killGroup = (): void => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {
				try {
					child.kill("SIGKILL");
				} catch {
					// The process already exited.
				}
			}
		};
		const collect = (chunks: Uint8Array[], chunk: Uint8Array, current: number): number => {
			const remaining = deps.maxOutputBytes - current;
			if (remaining <= 0) return current;
			const kept = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
			chunks.push(kept);
			return current + kept.length;
		};
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup();
		}, timeoutMs);
		timer.unref?.();
		const onAbort = (): void => {
			aborted = true;
			killGroup();
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		const cleanup = (): void => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		};
		child.stdout?.on("data", (chunk: Uint8Array) => {
			stdoutBytes = collect(stdout, chunk, stdoutBytes);
		});
		child.stderr?.on("data", (chunk: Uint8Array) => {
			stderrBytes = collect(stderr, chunk, stderrBytes);
		});
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			cleanup();
			rejectPromise(error);
		});
		child.on("close", (code, exitSignal) => {
			if (settled) return;
			settled = true;
			cleanup();
			if (aborted) {
				rejectPromise(new Error("aborted"));
				return;
			}
			if (timedOut) {
				rejectPromise(
					new Error(`timed out after ${Math.max(1, Math.round(timeoutMs / 1000))} seconds`),
				);
				return;
			}
			resolvePromise({
				command,
				exitCode: code ?? (exitSignal === "SIGKILL" ? 137 : 1),
				stderr: Buffer.concat(stderr).toString("utf-8"),
				stdout: Buffer.concat(stdout).toString("utf-8"),
				timedOut: false,
			});
		});
	});
}
