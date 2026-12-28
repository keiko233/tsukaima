import { lstat, readFile, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	HARDENED_GIT_ENV,
	findForbiddenSensitivePathRule,
	isPathWithinAllowlist,
	isWorktreeNodeModulesLink,
	scanSensitiveContent,
	type GitCli,
} from "@tsukaima/coding";
import { gitIdentityArgs, gitIdentityEnv, type GitIdentity } from "./git-identity.ts";
import {
	PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	PROPOSAL_GIT_TIMEOUT_MS,
	WorkspaceProposalError,
	assertNoDependencyChanges,
	readWorktreeHead,
	resolveHardenedGitArgs,
} from "./workspace-proposal-git.ts";

const MAX_SECRET_SCAN_BYTES = 2 * 1024 * 1024;

export interface PendingWorktreeEntry {
	readonly path: string;
	readonly status: string;
}

export interface WorktreeCommitResult {
	readonly committedFileCount: number;
	readonly createdCommit: string | null;
}

function isInsideRoot(root: string, target: string): boolean {
	const rel = relative(root, target);
	return rel === "" || (!isAbsolute(rel) && !rel.split(sep).includes(".."));
}

function hasUnsafePathSegments(relPath: string): boolean {
	if (relPath.length === 0 || relPath.includes("\0") || isAbsolute(relPath)) return true;
	const normalized = relPath.replaceAll("\\", "/");
	const segments = normalized.split("/");
	return segments.some((segment) => segment === ".." || segment === ".git");
}

function parsePorcelainZ(output: string): PendingWorktreeEntry[] {
	const entries: PendingWorktreeEntry[] = [];
	const parts = output.split("\0");
	// A trailing NUL yields a final empty element; keep every non-empty record verbatim (never trim).
	for (const part of parts) {
		if (part.length < 4) continue;
		entries.push({
			path: part.slice(3),
			status: part.slice(0, 2),
		});
	}
	return entries;
}

/**
 * List pending (staged, unstaged, and untracked) entries in `worktreePath` without executing any
 * hook, fsmonitor, or filter. Excludes the server-managed root `node_modules` symlink when it
 * points to `<repositoryRoot>/node_modules`, never hiding tracked changes under that name.
 */
export async function listWorktreeChanges(input: {
	readonly gitCli: GitCli;
	readonly hardenedArgs?: readonly string[];
	readonly repositoryRoot: string;
	readonly worktreePath: string;
}): Promise<PendingWorktreeEntry[]> {
	const hardenedArgs =
		input.hardenedArgs ?? (await resolveHardenedGitArgs(input.gitCli, input.worktreePath));
	const status = await input.gitCli.exec(
		[
			"-C",
			input.worktreePath,
			...hardenedArgs,
			"--literal-pathspecs",
			"status",
			"--porcelain=v1",
			"-z",
			"--no-renames",
			"--ignore-submodules=none",
			"--untracked-files=all",
		],
		{
			env: HARDENED_GIT_ENV,
			maxOutputBytes: 4 * 1024 * 1024,
			timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
		},
	);
	if (status.exitCode !== 0 || status.stdoutTruncated) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"worktree_unavailable",
			"Workspace worktree status could not be read safely",
		);
	}
	if (status.stdout.length > 0 && !status.stdout.endsWith("\0")) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"worktree_unavailable",
			"Workspace worktree status output was incomplete",
		);
	}
	const raw = parsePorcelainZ(status.stdout);
	const result: PendingWorktreeEntry[] = [];
	for (const entry of raw) {
		if (
			entry.status === "??" &&
			entry.path === "node_modules" &&
			(await isWorktreeNodeModulesLink(input.worktreePath, input.repositoryRoot))
		) {
			continue;
		}
		result.push(entry);
	}
	return result;
}

async function listGitlinkPathsInIndex(
	gitCli: GitCli,
	worktreePath: string,
	hardenedArgs: readonly string[],
): Promise<Set<string>> {
	const staged = await gitCli.exec(
		["-C", worktreePath, ...hardenedArgs, "ls-files", "--stage", "-z"],
		{
			env: HARDENED_GIT_ENV,
			maxOutputBytes: 4 * 1024 * 1024,
			timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
		},
	);
	const gitlinks = new Set<string>();
	if (staged.exitCode !== 0) return gitlinks;
	for (const entry of staged.stdout.split("\0")) {
		if (entry.length === 0) continue;
		const tabIndex = entry.indexOf("\t");
		if (tabIndex < 0) continue;
		const meta = entry.slice(0, tabIndex);
		if (meta.startsWith("160000 ")) {
			gitlinks.add(entry.slice(tabIndex + 1));
		}
	}
	return gitlinks;
}

async function assertExistingAncestorsInside(realWorktree: string, target: string): Promise<void> {
	let current = target;
	while (true) {
		const resolved = await realpath(current).catch(() => undefined);
		if (resolved !== undefined) {
			if (!isInsideRoot(realWorktree, resolved)) {
				throw new WorkspaceProposalError(
					"BAD_REQUEST",
					"proposal_symlink_escape",
					"Symlink resolves outside the workspace worktree",
				);
			}
			return;
		}
		const parent = dirname(current);
		if (parent === current) return;
		current = parent;
	}
}

async function assertEntrySafeOnDisk(realWorktree: string, relPath: string): Promise<void> {
	const normalized = relPath.replaceAll("\\", "/");
	const segments = normalized.split("/");
	// Reject any parent directory symlink that escapes the worktree.
	let cursor = realWorktree;
	for (let i = 0; i < segments.length - 1; i += 1) {
		cursor = join(cursor, segments[i]!);
		const dirStats = await lstat(cursor).catch(() => undefined);
		if (dirStats === undefined) break;
		if (dirStats.isSymbolicLink()) {
			const resolved = await realpath(cursor).catch(() => undefined);
			if (resolved === undefined || !isInsideRoot(realWorktree, resolved)) {
				throw new WorkspaceProposalError(
					"BAD_REQUEST",
					"proposal_symlink_escape",
					`Path "${relPath}" traverses a symlink outside the workspace worktree`,
				);
			}
		}
	}

	const fullPath = resolve(realWorktree, relPath);
	if (!isInsideRoot(realWorktree, fullPath)) {
		throw new WorkspaceProposalError(
			"BAD_REQUEST",
			"proposal_symlink_escape",
			`Path "${relPath}" escapes the workspace worktree`,
		);
	}
	const stats = await lstat(fullPath).catch(() => undefined);
	if (stats === undefined) {
		// Deleted file; nothing remains on disk to escape or leak.
		return;
	}

	const pathRule = findForbiddenSensitivePathRule(relPath, { includeRuntimeDataDirs: true });
	if (pathRule !== null) {
		throw new WorkspaceProposalError(
			"BAD_REQUEST",
			"proposal_forbidden_file",
			`Path "${relPath}" is forbidden by repository privacy policy (${pathRule})`,
		);
	}

	if (stats.isSymbolicLink()) {
		const linkTarget = await readlink(fullPath);
		const resolved = await realpath(fullPath).catch(() => undefined);
		if (resolved !== undefined) {
			if (!isInsideRoot(realWorktree, resolved)) {
				throw new WorkspaceProposalError(
					"BAD_REQUEST",
					"proposal_symlink_escape",
					`Symlink "${relPath}" points outside the workspace worktree`,
				);
			}
			const resolvedRel = relative(realWorktree, resolved).replaceAll("\\", "/");
			const targetRule = findForbiddenSensitivePathRule(resolvedRel, {
				includeRuntimeDataDirs: true,
			});
			if (targetRule !== null) {
				throw new WorkspaceProposalError(
					"BAD_REQUEST",
					"proposal_forbidden_file",
					`Symlink "${relPath}" targets a forbidden path (${targetRule})`,
				);
			}
			return;
		}
		if (isAbsolute(linkTarget)) {
			if (!isInsideRoot(realWorktree, resolve(linkTarget))) {
				throw new WorkspaceProposalError(
					"BAD_REQUEST",
					"proposal_symlink_escape",
					`Symlink "${relPath}" points outside the workspace worktree`,
				);
			}
			return;
		}
		const lexicalTarget = resolve(dirname(fullPath), linkTarget);
		if (!isInsideRoot(realWorktree, lexicalTarget)) {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_symlink_escape",
				`Symlink "${relPath}" points outside the workspace worktree`,
			);
		}
		await assertExistingAncestorsInside(realWorktree, lexicalTarget);
		return;
	}

	if (stats.isDirectory()) {
		const nestedGit = await lstat(join(fullPath, ".git")).catch(() => undefined);
		if (nestedGit !== undefined) {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_submodule_forbidden",
				`Nested git repository or submodule "${relPath}" cannot be submitted`,
			);
		}
		throw new WorkspaceProposalError(
			"BAD_REQUEST",
			"proposal_submodule_forbidden",
			`Directory entry "${relPath}" cannot be submitted as a proposal file`,
		);
	}

	if (!stats.isFile()) {
		throw new WorkspaceProposalError(
			"BAD_REQUEST",
			"proposal_forbidden_file",
			`Unsupported special file type at "${relPath}"`,
		);
	}

	if (stats.size <= MAX_SECRET_SCAN_BYTES) {
		const bytes = await readFile(fullPath);
		if (!bytes.includes(0)) {
			const findings = scanSensitiveContent(relPath.replaceAll("\\", "/"), bytes.toString("utf8"));
			if (findings.length > 0) {
				throw new WorkspaceProposalError(
					"BAD_REQUEST",
					"proposal_forbidden_file",
					`File "${relPath}" violates repository secret policy (${findings[0]!.rule})`,
				);
			}
		}
	}
}

/**
 * Validate every pending worktree path BEFORE staging or committing anything.
 * Guarantees a refusal leaves HEAD, the index, and the working tree untouched.
 */
export async function validatePendingWorktreePaths(input: {
	readonly allowlist: readonly string[];
	readonly baseCommit: string;
	readonly committedChangedFiles: readonly string[];
	readonly entries: readonly PendingWorktreeEntry[];
	readonly gitCli: GitCli;
	readonly hardenedArgs: readonly string[];
	readonly worktreeHead: string;
	readonly worktreePath: string;
}): Promise<readonly string[]> {
	const realWorktree = await realpath(input.worktreePath);
	const gitlinks = await listGitlinkPathsInIndex(
		input.gitCli,
		input.worktreePath,
		input.hardenedArgs,
	);
	const uniquePaths = new Set<string>();

	for (const entry of input.entries) {
		const rawPath = entry.path;
		if (rawPath.endsWith("/")) {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_submodule_forbidden",
				`Submodule or embedded repository "${rawPath}" cannot be submitted`,
			);
		}
		if (hasUnsafePathSegments(rawPath)) {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_path_not_allowlisted",
				`Pending path "${rawPath}" is unsafe or outside the workspace`,
			);
		}
		if (basename(rawPath) === ".gitmodules" || gitlinks.has(rawPath)) {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_submodule_forbidden",
				`Submodule entry "${rawPath}" cannot be submitted`,
			);
		}
		if (!isPathWithinAllowlist(input.worktreePath, input.allowlist, rawPath)) {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_path_not_allowlisted",
				`Pending file "${rawPath}" is outside the task path allowlist`,
			);
		}
		await assertEntrySafeOnDisk(realWorktree, rawPath);
		uniquePaths.add(rawPath);
	}

	const paths = [...uniquePaths];
	const allChanged = [...new Set([...input.committedChangedFiles, ...paths])];
	for (const file of input.committedChangedFiles) {
		if (!isPathWithinAllowlist(input.worktreePath, input.allowlist, file)) {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_path_not_allowlisted",
				`Changed file "${file}" is outside the task path allowlist`,
			);
		}
	}
	await assertNoDependencyChanges({
		baseCommit: input.baseCommit,
		changedFiles: allChanged,
		gitCli: input.gitCli,
		hardenedArgs: input.hardenedArgs,
		worktreeHead: input.worktreeHead,
		worktreePath: input.worktreePath,
	});
	return paths;
}

export async function undoWorktreeCommit(input: {
	readonly expectedHead: string;
	readonly gitCli: GitCli;
	readonly hardenedArgs: readonly string[];
	readonly resetTo: string;
	readonly worktreePath: string;
}): Promise<boolean> {
	const currentHead = await readWorktreeHead(input.gitCli, input.worktreePath).catch(
		() => undefined,
	);
	if (currentHead !== input.expectedHead) {
		// Do not undo a commit that is not the one we created.
		return false;
	}
	const reset = await input.gitCli.exec(
		["-C", input.worktreePath, ...input.hardenedArgs, "reset", "--mixed", input.resetTo],
		{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
	);
	return reset.exitCode === 0;
}

/**
 * Stage the exact validated paths using NUL-separated literal pathspecs and commit them with
 * hooks, signing, filters, fsmonitor, external diff, and editors disabled.
 */
export async function commitValidatedWorktreeChanges(input: {
	readonly commitMessage: string;
	readonly gitCli: GitCli;
	readonly hardenedArgs: readonly string[];
	readonly identity: GitIdentity | undefined;
	readonly paths: readonly string[];
	readonly preCommitHead: string;
	readonly worktreePath: string;
}): Promise<WorktreeCommitResult> {
	if (input.paths.length === 0) {
		return { committedFileCount: 0, createdCommit: null };
	}
	if (
		input.identity === undefined ||
		input.identity.name.trim().length === 0 ||
		input.identity.email.trim().length === 0
	) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"git_identity_missing",
			"No git commit identity is configured; configure it in Settings before submitting a proposal",
		);
	}
	const pathspecInput = `${input.paths.join("\0")}\0`;
	const add = await input.gitCli.exec(
		[
			"-C",
			input.worktreePath,
			...input.hardenedArgs,
			"--literal-pathspecs",
			"add",
			"-A",
			"--pathspec-from-file=-",
			"--pathspec-file-nul",
		],
		{
			env: HARDENED_GIT_ENV,
			stdin: pathspecInput,
			timeoutMs: PROPOSAL_GIT_TIMEOUT_MS,
		},
	);
	if (add.exitCode !== 0) {
		await input.gitCli
			.exec(
				["-C", input.worktreePath, ...input.hardenedArgs, "reset", "--mixed", input.preCommitHead],
				{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
			)
			.catch(() => undefined);
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_commit_failed",
			add.stderr.trim() || "Failed to stage validated workspace changes",
		);
	}

	const commitEnv = { ...HARDENED_GIT_ENV, ...gitIdentityEnv(input.identity) };
	const commit = await input.gitCli.exec(
		[
			"-C",
			input.worktreePath,
			...input.hardenedArgs,
			...gitIdentityArgs(input.identity),
			"commit",
			"--no-verify",
			"--no-gpg-sign",
			"-m",
			input.commitMessage,
		],
		{
			env: commitEnv,
			timeoutMs: PROPOSAL_GIT_TIMEOUT_MS,
		},
	);
	if (commit.exitCode !== 0) {
		await input.gitCli
			.exec(
				["-C", input.worktreePath, ...input.hardenedArgs, "reset", "--mixed", input.preCommitHead],
				{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
			)
			.catch(() => undefined);
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_commit_failed",
			commit.stderr.trim() || commit.stdout.trim() || "Failed to commit workspace changes",
		);
	}

	const createdCommit = await readWorktreeHead(input.gitCli, input.worktreePath);
	return {
		committedFileCount: input.paths.length,
		createdCommit,
	};
}
