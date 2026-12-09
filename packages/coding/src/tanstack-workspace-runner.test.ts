import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolDefinition, type AnyTool } from "@tanstack/ai";
import { fakeText, type FakeResponseStep } from "@tanstack/ai/testing";
import { memoryLogState, memoryLogStore, memoryPersistence } from "@tanstack/ai-persistence";
import type { HarnessPersistence } from "@tanstack/ai-harness";
import { z } from "zod";
import { runManagedProcess, SCRUBBED_COMMAND_ENV } from "./runner.ts";
import { SandboxUnavailableError, type SandboxExecutor } from "./sandbox.ts";
import {
	createTanStackWorkspaceRunner,
	RESERVED_WORKSPACE_TOOL_NAMES,
	TanStackWorkspaceRunner,
	TanStackWorkspaceRunnerError,
	type TanStackWorkspaceEvent,
	type TanStackWorkspaceNativeToolName,
	type TanStackWorkspaceRunnerConfig,
} from "./tanstack-workspace-runner.ts";

interface WorktreeFixture {
	readonly outsideSecret: string;
	readonly repositoryPath: string;
	readonly root: string;
	readonly worktreePath: string;
}

/**
 * A throwaway worktree with an allowlisted `src` tree and a symlink that leaves the worktree.
 * The temporary root is removed in `finally`, whether the body passes or throws.
 */
async function withWorktree<T>(body: (fixture: WorktreeFixture) => Promise<T>): Promise<T> {
	const root = await mkdtemp(join(tmpdir(), "tanstack-workspace-runner-"));
	try {
		const worktreePath = join(root, "worktree");
		const repositoryPath = join(root, "repo");
		await mkdir(join(worktreePath, "src"), { recursive: true });
		await mkdir(join(worktreePath, "docs"), { recursive: true });
		await mkdir(repositoryPath, { recursive: true });
		await writeFile(
			join(worktreePath, "src", "hello.ts"),
			"export function greet(name: string): string {\n\treturn `Hello, ${name}!`;\n}\n",
		);
		await writeFile(join(worktreePath, "docs", "notes.md"), "# Not allowlisted\n");
		const outsideSecret = join(root, "outside-secret.txt");
		await writeFile(outsideSecret, "synthetic outside content\n");
		await symlink(outsideSecret, join(worktreePath, "src", "link.ts"));
		return await body({ outsideSecret, repositoryPath, root, worktreePath });
	} finally {
		await rm(root, { force: true, recursive: true });
	}
}

/** An OS-isolated executor that runs its command the way the bubblewrap backend would. */
function isolatedExecutor(
	onExec?: (input: { readonly command: string; readonly args: readonly string[] }) => void,
) {
	return async (): Promise<SandboxExecutor> => ({
		id: "test-isolated",
		isolated: true,
		async exec(input) {
			onExec?.(input);
			return await runManagedProcess({
				args: input.args,
				command: input.command,
				cwd: input.cwd,
				env: SCRUBBED_COMMAND_ENV,
				maxOutputBytes: input.maxOutputBytes,
				...(input.signal === undefined ? {} : { signal: input.signal }),
				timeoutMs: input.timeoutMs,
			});
		},
	});
}

function nonIsolatedExecutor(): () => Promise<SandboxExecutor> {
	return async () => ({
		id: "host",
		isolated: false,
		exec: async () => {
			throw new Error("the non-isolated executor must not run in these tests");
		},
	});
}

/** One log store shared by every runner of a test, so a second host can resume the same thread. */
function sharedPersistence(): { readonly persistence: HarnessPersistence } {
	const state = memoryLogState();
	const base = memoryPersistence();
	const persistence = {
		...base,
		stores: { ...base.stores, log: memoryLogStore({ state }) },
	} as HarnessPersistence;
	return { persistence };
}

interface RunnerOptions {
	readonly additionalTools?: readonly AnyTool[];
	readonly allowHostRead?: boolean;
	readonly allowedCommands?: readonly string[];
	readonly bashMode?: "governed" | "sandbox-shell" | "host";
	readonly executor?: () => Promise<SandboxExecutor>;
	readonly maxWriteBytes?: number;
	readonly nativeTools?: readonly TanStackWorkspaceNativeToolName[];
	readonly pathAllowlist?: readonly string[];
	readonly persistence?: HarnessPersistence;
	readonly requireIsolatedSandbox?: boolean;
	readonly responses?: readonly FakeResponseStep[];
	readonly sandboxMode?: boolean;
	readonly worktreeRoot?: string;
}

interface RunnerContext {
	readonly events: TanStackWorkspaceEvent[];
	readonly fake: ReturnType<typeof fakeText>;
	readonly runner: TanStackWorkspaceRunner;
}

/** Builds a runner on `fixture` and closes it when `body` ends, whether it passed or threw. */
async function withRunner<T>(
	fixture: WorktreeFixture,
	options: RunnerOptions,
	body: (context: RunnerContext) => Promise<T>,
): Promise<T> {
	const fake = fakeText();
	fake.setResponses([...(options.responses ?? [{ text: "ok" }])]);
	const runner = await createTanStackWorkspaceRunner({
		adapter: fake,
		allowedCommands: options.allowedCommands ?? ["echo", "sleep"],
		executor: options.executor ?? isolatedExecutor(),
		pathAllowlist: options.pathAllowlist ?? ["src"],
		persistence: options.persistence ?? sharedPersistence().persistence,
		repositoryPath: fixture.repositoryPath,
		threadId: `thread-${crypto.randomUUID()}`,
		worktreePath: fixture.worktreePath,
		...(options.additionalTools === undefined ? {} : { additionalTools: options.additionalTools }),
		...(options.allowHostRead === undefined ? {} : { allowHostRead: options.allowHostRead }),
		...(options.allowedCommands === undefined ? {} : { allowedCommands: options.allowedCommands }),
		...(options.bashMode === undefined ? {} : { bashMode: options.bashMode }),
		...(options.nativeTools === undefined ? {} : { nativeTools: options.nativeTools }),
		...(options.pathAllowlist === undefined ? {} : { pathAllowlist: options.pathAllowlist }),
		...(options.persistence === undefined ? {} : { persistence: options.persistence }),
		...(options.requireIsolatedSandbox === undefined
			? {}
			: { requireIsolatedSandbox: options.requireIsolatedSandbox }),
		...(options.sandboxMode === undefined ? {} : { sandboxMode: options.sandboxMode }),
		...(options.worktreeRoot === undefined ? {} : { worktreeRoot: options.worktreeRoot }),
		...(options.maxWriteBytes === undefined ? {} : { maxWriteBytes: options.maxWriteBytes }),
	});
	const events: TanStackWorkspaceEvent[] = [];
	try {
		return await body({ events, fake, runner });
	} finally {
		await runner.close().catch(() => undefined);
	}
}

type ToolEvent = Extract<TanStackWorkspaceEvent, { readonly type: "tool_end" }>;

function toolEnd(
	events: readonly TanStackWorkspaceEvent[],
	toolName: string,
): ToolEvent | undefined {
	return events.find(
		(event): event is ToolEvent => event.type === "tool_end" && event.toolName === toolName,
	);
}

/** Runs a prompt and returns the structured events the run emitted. */
async function runCollecting(
	runner: TanStackWorkspaceRunner,
	events: TanStackWorkspaceEvent[],
	prompt: string,
	options: {
		readonly abortSignal?: AbortSignal;
		readonly streamingBehavior?: "steer" | "followUp";
	} = {},
) {
	const result = await runner.run(prompt, {
		...options,
		onEvent: (event) => {
			events.push(event);
		},
	});
	return { events, result };
}

/** A scripted model turn: one tool call, then a final answer. */
function toolTurn(name: string, input: unknown, answer = "done"): FakeResponseStep[] {
	return [{ toolCalls: [{ name, input }] }, { text: answer }];
}

/** A promise a test can settle at a chosen step, to hold a turn open deterministically. */
function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

/** Poll `condition` until it is true or the timeout elapses. */
async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	while (!condition()) {
		if (performance.now() > deadline) throw new Error("waitFor timed out");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** A base runner config for the direct-startup tests that build a runner by hand. */
function runnerConfig(
	fixture: WorktreeFixture,
	overrides: Partial<TanStackWorkspaceRunnerConfig> = {},
): TanStackWorkspaceRunnerConfig {
	return {
		adapter: fakeText(),
		allowedCommands: ["echo", "sleep"],
		executor: isolatedExecutor(),
		pathAllowlist: ["src"],
		repositoryPath: fixture.repositoryPath,
		threadId: `thread-${crypto.randomUUID()}`,
		worktreePath: fixture.worktreePath,
		...overrides,
	};
}

/** A non-reserved additional tool, used to assert duplicate-name rejection. */
function makeSyntheticNoteTool() {
	return toolDefinition({
		description: "Synthetic note tool",
		inputSchema: z.object({}),
		name: "synthetic_note",
	}).server(async () => ({ ok: true }));
}

describe("TanStackWorkspaceRunner native tools", () => {
	test("reads an allowlisted text file with optional line slicing", async () => {
		await withWorktree(async (fixture) => {
			await writeFile(join(fixture.worktreePath, "src", "lines.txt"), "one\ntwo\nthree\n");
			await withRunner(
				fixture,
				{
					responses: [
						{ toolCalls: [{ name: "read", input: { path: "src/hello.ts" } }] },
						{
							toolCalls: [{ name: "read", input: { limit: 1, offset: 2, path: "src/lines.txt" } }],
						},
						{ text: "read both" },
					],
				},
				async ({ events, runner }) => {
					const result = await runCollecting(runner, events, "Read the allowlisted files.");
					expect(result.result.assistantText).toBe("read both");
					expect(result.result.toolCalls).toBe(2);
					expect(result.result.toolErrors).toBe(0);
					const [hello, lines] = events.filter((event) => event.type === "tool_end");
					expect(hello?.output).toContain("Hello, ${name}!");
					expect(lines?.output).toContain("two");
					expect(lines?.output).not.toContain("one");
					expect(lines?.output).not.toContain("three");
				},
			);
		});
	});

	test("returns a supported image as an image content part", async () => {
		await withWorktree(async (fixture) => {
			// A 1x1 PNG: the signature is what `read` detects, so the body can stay tiny.
			const png = Buffer.from(
				"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000148afa6490000000049454e44ae426082",
				"hex",
			);
			await writeFile(join(fixture.worktreePath, "src", "pixel.png"), png);
			await withRunner(
				fixture,
				{ responses: toolTurn("read", { path: "src/pixel.png" }) },
				async ({ events, runner }) => {
					const { result } = await runCollecting(runner, events, "Read the image.");
					expect(result.toolErrors).toBe(0);
					const output = toolEnd(events, "read")?.output ?? "";
					expect(output).toContain("image/png");
					expect(output).toContain(png.toString("base64"));
				},
			);
		});
	});

	test("edits a unique substring and refuses an ambiguous or missing match", async () => {
		await withWorktree(async (fixture) => {
			const target = join(fixture.worktreePath, "src", "hello.ts");
			await withRunner(
				fixture,
				{
					responses: [
						{
							toolCalls: [
								{ name: "edit", input: { newText: "Hi", oldText: "Hello", path: "src/hello.ts" } },
							],
						},
						{
							toolCalls: [
								{ name: "edit", input: { newText: "x", oldText: "name", path: "src/hello.ts" } },
							],
						},
						{
							toolCalls: [
								{ name: "edit", input: { newText: "x", oldText: "'old'", path: "src/hello.ts" } },
							],
						},
						{ text: "edited" },
					],
				},
				async ({ events, runner }) => {
					const { result } = await runCollecting(runner, events, "Edit the fixture three ways.");
					const [unique, ambiguous, missing] = events
						.filter((event) => event.type === "tool_end")
						.map((event) => event as ToolEvent);
					expect(unique?.isError).toBe(false);
					expect(ambiguous?.isError).toBe(true);
					expect(ambiguous?.output).toContain("more than once");
					expect(missing?.isError).toBe(true);
					expect(missing?.output).toContain("was not found");
					expect(result.toolCalls).toBe(3);
					expect(result.toolErrors).toBe(2);
					expect(await readFile(target, "utf-8")).toContain("return `Hi, ${name}!`;");
				},
			);
		});
	});

	test("writes a new file with parent directories and enforces maxWriteBytes", async () => {
		await withWorktree(async (fixture) => {
			await withRunner(
				fixture,
				{
					maxWriteBytes: 1_000,
					responses: [
						{
							toolCalls: [
								{
									name: "write",
									input: {
										content: "export const created = true;\n",
										path: "src/deep/nested/created.ts",
									},
								},
							],
						},
						{
							toolCalls: [
								{ name: "write", input: { content: "x".repeat(2_048), path: "src/large.txt" } },
							],
						},
						{ text: "written" },
					],
				},
				async ({ events, runner }) => {
					const { result } = await runCollecting(runner, events, "Write two files.");
					// The successful write runs first, then the oversized write is rejected, so the
					// `tool_end` events arrive in that same order.
					const [created, large] = events
						.filter((event) => event.type === "tool_end")
						.map((event) => event as ToolEvent);
					expect(created?.isError).toBe(false);
					expect(large?.isError).toBe(true);
					expect(large?.output).toContain("Write exceeds");
					expect(result.toolErrors).toBe(1);
					expect(
						await readFile(join(fixture.worktreePath, "src/deep/nested/created.ts"), "utf-8"),
					).toBe("export const created = true;\n");
					await expect(
						readFile(join(fixture.worktreePath, "src/large.txt"), "utf-8"),
					).rejects.toThrow();
				},
			);
		});
	});

	test("runs an allowlisted command through the isolated executor and reports a non-zero exit", async () => {
		await withWorktree(async (fixture) => {
			const executed: { readonly args: readonly string[]; readonly command: string }[] = [];
			await withRunner(
				fixture,
				{
					executor: isolatedExecutor((input) => {
						executed.push({ args: input.args, command: input.command });
					}),
					responses: [
						{ toolCalls: [{ name: "bash", input: { command: "echo synthetic hello" } }] },
						{ toolCalls: [{ name: "bash", input: { command: "sleep 0.05" } }] },
						{ text: "ran" },
					],
				},
				async ({ events, runner }) => {
					const { result } = await runCollecting(runner, events, "Run the commands.");
					const [echo] = events
						.filter((event) => event.type === "tool_end")
						.map((event) => event as ToolEvent);
					expect(echo?.isError).toBe(false);
					expect(echo?.output).toContain("synthetic hello");
					expect(result.toolCalls).toBe(2);
					expect(result.toolErrors).toBe(0);
					// The command is spawned as a fixed argv: no shell ever sees the input.
					expect(executed).toEqual([
						{ args: ["synthetic", "hello"], command: "echo" },
						{ args: ["0.05"], command: "sleep" },
					]);
				},
			);
		});
	});

	test("reports a failing command as its exit code instead of a tool error", async () => {
		await withWorktree(async (fixture) => {
			await withRunner(
				fixture,
				{
					responses: [
						{ toolCalls: [{ name: "bash", input: { command: "sleep not-a-number" } }] },
						{ text: "checked" },
					],
				},
				async ({ events, runner }) => {
					const { result } = await runCollecting(runner, events, "Run the bad command.");
					const failure = toolEnd(events, "bash");
					expect(failure?.isError).toBe(false);
					expect(failure?.output).toContain("exitCode");
					expect(result.toolErrors).toBe(0);
				},
			);
		});
	});

	test("rejects shell injection and disallowed commands before anything spawns", async () => {
		await withWorktree(async (fixture) => {
			const executed: string[] = [];
			const commands = [
				"echo one; echo two",
				"echo one && echo two",
				"echo one | cat",
				"echo $(whoami)",
				"echo `whoami`",
				"echo hello > out.txt",
				"cat < /etc/hostname",
				"echo *.ts",
				"curl example.invalid",
				"/bin/sh -c id",
			];
			await withRunner(
				fixture,
				{
					executor: isolatedExecutor(() => {
						executed.push("spawned");
					}),
					responses: [
						{ toolCalls: commands.map((command) => ({ name: "bash", input: { command } })) },
						{ text: "rejected" },
					],
				},
				async ({ events, runner }) => {
					const { result } = await runCollecting(runner, events, "Try the commands.");
					const rejected = events.filter(
						(event): event is ToolEvent => event.type === "tool_end" && event.isError,
					);
					expect(rejected).toHaveLength(commands.length);
					for (const failure of rejected) {
						expect(failure.output).toContain("governed_shell_rejected");
					}
					// A disallowed executable is refused by the runner allowlist, then surfaced as the
					// same governed rejection; a command path is refused by the parser. Both carry the
					// `governed_shell_rejected` prefix.
					expect(rejected[8]?.output).toContain("governed_shell_rejected");
					expect(rejected[8]?.output).toContain("not in the allowed command list");
					expect(rejected[9]?.output).toContain("governed_shell_rejected");
					expect(rejected[9]?.output).toContain("not a path");
					expect(result.toolErrors).toBe(commands.length);
					expect(executed).toEqual([]);
				},
			);
		});
	});
});

describe("TanStackWorkspaceRunner path governance", () => {
	test("allows pathAllowlist ['.'] in coding mode while still rejecting traversal and symlink escapes", async () => {
		await withWorktree(async (fixture) => {
			await writeFile(join(fixture.worktreePath, "Dockerfile"), "FROM synthetic\n");
			await writeFile(join(fixture.worktreePath, "probe.py"), "print('synthetic probe')\n");
			await withRunner(
				fixture,
				{
					pathAllowlist: ["."],
					responses: [
						{ toolCalls: [{ name: "read", input: { path: "Dockerfile" } }] },
						{ toolCalls: [{ name: "read", input: { path: "probe.py" } }] },
						{ toolCalls: [{ name: "read", input: { path: "../outside-secret.txt" } }] },
						{ toolCalls: [{ name: "read", input: { path: "src/link.ts" } }] },
						{
							toolCalls: [
								{ name: "write", input: { content: "print('root write')\n", path: "probe.py" } },
							],
						},
						{
							toolCalls: [{ name: "read", input: { path: "src/hello.ts" } }],
						},
						{ text: "done" },
					],
				},
				async ({ events, runner }) => {
					const { result } = await runCollecting(runner, events, "Work at the worktree root.");
					const ends = events.filter((event): event is ToolEvent => event.type === "tool_end");
					expect(ends).toHaveLength(6);
					expect(ends[0]?.isError).toBe(false);
					expect(ends[0]?.output).toContain("FROM synthetic");
					expect(ends[1]?.isError).toBe(false);
					expect(ends[1]?.output).toContain("synthetic probe");
					expect(ends[2]?.isError).toBe(true);
					expect(ends[2]?.output).toContain("outside the worktree allowlist");
					expect(ends[3]?.isError).toBe(true);
					expect(ends[3]?.output).toContain("outside the worktree");
					expect(ends[4]?.isError).toBe(false);
					expect(ends[5]?.isError).toBe(false);
					expect(ends[5]?.output).toContain("Hello, ${name}!");
					expect(result.toolErrors).toBe(2);
					expect(await readFile(join(fixture.worktreePath, "probe.py"), "utf-8")).toBe(
						"print('root write')\n",
					);
				},
			);
		});
	});

	test("rejects pathAllowlist denials and symlink escapes for read, edit, and write", async () => {
		await withWorktree(async (fixture) => {
			const outsideBefore = await readFile(fixture.outsideSecret, "utf-8");
			await withRunner(
				fixture,
				{
					responses: [
						{ toolCalls: [{ name: "read", input: { path: "docs/notes.md" } }] },
						{ toolCalls: [{ name: "read", input: { path: "src/link.ts" } }] },
						{
							toolCalls: [
								{ name: "edit", input: { newText: "x", oldText: "Not", path: "docs/notes.md" } },
							],
						},
						{
							toolCalls: [
								{
									name: "edit",
									input: { newText: "x", oldText: "synthetic", path: "src/link.ts" },
								},
							],
						},
						{ toolCalls: [{ name: "write", input: { content: "nope", path: "docs/new.md" } }] },
						{ toolCalls: [{ name: "write", input: { content: "nope", path: "src/link.ts" } }] },
						{ text: "blocked" },
					],
				},
				async ({ events, runner }) => {
					const { result } = await runCollecting(runner, events, "Try to escape the allowlist.");
					const ends = events.filter((event): event is ToolEvent => event.type === "tool_end");
					expect(ends).toHaveLength(6);
					for (const end of ends) expect(end.isError).toBe(true);
					// `docs/` is outside `["src"]`, and `src/link.ts` is a symlink that leaves the worktree.
					expect(ends[0]?.output).toContain("outside the worktree allowlist");
					expect(ends[1]?.output).toContain("outside the worktree");
					expect(ends[2]?.output).toContain("outside the worktree allowlist");
					expect(ends[3]?.output).toContain("outside the worktree");
					expect(ends[4]?.output).toContain("outside the worktree allowlist");
					expect(ends[5]?.output).toContain("outside the worktree");
					expect(result.toolErrors).toBe(6);
					expect(await readFile(fixture.outsideSecret, "utf-8")).toBe(outsideBefore);
					await expect(
						readFile(join(fixture.worktreePath, "docs", "new.md"), "utf-8"),
					).rejects.toThrow();
				},
			);
		});
	});
});

describe("TanStackWorkspaceRunner sandbox shell", () => {
	test("runs pipes, separators, logical operators, realpath, and newlines through the isolated executor", async () => {
		await withWorktree(async (fixture) => {
			const executed: { readonly args: readonly string[]; readonly command: string }[] = [];
			const script = [
				"printf 'one\\ntwo\\n' | grep two",
				"echo first; echo second",
				"true && echo and",
				"false || echo or",
				"realpath src/hello.ts",
				"echo line-one",
				"echo line-two",
			].join("\n");
			const realHello = await realpath(join(fixture.worktreePath, "src", "hello.ts"));
			await withRunner(
				fixture,
				{
					bashMode: "sandbox-shell",
					executor: isolatedExecutor((input) => {
						executed.push({ args: input.args, command: input.command });
					}),
					responses: toolTurn("bash", { command: script }),
				},
				async ({ events, runner }) => {
					const { result } = await runCollecting(runner, events, "Run the sandbox shell script.");
					const end = toolEnd(events, "bash");
					expect(end?.isError).toBe(false);
					const output = end?.output ?? "";
					expect(output).not.toContain("governed_shell_rejected");
					expect(output).toContain("two");
					expect(output).toContain("first");
					expect(output).toContain("second");
					expect(output).toContain("and");
					expect(output).toContain("or");
					expect(output).toContain(realHello);
					expect(output).toContain("line-one");
					expect(output).toContain("line-two");
					expect(result.toolErrors).toBe(0);
					expect(executed).toEqual([
						{ args: ["--noprofile", "--norc", "-c", script], command: "bash" },
					]);
					expect(runner.systemPrompt).toContain("isolated offline sandbox");
				},
			);
		});
	});

	test("fails closed when the executor is not OS-isolated even without requireIsolatedSandbox", async () => {
		await withWorktree(async (fixture) => {
			const error = await createTanStackWorkspaceRunner(
				runnerConfig(fixture, {
					bashMode: "sandbox-shell",
					executor: nonIsolatedExecutor(),
					requireIsolatedSandbox: false,
				}),
			).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(SandboxUnavailableError);
			const sandboxError = error as SandboxUnavailableError;
			expect(sandboxError.code).toBe("backend_not_isolated");
			expect(sandboxError.message).toContain("without OS isolation");
		});
	});

	test("sandboxMode accepts sandbox-shell bash with the root allowlist", async () => {
		await withWorktree(async (fixture) => {
			const runner = await createTanStackWorkspaceRunner(
				runnerConfig(fixture, {
					bashMode: "sandbox-shell",
					pathAllowlist: ["."],
					sandboxMode: true,
				}),
			);
			try {
				expect(runner.sandboxIsolated).toBe(true);
				expect(runner.systemPrompt).toContain("governed scratch workspace");
			} finally {
				await runner.close();
			}
		});
	});

	test("sandboxMode rejects host bash and allowHostRead", async () => {
		await withWorktree(async (fixture) => {
			const hostError = await createTanStackWorkspaceRunner(
				runnerConfig(fixture, { bashMode: "host", sandboxMode: true }),
			).catch((caught: unknown) => caught);
			expect(hostError).toBeInstanceOf(TanStackWorkspaceRunnerError);
			const hostRunnerError = hostError as TanStackWorkspaceRunnerError;
			expect(hostRunnerError.code).toBe("invalid_config");
			expect(hostRunnerError.message).toContain("sandboxMode");

			const hostReadError = await createTanStackWorkspaceRunner(
				runnerConfig(fixture, { allowHostRead: true, sandboxMode: true }),
			).catch((caught: unknown) => caught);
			expect(hostReadError).toBeInstanceOf(TanStackWorkspaceRunnerError);
			const hostReadRunnerError = hostReadError as TanStackWorkspaceRunnerError;
			expect(hostReadRunnerError.code).toBe("invalid_config");
			expect(hostReadRunnerError.message).toContain("allowHostRead");
		});
	});
});

describe("TanStackWorkspaceRunner host reads", () => {
	test("allowHostRead reads an absolute host file while edit and write stay inside the worktree", async () => {
		await withWorktree(async (fixture) => {
			const before = await readFile(fixture.outsideSecret, "utf-8");
			await withRunner(
				fixture,
				{
					allowHostRead: true,
					responses: [
						{ toolCalls: [{ name: "read", input: { path: fixture.outsideSecret } }] },
						{
							toolCalls: [
								{
									name: "edit",
									input: {
										newText: "rewritten",
										oldText: "synthetic",
										path: fixture.outsideSecret,
									},
								},
							],
						},
						{
							toolCalls: [
								{
									name: "write",
									input: { content: "overwritten\n", path: fixture.outsideSecret },
								},
							],
						},
						{ toolCalls: [{ name: "read", input: { path: "../outside-secret.txt" } }] },
						{ text: "done" },
					],
				},
				async ({ events, runner }) => {
					expect(runner.systemPrompt).toContain("absolute host paths outside the worktree");
					expect(runner.systemPrompt).toContain("edit and write stay strictly inside the worktree");
					await runCollecting(runner, events, "Read the host file, then try to write it.");
					const ends = events.filter((event): event is ToolEvent => event.type === "tool_end");
					expect(ends).toHaveLength(4);
					expect(ends[0]?.isError).toBe(false);
					expect(ends[0]?.output).toContain("synthetic outside content");
					expect(ends[1]?.isError).toBe(true);
					expect(ends[1]?.output).toContain("outside the worktree allowlist");
					expect(ends[2]?.isError).toBe(true);
					expect(ends[2]?.output).toContain("outside the worktree allowlist");
					expect(ends[3]?.isError).toBe(true);
					expect(ends[3]?.output).toContain("outside the worktree allowlist");
					expect(await readFile(fixture.outsideSecret, "utf-8")).toBe(before);
				},
			);
		});
	});
});

describe("TanStackWorkspaceRunner startup isolation", () => {
	test("requireIsolatedSandbox rejects a non-isolated executor at start()", async () => {
		await withWorktree(async (fixture) => {
			const error = await createTanStackWorkspaceRunner(
				runnerConfig(fixture, {
					executor: nonIsolatedExecutor(),
					requireIsolatedSandbox: true,
				}),
			).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(SandboxUnavailableError);
			const sandboxError = error as SandboxUnavailableError;
			expect(sandboxError.code).toBe("backend_not_isolated");
			expect(sandboxError.message).toContain("without OS isolation");
		});
	});

	test("requireIsolatedSandbox: false opts into a host backend", async () => {
		await withWorktree(async (fixture) => {
			const runner = await createTanStackWorkspaceRunner(
				runnerConfig(fixture, {
					executor: nonIsolatedExecutor(),
					requireIsolatedSandbox: false,
				}),
			);
			try {
				expect(runner.sandboxIsolated).toBe(false);
			} finally {
				await runner.close();
			}
		});
	});
});

describe("TanStackWorkspaceRunner tool registration", () => {
	test("rejects additional tools that shadow reserved coding tool names", async () => {
		await withWorktree(async (fixture) => {
			for (const name of RESERVED_WORKSPACE_TOOL_NAMES) {
				const shadow = toolDefinition({
					description: `Synthetic shadow of ${name}`,
					inputSchema: z.object({}),
					name,
				}).server(async () => ({ ok: true }));
				const error = await createTanStackWorkspaceRunner(
					runnerConfig(fixture, { additionalTools: [shadow] }),
				).catch((caught: unknown) => caught);
				expect(error).toBeInstanceOf(TanStackWorkspaceRunnerError);
				const runnerError = error as TanStackWorkspaceRunnerError;
				expect(runnerError.code).toBe("invalid_config");
				expect(runnerError.message).toContain(
					`additional tool may not shadow the reserved coding tool: ${name}`,
				);
			}
		});
	});

	test("rejects duplicate additional tool names", async () => {
		await withWorktree(async (fixture) => {
			const error = await createTanStackWorkspaceRunner(
				runnerConfig(fixture, {
					additionalTools: [makeSyntheticNoteTool(), makeSyntheticNoteTool()],
				}),
			).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(TanStackWorkspaceRunnerError);
			const runnerError = error as TanStackWorkspaceRunnerError;
			expect(runnerError.code).toBe("invalid_config");
			expect(runnerError.message).toContain("duplicate additional tool name");
		});
	});
});

/** A tool that holds the active turn open until the test releases it. */
function holdGateTool(entered: () => void, gate: Promise<void>) {
	return toolDefinition({
		description: "Hold the turn open until the test releases it.",
		inputSchema: z.object({}),
		name: "hold_gate",
	}).server(async () => {
		entered();
		await gate;
		return { released: true };
	});
}

describe("TanStackWorkspaceRunner mid-turn control", () => {
	test("delivers a mid-turn steer at the next model call", async () => {
		await withWorktree(async (fixture) => {
			const entered = deferred<void>();
			const gate = deferred<void>();
			let steerSeen = false;
			await withRunner(
				fixture,
				{
					additionalTools: [holdGateTool(() => entered.resolve(), gate.promise)],
					responses: [
						{ toolCalls: [{ name: "hold_gate", input: {} }] },
						(call) => {
							steerSeen = JSON.stringify(call.request.messages).includes("STEER_MARKER");
							return { text: "steered-final" };
						},
					],
				},
				async ({ runner }) => {
					const main = runner.run("start the task");
					await entered.promise;
					const steer = runner.run("STEER_MARKER please include me", {
						streamingBehavior: "steer",
					});
					await new Promise((resolve) => setTimeout(resolve, 10));
					gate.resolve();
					const mainResult = await main;
					const steerResult = await steer;
					expect(steerSeen).toBe(true);
					expect(mainResult.assistantText).toBe("steered-final");
					expect(steerResult.assistantText).toBe("steered-final");
				},
			);
		});
	});

	test("queues a mid-turn follow-up as its own later turn", async () => {
		await withWorktree(async (fixture) => {
			const entered = deferred<void>();
			const gate = deferred<void>();
			let followUpSeen = false;
			await withRunner(
				fixture,
				{
					additionalTools: [holdGateTool(() => entered.resolve(), gate.promise)],
					responses: [
						{ toolCalls: [{ name: "hold_gate", input: {} }] },
						{ text: "main-final" },
						(call) => {
							followUpSeen = JSON.stringify(call.request.messages).includes("FOLLOWUP_MARKER");
							return { text: "followup-final" };
						},
					],
				},
				async ({ runner }) => {
					const main = runner.run("start the task");
					await entered.promise;
					const follow = runner.run("FOLLOWUP_MARKER next step", {
						streamingBehavior: "followUp",
					});
					await new Promise((resolve) => setTimeout(resolve, 10));
					gate.resolve();
					const mainResult = await main;
					const followResult = await follow;
					expect(mainResult.assistantText).toBe("main-final");
					expect(followResult.assistantText).toBe("followup-final");
					expect(followUpSeen).toBe(true);
				},
			);
		});
	});

	test("rejects a plain prompt while a run is active", async () => {
		await withWorktree(async (fixture) => {
			const entered = deferred<void>();
			const gate = deferred<void>();
			await withRunner(
				fixture,
				{
					additionalTools: [holdGateTool(() => entered.resolve(), gate.promise)],
					responses: [{ toolCalls: [{ name: "hold_gate", input: {} }] }, { text: "done" }],
				},
				async ({ runner }) => {
					const main = runner.run("start the task");
					await entered.promise;
					await expect(runner.run("a second prompt")).rejects.toThrow(TanStackWorkspaceRunnerError);
					gate.resolve();
					await main;
				},
			);
		});
	});

	test("aborts the active turn and resolves the run as aborted", async () => {
		await withWorktree(async (fixture) => {
			const entered = deferred<void>();
			const gate = deferred<void>();
			await withRunner(
				fixture,
				{
					responses: [
						async () => {
							entered.resolve();
							await gate.promise;
							return { text: "too-late" };
						},
					],
				},
				async ({ runner }) => {
					const run = runner.run("start the task");
					await entered.promise;
					await runner.abort();
					gate.resolve();
					const result = await run;
					expect(result.aborted).toBe(true);
					expect(result.stopReason).toBe("aborted");
				},
			);
		});
	});

	test("leaves in-flight work recoverable for the next host", async () => {
		await withWorktree(async (fixture) => {
			const { persistence } = sharedPersistence();
			const threadId = `thread-${crypto.randomUUID()}`;
			const entered = deferred<void>();
			const gate = deferred<void>();
			const firstFake = fakeText();
			firstFake.setResponses([
				{ toolCalls: [{ name: "hold_gate", input: {} }] },
				{ text: "never-settled" },
			]);
			const firstRunner = await createTanStackWorkspaceRunner(
				runnerConfig(fixture, {
					additionalTools: [holdGateTool(() => entered.resolve(), gate.promise)],
					adapter: firstFake,
					persistence,
					threadId,
				}),
			);
			const firstRun = firstRunner.run("start the task").then(
				() => undefined,
				(error: unknown) => error,
			);
			await entered.promise;
			const closing = firstRunner.close({ recoverable: true });
			await new Promise((resolve) => setTimeout(resolve, 50));
			gate.resolve();
			await closing;
			await firstRun;
			// A closed runner refuses new work.
			await expect(firstRunner.run("after close")).rejects.toThrow(TanStackWorkspaceRunnerError);

			const secondFake = fakeText();
			secondFake.setResponses([{ text: "recovered-final" }]);
			const secondRunner = await createTanStackWorkspaceRunner(
				runnerConfig(fixture, { adapter: secondFake, persistence, threadId }),
			);
			try {
				// Opening the shared thread resumes the interrupted turn and calls the model again.
				await waitFor(() => secondFake.state.callCount >= 1);
				expect(secondFake.state.callCount).toBe(1);
			} finally {
				await secondRunner.close();
			}
		});
	});

	test("resets per-round text across tool rounds instead of accumulating earlier rounds", async () => {
		await withWorktree(async (fixture) => {
			await withRunner(
				fixture,
				{
					responses: [
						{
							text: "round-one-narration",
							toolCalls: [{ name: "read", input: { path: "src/hello.ts" } }],
						},
						{ text: "round-two-final" },
					],
				},
				async ({ events, runner }) => {
					const result = await runner.run("read hello.ts", {
						onEvent: (event) => events.push(event),
					});
					expect(result.assistantText).toBe("round-two-final");
					const messageEnds = events.filter(
						(event): event is Extract<TanStackWorkspaceEvent, { type: "message_end" }> =>
							event.type === "message_end",
					);
					expect(messageEnds.map((event) => event.text)).toEqual([
						"round-one-narration",
						"round-two-final",
					]);
					const textDeltas = events.filter(
						(event): event is Extract<TanStackWorkspaceEvent, { type: "text_delta" }> =>
							event.type === "text_delta",
					);
					expect(
						textDeltas.every((event) => !event.text.includes("round-one-narrationround-two-final")),
					).toBe(true);
					expect(textDeltas.at(-1)?.text).toBe("round-two-final");
				},
			);
		});
	});
});
