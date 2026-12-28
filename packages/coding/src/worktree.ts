import {
	lstat,
	mkdir,
	readFile,
	readlink,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { GitCli, type GitCommandResult } from "./git.ts";

export interface WorktreeManagerConfig {
	readonly pathAllowlist: readonly string[];
	readonly repositoryPath: string;
	readonly worktreeRoot: string;
}

export interface WorktreeInfo {
	readonly baseRef: string;
	readonly branchName: string;
	readonly path: string;
	readonly taskId: string;
}

export class WorktreeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WorktreeError";
	}
}

export class WorktreeManager {
	readonly #config: WorktreeManagerConfig;
	readonly #gitCli: GitCli;
	readonly #active = new Map<string, WorktreeInfo>();

	constructor(config: WorktreeManagerConfig) {
		this.#config = config;
		this.#gitCli = new GitCli({ repositoryPath: config.repositoryPath });
	}

	async create(taskId: string, baseRef: string): Promise<WorktreeInfo> {
		const safeRef = assertSafeBaseRef(baseRef);
		await this.validateBaseRef(safeRef);
		const branchName = `tsukaima-iteration/${taskId}`;
		const worktreePath = this.pathFor(taskId);
		await mkdir(this.#config.worktreeRoot, { recursive: true });
		const result = await this.#git([
			"worktree",
			"add",
			"-b",
			branchName,
			"--",
			worktreePath,
			safeRef,
		]);
		if (result.exitCode !== 0) {
			throw new WorktreeError(`Failed to create worktree: ${result.stderr.trim()}`);
		}
		await this.#linkNodeModules(worktreePath);
		const info: WorktreeInfo = { baseRef, branchName, path: worktreePath, taskId };
		this.#active.set(taskId, info);
		return info;
	}

	async cleanup(taskId: string): Promise<void> {
		const info = this.#active.get(taskId);
		if (!info) {
			throw new WorktreeError(`No active worktree for task "${taskId}"`);
		}
		const result = await this.#git(["worktree", "remove", "--force", info.path]);
		if (result.exitCode !== 0) {
			await rm(info.path, { force: true, recursive: true });
			await this.#git(["worktree", "prune"]);
		}
		this.#active.delete(taskId);
	}

	/** Deterministic checkout location for a task; the same path is reused on retries. */
	pathFor(taskId: string): string {
		return join(this.#config.worktreeRoot, taskId);
	}

	get(taskId: string): WorktreeInfo | undefined {
		return this.#active.get(taskId);
	}

	isPathAllowed(taskId: string, candidatePath: string): boolean {
		const info = this.#active.get(taskId);
		if (!info) {
			return false;
		}
		return isPathWithinAllowlist(info.path, this.#config.pathAllowlist, candidatePath);
	}

	/** Async variant that additionally rejects symlinks escaping the worktree. */
	async assertSafePath(taskId: string, candidatePath: string): Promise<string> {
		const info = this.#active.get(taskId);
		if (!info) {
			throw new WorktreeError(`No active worktree for task "${taskId}"`);
		}
		return assertSafeWorktreePath(info.path, this.#config.pathAllowlist, candidatePath);
	}

	async validateBaseRef(baseRef: string): Promise<void> {
		const safeRef = assertSafeBaseRef(baseRef);
		const result = await this.#git(["rev-parse", "--verify", `${safeRef}^{commit}`]);
		if (result.exitCode !== 0) {
			throw new WorktreeError(`Base ref "${baseRef}" does not resolve to a commit`);
		}
	}

	/**
	 * Worktrees live outside the repository (normally on the persistent /data volume), so the
	 * checkout has no dependencies. Reuse the image/host install through a symlink; failed links
	 * are non-fatal because the project may genuinely have no node_modules yet.
	 */
	async #linkNodeModules(worktreePath: string): Promise<void> {
		const source = join(this.#config.repositoryPath, "node_modules");
		const target = join(worktreePath, "node_modules");
		if (!(await lstat(source).catch(() => undefined))) return;
		if (!(await lstat(target).catch(() => undefined))) {
			await symlink(source, target, "dir").catch(() => undefined);
		}
		await ensureWorktreeNodeModulesExcluded(
			this.#gitCli,
			worktreePath,
			this.#config.repositoryPath,
		).catch(() => undefined);
	}

	async #git(args: readonly string[]): Promise<GitCommandResult> {
		return await this.#gitCli.exec(args);
	}
}

/**
 * A base ref is model-supplied. Reject anything that could be parsed as a git option or smuggle
 * shell/whitespace structure before it reaches `git`; the ref stays one argv element.
 */
export function assertSafeBaseRef(baseRef: string): string {
	const trimmed = baseRef.trim();
	if (trimmed.length === 0 || trimmed.length > 256) {
		throw new WorktreeError(`Base ref "${baseRef}" has an invalid length`);
	}
	if (trimmed.startsWith("-")) {
		throw new WorktreeError(`Base ref "${baseRef}" must not start with "-"`);
	}
	if (/[\s\0~^:?*[\\]/u.test(trimmed) || trimmed.includes("..")) {
		throw new WorktreeError(`Base ref "${baseRef}" contains unsupported characters`);
	}
	return trimmed;
}

/** Reject traversal, symlink escapes, and paths outside the allowlist before any write. */
export async function assertSafeWorktreePath(
	worktreePath: string,
	allowlist: readonly string[],
	candidatePath: string,
	options?: { readonly readOnlySubpaths?: readonly string[] | undefined },
): Promise<string> {
	if (candidatePath.includes("\0")) {
		throw new WorktreeError("Path contains a null byte");
	}
	if (!isPathWithinAllowlist(worktreePath, allowlist, candidatePath)) {
		throw new WorktreeError(`Path "${candidatePath}" is outside the worktree allowlist`);
	}
	const realWorktree = await realpath(worktreePath);
	const target = resolve(realWorktree, candidatePath);
	const rel = relative(realWorktree, target);
	if (rel.startsWith("..") || isAbsolute(rel) || rel === "") {
		throw new WorktreeError(`Path "${candidatePath}" escapes the worktree`);
	}
	if (options?.readOnlySubpaths !== undefined) {
		const normalizedRel = rel.replaceAll("\\", "/");
		for (const ro of options.readOnlySubpaths) {
			const cleanRo = ro.replace(/^\/+|\/+$/gu, "");
			if (normalizedRel === cleanRo || normalizedRel.startsWith(`${cleanRo}/`)) {
				throw new WorktreeError(`Path "${candidatePath}" targets read-only subpath "${cleanRo}"`);
			}
		}
	}
	let current = target;
	while (true) {
		try {
			const resolved = await realpath(current);
			const fromRoot = relative(realWorktree, resolved);
			if (fromRoot.startsWith("..") || isAbsolute(fromRoot)) {
				throw new WorktreeError(`Path "${candidatePath}" resolves outside the worktree`);
			}
		} catch (error) {
			if (error instanceof WorktreeError) throw error;
			if (current === realWorktree) break;
			const parent = dirname(current);
			if (parent === current) break;
			current = parent;
			continue;
		}
		try {
			const stats = await lstat(current);
			if (stats.isSymbolicLink()) {
				throw new WorktreeError(`Path "${candidatePath}" traverses a symlink`);
			}
		} catch (error) {
			if (error instanceof WorktreeError) throw error;
		}
		if (current === realWorktree) break;
		current = dirname(current);
	}
	return target;
}

export function isPathWithinAllowlist(
	worktreePath: string,
	allowlist: readonly string[],
	candidatePath: string,
): boolean {
	const resolvedWorktree = resolve(worktreePath);
	const absolutePath = isAbsolute(candidatePath)
		? resolve(candidatePath)
		: resolve(resolvedWorktree, candidatePath);
	const rel = relative(resolvedWorktree, absolutePath);
	if (rel.startsWith("..") || rel === "") {
		return false;
	}
	return allowlist.some((entry) => {
		const normalized = entry.replace(/\/+$/, "");
		if (normalized === ".") return true;
		return rel === normalized || rel.startsWith(`${normalized}/`);
	});
}

/**
 * Legacy default copied into coding tasks before worktree-wide access was enabled. Kept in one
 * shared place so runners and proposal checks resolve it identically.
 */
export const LEGACY_DEFAULT_PATH_ALLOWLIST = [
	"README.md",
	"apps",
	"docs",
	"package.json",
	"packages",
	"plugins",
	"src",
	"tests",
	"tools",
] as const;

export function validatePathAllowlist(entries: readonly string[]): readonly string[] {
	if (entries.length === 0) {
		throw new WorktreeError("pathAllowlist must not be empty");
	}
	const unique = new Set<string>();
	for (const entry of entries) {
		const normalized = entry.replace(/\/+$/u, "");
		if (normalized.length === 0) {
			throw new WorktreeError(`pathAllowlist entry is invalid: ${entry}`);
		}
		if (normalized === ".") {
			unique.add(".");
			continue;
		}
		if (normalized.includes("\0") || isAbsolute(normalized) || normalized.startsWith("..")) {
			throw new WorktreeError(`pathAllowlist entry must be worktree-relative: ${entry}`);
		}
		if (normalized.split(/[\\/]/u).includes("..")) {
			throw new WorktreeError(`pathAllowlist entry must not traverse: ${entry}`);
		}
		unique.add(normalized);
	}
	return [...unique];
}

export function isLegacyDefaultPathAllowlist(entries: readonly string[]): boolean {
	return (
		entries.length === LEGACY_DEFAULT_PATH_ALLOWLIST.length &&
		LEGACY_DEFAULT_PATH_ALLOWLIST.every((entry) => entries.includes(entry))
	);
}

/**
 * True when `<worktreePath>/node_modules` is a symlink pointing to `<repositoryPath>/node_modules`
 * (the dependency link created by `WorktreeManager`). Never matches regular files, directories,
 * or symlinks targeting anywhere else.
 */
export async function isWorktreeNodeModulesLink(
	worktreePath: string,
	repositoryPath: string,
): Promise<boolean> {
	const target = join(worktreePath, "node_modules");
	const stats = await lstat(target).catch(() => undefined);
	if (stats === undefined || !stats.isSymbolicLink()) return false;
	const expected = join(repositoryPath, "node_modules");
	const [resolvedTarget, resolvedExpected] = await Promise.all([
		realpath(target).catch(() => undefined),
		realpath(expected).catch(() => undefined),
	]);
	if (resolvedTarget !== undefined && resolvedExpected !== undefined) {
		return resolvedTarget === resolvedExpected;
	}
	const rawLink = await readlink(target).catch(() => undefined);
	if (rawLink === undefined) return false;
	return resolve(dirname(target), rawLink) === resolve(expected);
}

/**
 * Ensures the server-created root `node_modules` symlink is excluded via git's `info/exclude`
 * without editing the tracked `.gitignore`. Git never ignores tracked files via `info/exclude`,
 * so a tracked change named `node_modules` remains visible.
 */
export async function ensureWorktreeNodeModulesExcluded(
	gitCli: GitCli,
	worktreePath: string,
	repositoryPath: string,
): Promise<boolean> {
	if (!(await isWorktreeNodeModulesLink(worktreePath, repositoryPath))) return false;
	const excludeRes = await gitCli.exec([
		"-C",
		worktreePath,
		"rev-parse",
		"--git-path",
		"info/exclude",
	]);
	if (excludeRes.exitCode !== 0) return false;
	const rawPath = excludeRes.stdout.trim();
	if (rawPath.length === 0) return false;
	const excludePath = isAbsolute(rawPath) ? rawPath : resolve(worktreePath, rawPath);
	const existing = await readFile(excludePath, "utf8").catch(() => "");
	const lines = existing.split(/\r?\n/u);
	if (lines.includes("/node_modules")) return false;
	await mkdir(dirname(excludePath), { recursive: true });
	const separator = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
	await writeFile(excludePath, `${existing}${separator}/node_modules\n`, "utf8");
	return true;
}
