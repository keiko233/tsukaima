import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AuthChain, ToolPolicyGate } from "@tsukaima/core";
import type { ProcessExecResult, ProcessExecutor } from "@tsukaima/coding";
import {
	assertConfinedTargetPath,
	ExecutionTargetError,
	resolveExecutionTarget,
	type ExecutionTarget,
} from "./execution-target-router.ts";

export const UNIFIED_EXEC_TOOL_NAMES = [
	"exec",
	"fs_read",
	"fs_write",
	"fs_edit",
	"fs_list",
] as const;

export interface UnifiedExecServiceDeps {
	readonly gate: ToolPolicyGate;
	readonly hostExecutor: ProcessExecutor;
	readonly bwrapExecutor: ProcessExecutor;
	readonly adminRoots: readonly string[];
	readonly adminDefaultCwd: string;
}

export interface UnifiedExecContext {
	readonly chain: AuthChain;
	readonly sandboxRoot: string;
}

/**
 * Principal-bound unified execution and filesystem service exposing `exec`, `fs_read`,
 * `fs_write`, `fs_edit`, and `fs_list` with zero `admin_*` tool naming.
 * The caller's `AuthChain` transparently selects confined host execution (admin) vs.
 * fail-closed Bubblewrap sandbox execution (regular users).
 */
export class UnifiedExecService {
	private readonly deps: UnifiedExecServiceDeps;

	constructor(deps: UnifiedExecServiceDeps) {
		this.deps = deps;
	}

	async resolveTarget(ctx: UnifiedExecContext, toolName: string): Promise<ExecutionTarget> {
		return await resolveExecutionTarget({
			chain: ctx.chain,
			gate: this.deps.gate,
			toolName,
			sandboxRoot: ctx.sandboxRoot,
			adminRoots: this.deps.adminRoots,
			adminDefaultCwd: this.deps.adminDefaultCwd,
			bwrapExecutor: this.deps.bwrapExecutor,
		});
	}

	async exec(
		ctx: UnifiedExecContext,
		input: {
			readonly command: string;
			readonly args?: readonly string[] | undefined;
			readonly cwd?: string | undefined;
			readonly timeoutMs?: number | undefined;
		},
	): Promise<ProcessExecResult & { readonly targetKind: ExecutionTarget["kind"] }> {
		const target = await this.resolveTarget(ctx, "exec");
		if (target.kind === "host_confined") {
			const cwd =
				input.cwd === undefined
					? target.defaultCwd
					: await assertConfinedTargetPath(input.cwd, target.roots, {
							baseCwd: target.defaultCwd,
						});
			const result = await this.deps.hostExecutor.exec({
				command: input.command,
				...(input.args !== undefined ? { args: input.args } : {}),
				cwd,
				network: target.network,
				...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
			});
			return { ...result, targetKind: "host_confined" };
		}

		const cwd =
			input.cwd === undefined
				? target.sandboxRoot
				: await assertConfinedTargetPath(input.cwd, [target.sandboxRoot], {
						baseCwd: target.sandboxRoot,
					});
		const readOnlyMounts: { readonly hostPath: string; readonly mountPath: string }[] = [];
		for (const subpath of target.readOnlySubpaths) {
			const full = join(target.sandboxRoot, subpath);
			const exists = await stat(full).catch(() => undefined);
			if (exists !== undefined) {
				readOnlyMounts.push({ hostPath: full, mountPath: full });
			}
		}
		const result = await this.deps.bwrapExecutor.exec({
			command: input.command,
			...(input.args !== undefined ? { args: input.args } : {}),
			cwd,
			confineRoot: target.sandboxRoot,
			network: target.network,
			readOnlyMounts,
			...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
		});
		return { ...result, targetKind: "bwrap_sandbox" };
	}

	async fsRead(
		ctx: UnifiedExecContext,
		input: { readonly path: string; readonly maxBytes?: number | undefined },
	): Promise<{ readonly path: string; readonly content: string; readonly truncated: boolean }> {
		const target = await this.resolveTarget(ctx, "fs_read");
		const roots = target.kind === "host_confined" ? target.roots : [target.sandboxRoot];
		const baseCwd = target.kind === "host_confined" ? target.defaultCwd : target.sandboxRoot;
		const resolved = await assertConfinedTargetPath(input.path, roots, { baseCwd });
		const raw = await readFile(resolved, "utf8");
		const maxBytes = input.maxBytes ?? 256 * 1024;
		if (Buffer.byteLength(raw, "utf8") <= maxBytes) {
			return { path: resolved, content: raw, truncated: false };
		}
		return {
			path: resolved,
			content: Buffer.from(raw, "utf8").subarray(0, maxBytes).toString("utf8"),
			truncated: true,
		};
	}

	async fsWrite(
		ctx: UnifiedExecContext,
		input: { readonly path: string; readonly content: string },
	): Promise<{ readonly path: string; readonly bytesWritten: number }> {
		const target = await this.resolveTarget(ctx, "fs_write");
		const roots = target.kind === "host_confined" ? target.roots : [target.sandboxRoot];
		const baseCwd = target.kind === "host_confined" ? target.defaultCwd : target.sandboxRoot;
		const resolved = await assertConfinedTargetPath(input.path, roots, {
			baseCwd,
			write: true,
			readOnlySubpaths: target.kind === "bwrap_sandbox" ? target.readOnlySubpaths : undefined,
		});
		await mkdir(dirname(resolved), { recursive: true });
		await writeFile(resolved, input.content, "utf8");
		return { path: resolved, bytesWritten: Buffer.byteLength(input.content, "utf8") };
	}

	async fsEdit(
		ctx: UnifiedExecContext,
		input: { readonly path: string; readonly oldText: string; readonly newText: string },
	): Promise<{ readonly path: string; readonly replaced: boolean }> {
		const target = await this.resolveTarget(ctx, "fs_edit");
		const roots = target.kind === "host_confined" ? target.roots : [target.sandboxRoot];
		const baseCwd = target.kind === "host_confined" ? target.defaultCwd : target.sandboxRoot;
		const resolved = await assertConfinedTargetPath(input.path, roots, {
			baseCwd,
			write: true,
			readOnlySubpaths: target.kind === "bwrap_sandbox" ? target.readOnlySubpaths : undefined,
		});
		const current = await readFile(resolved, "utf8");
		if (!current.includes(input.oldText)) {
			throw new ExecutionTargetError("edit_target_not_found", `oldText not found in ${input.path}`);
		}
		const updated = current.replace(input.oldText, input.newText);
		await writeFile(resolved, updated, "utf8");
		return { path: resolved, replaced: true };
	}

	async fsList(
		ctx: UnifiedExecContext,
		input: { readonly path?: string | undefined },
	): Promise<{ readonly path: string; readonly entries: readonly string[] }> {
		const target = await this.resolveTarget(ctx, "fs_list");
		const roots = target.kind === "host_confined" ? target.roots : [target.sandboxRoot];
		const baseCwd = target.kind === "host_confined" ? target.defaultCwd : target.sandboxRoot;
		const resolved = await assertConfinedTargetPath(input.path ?? ".", roots, { baseCwd });
		const entries = await readdir(resolved);
		return { path: resolved, entries: entries.toSorted() };
	}
}
