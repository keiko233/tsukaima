import {
	HARDENED_GIT_ENV,
	HardenedGitConfigError,
	assertSafeBaseRef,
	buildHardenedGitArgs,
	isLegacyDefaultPathAllowlist,
	isPathWithinAllowlist,
	isWorktreeNodeModulesLink,
	measureTaskSnapshot,
	safeDirectoryArgs,
	sha256Hex,
	validatePathAllowlist,
	type DeploymentProposal,
	type GitCli,
	type IterationTask,
} from "@tsukaima/coding";
import { validateCommittedRangeObjects } from "./workspace-proposal-objects.ts";

export const PROPOSAL_GIT_TIMEOUT_MS = 60_000;
export const PROPOSAL_GIT_QUICK_TIMEOUT_MS = 15_000;
const PROPOSAL_DIFF_MAX_BYTES = 1024 * 1024;
const SAFE_COMMIT = /^[0-9a-f]{7,64}$/u;

export type WorkspaceProposalReasonCode =
	| "approval_expired"
	| "approval_not_pending"
	| "base_moved"
	| "dependencies_changed"
	| "detached_head"
	| "git_identity_missing"
	| "merge_failed"
	| "merge_head_present"
	| "proposal_allowlist_invalid"
	| "proposal_already_approved"
	| "proposal_already_pending"
	| "proposal_checksum_mismatch"
	| "proposal_commit_failed"
	| "proposal_diff_empty"
	| "proposal_diff_failed"
	| "proposal_diff_too_large"
	| "proposal_forbidden_file"
	| "proposal_not_approved"
	| "proposal_not_found"
	| "proposal_not_pending"
	| "proposal_path_not_allowlisted"
	| "proposal_snapshot_incomplete"
	| "proposal_stale"
	| "proposal_submodule_forbidden"
	| "proposal_symlink_escape"
	| "proposal_unverified"
	| "upgrade_owned_proposal"
	| "working_tree_dirty"
	| "workspace_not_coding"
	| "workspace_not_found"
	| "workspace_running"
	| "workspace_task_missing"
	| "worktree_dirty"
	| "worktree_missing"
	| "worktree_unavailable";

export class WorkspaceProposalError extends Error {
	readonly code: "BAD_REQUEST" | "CONFLICT" | "NOT_FOUND";
	readonly reasonCode: WorkspaceProposalReasonCode;

	constructor(
		code: "BAD_REQUEST" | "CONFLICT" | "NOT_FOUND",
		reasonCode: WorkspaceProposalReasonCode,
		message: string,
	) {
		super(message);
		this.name = "WorkspaceProposalError";
		this.code = code;
		this.reasonCode = reasonCode;
	}
}

export interface ProposalEvidenceResult {
	readonly changedFiles: readonly string[];
	readonly diff: string;
	readonly diffChecksum: string;
	readonly requiresRestart: boolean;
	readonly snapshotChecksum: string;
}

function normalizeRelPath(filePath: string): string {
	return filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function isDocumentationFile(filePath: string): boolean {
	const normalized = normalizeRelPath(filePath);
	return normalized.startsWith("docs/") || normalized.toLowerCase().endsWith(".md");
}

/**
 * The live checkout runs the server directly, so any non-documentation change requires a restart.
 */
export function proposalRequiresRestart(changedFiles: readonly string[]): boolean {
	if (changedFiles.length === 0) return true;
	return changedFiles.some((file) => !isDocumentationFile(file));
}

export function resolveProposalAllowlist(allowlist: readonly string[]): readonly string[] {
	if (isLegacyDefaultPathAllowlist(allowlist)) return ["."];
	try {
		return validatePathAllowlist(allowlist);
	} catch (error) {
		throw new WorkspaceProposalError(
			"BAD_REQUEST",
			"proposal_allowlist_invalid",
			error instanceof Error ? error.message : "Task path allowlist is empty or invalid",
		);
	}
}

export async function hasMergeHead(gitCli: GitCli): Promise<boolean> {
	const res = await gitCli.exec(["rev-parse", "--verify", "-q", "MERGE_HEAD"], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	return res.exitCode === 0 && res.stdout.trim().length > 0;
}

async function readPatchedDependencyPaths(
	gitCli: GitCli,
	worktreePath: string,
	revision: string,
	hardenedArgs: readonly string[] = [],
): Promise<Set<string>> {
	const paths = new Set<string>();
	const show = await gitCli.exec(
		["-C", worktreePath, ...hardenedArgs, "show", `${revision}:package.json`],
		{
			env: HARDENED_GIT_ENV,
			timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
		},
	);
	if (show.exitCode !== 0) return paths;
	try {
		const parsed = JSON.parse(show.stdout) as { patchedDependencies?: unknown };
		if (
			typeof parsed.patchedDependencies === "object" &&
			parsed.patchedDependencies !== null &&
			!Array.isArray(parsed.patchedDependencies)
		) {
			for (const value of Object.values(parsed.patchedDependencies)) {
				if (typeof value === "string" && value.trim().length > 0) {
					paths.add(normalizeRelPath(value.trim()));
				}
			}
		}
	} catch {
		// Unparseable package.json is handled if package.json itself changed.
	}
	return paths;
}

export async function resolveHardenedGitArgs(
	gitCli: GitCli,
	repositoryPath: string,
): Promise<readonly string[]> {
	try {
		return await buildHardenedGitArgs(gitCli, repositoryPath);
	} catch (error) {
		if (error instanceof HardenedGitConfigError) {
			throw new WorkspaceProposalError("CONFLICT", "worktree_unavailable", error.message);
		}
		throw error;
	}
}

export async function assertNoDependencyChanges(input: {
	readonly baseCommit: string;
	readonly changedFiles: readonly string[];
	readonly gitCli: GitCli;
	readonly hardenedArgs?: readonly string[];
	readonly worktreeHead: string;
	readonly worktreePath: string;
}): Promise<void> {
	const directMatches: string[] = [];
	const normalizedFiles = input.changedFiles.map(normalizeRelPath);
	for (const file of normalizedFiles) {
		const baseName = file.slice(file.lastIndexOf("/") + 1);
		if (baseName === "package.json" || baseName === "bun.lock" || baseName === "bun.lockb") {
			directMatches.push(file);
		}
	}
	if (directMatches.length > 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"dependencies_changed",
			`Changes to ${directMatches.join(", ")} affect dependencies and must go through the upgrade flow`,
		);
	}
	const hardenedArgs =
		input.hardenedArgs ?? (await resolveHardenedGitArgs(input.gitCli, input.worktreePath));
	const [basePatches, headPatches] = await Promise.all([
		readPatchedDependencyPaths(input.gitCli, input.worktreePath, input.baseCommit, hardenedArgs),
		readPatchedDependencyPaths(input.gitCli, input.worktreePath, input.worktreeHead, hardenedArgs),
	]);
	const referencedPatches = new Set([...basePatches, ...headPatches]);
	const patchMatches = normalizedFiles.filter((file) => referencedPatches.has(file));
	if (patchMatches.length > 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"dependencies_changed",
			`Changes to ${patchMatches.join(", ")} affect patched dependencies and must go through the upgrade flow`,
		);
	}
}

export async function assertCleanLiveCheckout(
	gitCli: GitCli,
): Promise<{ readonly branch: string; readonly head: string }> {
	if (await hasMergeHead(gitCli)) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"merge_head_present",
			"Repository checkout has an unfinished merge (MERGE_HEAD present)",
		);
	}
	const branchRes = await gitCli.exec(["rev-parse", "--abbrev-ref", "HEAD"], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "";
	if (branch.length === 0 || branch === "HEAD") {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"detached_head",
			"Repository checkout is in detached HEAD state",
		);
	}
	const hardenedArgs = await resolveHardenedGitArgs(gitCli, gitCli.repositoryPath);
	const statusRes = await gitCli.exec([...hardenedArgs, "status", "--porcelain"], {
		env: HARDENED_GIT_ENV,
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	if (statusRes.exitCode !== 0 || statusRes.stdout.trim().length > 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"working_tree_dirty",
			"Repository working tree has uncommitted changes",
		);
	}
	const headRes = await gitCli.exec(["rev-parse", "HEAD"], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	const head = headRes.stdout.trim();
	if (headRes.exitCode !== 0 || !SAFE_COMMIT.test(head)) {
		throw new WorkspaceProposalError("CONFLICT", "base_moved", "Cannot resolve repository HEAD");
	}
	return { branch, head };
}

export async function assertCleanWorktree(
	gitCli: GitCli,
	worktreePath: string,
	repositoryRoot?: string,
): Promise<void> {
	const hardenedArgs = await resolveHardenedGitArgs(gitCli, worktreePath);
	const status = await gitCli.exec(
		[
			"-C",
			worktreePath,
			...hardenedArgs,
			"--literal-pathspecs",
			"status",
			"--porcelain=v1",
			"-z",
			"--no-renames",
			"--ignore-submodules=none",
			"--untracked-files=all",
		],
		{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
	);
	if (status.exitCode !== 0 || status.stdoutTruncated) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"worktree_unavailable",
			"Workspace worktree is unavailable",
		);
	}
	for (const entry of status.stdout.split("\0")) {
		if (entry.length < 4) continue;
		const xy = entry.slice(0, 2);
		const relPath = entry.slice(3);
		if (
			repositoryRoot !== undefined &&
			xy === "??" &&
			relPath === "node_modules" &&
			(await isWorktreeNodeModulesLink(worktreePath, repositoryRoot))
		) {
			continue;
		}
		throw new WorkspaceProposalError(
			"CONFLICT",
			"worktree_dirty",
			"Workspace worktree has uncommitted changes",
		);
	}
}

/**
 * Resolve the merge-target branch name for a repository. Returns `null` when HEAD is detached
 * and `baseRef` is not an existing local branch — never returns `"HEAD"`.
 */
export async function resolveTargetBranch(
	gitCli: GitCli,
	repositoryRoot: string,
	baseRef?: string,
): Promise<string | null> {
	const safeDir = await safeDirectoryArgs(repositoryRoot).catch(() => []);
	const headBranch = await gitCli.exec(
		["-C", repositoryRoot, ...safeDir, "symbolic-ref", "--short", "-q", "HEAD"],
		{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
	);
	const name = headBranch.exitCode === 0 ? headBranch.stdout.trim() : "";
	if (name.length > 0 && name !== "HEAD") return name;
	if (baseRef !== undefined && baseRef !== "HEAD" && !SAFE_COMMIT.test(baseRef)) {
		try {
			const safeRef = assertSafeBaseRef(baseRef);
			const verify = await gitCli.exec(
				[
					"-C",
					repositoryRoot,
					...safeDir,
					"show-ref",
					"--verify",
					"--quiet",
					`refs/heads/${safeRef}`,
				],
				{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
			);
			if (verify.exitCode === 0) return safeRef;
		} catch {
			return null;
		}
	}
	return null;
}

export function assertExpectedProposalIdentity(
	proposal: DeploymentProposal,
	expected: {
		readonly expectedDiffChecksum?: string | undefined;
		readonly expectedSourceRevision?: string | undefined;
	},
): void {
	if (
		expected.expectedSourceRevision !== undefined &&
		proposal.sourceRevision !== expected.expectedSourceRevision
	) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_stale",
			"Proposal source revision changed since it was loaded; review the latest diff first",
		);
	}
	if (
		expected.expectedDiffChecksum !== undefined &&
		proposal.diffChecksum !== expected.expectedDiffChecksum
	) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_checksum_mismatch",
			"Proposal diff checksum changed since it was loaded; review the latest diff first",
		);
	}
}

export async function readWorktreeHead(gitCli: GitCli, worktreePath: string): Promise<string> {
	const head = await gitCli.exec(["-C", worktreePath, "rev-parse", "HEAD"], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	const commit = head.stdout.trim();
	if (head.exitCode !== 0 || !SAFE_COMMIT.test(commit)) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"worktree_unavailable",
			"Cannot resolve workspace worktree HEAD",
		);
	}
	return commit;
}

export async function resolveAndVerifyBase(
	gitCli: GitCli,
	baseRef: string,
	liveHead: string,
	worktreeHead: string,
): Promise<string> {
	if (SAFE_COMMIT.test(baseRef) && liveHead !== baseRef) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"base_moved",
			`Repository HEAD moved from base ${baseRef.slice(0, 12)} to ${liveHead.slice(0, 12)}`,
		);
	}
	const ancestor = await gitCli.exec(["merge-base", "--is-ancestor", liveHead, worktreeHead], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	if (ancestor.exitCode !== 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"base_moved",
			"Repository base moved or diverged from the workspace branch",
		);
	}
	return liveHead;
}

export async function listCommittedChangedFiles(input: {
	readonly baseCommit: string;
	readonly gitCli: GitCli;
	readonly hardenedArgs?: readonly string[];
	readonly worktreeHead: string;
	readonly worktreePath: string;
}): Promise<readonly string[]> {
	const hardenedArgs =
		input.hardenedArgs ?? (await resolveHardenedGitArgs(input.gitCli, input.worktreePath));
	const names = await input.gitCli.exec(
		[
			"-C",
			input.worktreePath,
			...hardenedArgs,
			"--literal-pathspecs",
			"diff",
			"--name-only",
			"-z",
			"--no-renames",
			"--no-ext-diff",
			"--no-textconv",
			`${input.baseCommit}..${input.worktreeHead}`,
		],
		{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
	);
	if (names.exitCode !== 0 || names.stdoutTruncated) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_diff_failed",
			"Failed to list changed files",
		);
	}
	// Preserve exact NUL-delimited filenames (do not trim spaces or newlines).
	return names.stdout.split("\0").filter((path) => path.length > 0);
}

export async function deriveProposalEvidence(input: {
	readonly allowlist: readonly string[];
	readonly baseCommit: string;
	readonly gitCli: GitCli;
	readonly hardenedArgs?: readonly string[];
	readonly repositoryRoot: string;
	readonly worktreeHead: string;
	readonly worktreePath: string;
}): Promise<ProposalEvidenceResult> {
	const effectiveAllowlist = resolveProposalAllowlist(input.allowlist);
	const hardenedArgs =
		input.hardenedArgs ?? (await resolveHardenedGitArgs(input.gitCli, input.worktreePath));
	const diff = await input.gitCli.exec(
		[
			"-C",
			input.worktreePath,
			...hardenedArgs,
			"--literal-pathspecs",
			"diff",
			"--binary",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			`${input.baseCommit}..${input.worktreeHead}`,
		],
		{
			env: HARDENED_GIT_ENV,
			maxOutputBytes: PROPOSAL_DIFF_MAX_BYTES,
			timeoutMs: PROPOSAL_GIT_TIMEOUT_MS,
		},
	);
	if (diff.exitCode !== 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_diff_failed",
			diff.stderr.trim() || "Failed to compute diff",
		);
	}
	if (diff.stdoutTruncated) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_diff_too_large",
			"Proposal diff exceeds the 1 MiB review limit",
		);
	}
	const changedFiles = await listCommittedChangedFiles({
		baseCommit: input.baseCommit,
		gitCli: input.gitCli,
		hardenedArgs,
		worktreeHead: input.worktreeHead,
		worktreePath: input.worktreePath,
	});
	if (changedFiles.length === 0) {
		throw new WorkspaceProposalError(
			"BAD_REQUEST",
			"proposal_diff_empty",
			"Workspace has no committed changes relative to the base revision",
		);
	}
	for (const file of changedFiles) {
		if (!isPathWithinAllowlist(input.worktreePath, effectiveAllowlist, file)) {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_path_not_allowlisted",
				`Changed file "${file}" is outside the task path allowlist`,
			);
		}
	}
	await assertNoDependencyChanges({
		baseCommit: input.baseCommit,
		changedFiles,
		gitCli: input.gitCli,
		hardenedArgs,
		worktreeHead: input.worktreeHead,
		worktreePath: input.worktreePath,
	});
	await validateCommittedRangeObjects({
		baseCommit: input.baseCommit,
		gitCli: input.gitCli,
		hardenedArgs,
		worktreeHead: input.worktreeHead,
		worktreePath: input.worktreePath,
	});
	const snapshot = await measureTaskSnapshot({
		paths: changedFiles,
		repositoryPath: input.repositoryRoot,
		sourcePath: input.worktreePath,
	});
	if (snapshot.uncoveredPaths.length > 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_snapshot_incomplete",
			"Snapshot could not cover all changed files",
		);
	}
	return {
		changedFiles,
		diff: diff.stdout,
		diffChecksum: sha256Hex(diff.stdout),
		requiresRestart: proposalRequiresRestart(changedFiles),
		snapshotChecksum: snapshot.manifest.checksum,
	};
}

export async function verifyProposalAgainstWorktree(input: {
	readonly gitCli: GitCli;
	readonly proposal: DeploymentProposal;
	readonly repositoryRoot: string;
	readonly task: IterationTask;
}): Promise<void> {
	const { gitCli, proposal, repositoryRoot, task } = input;
	if (proposal.evidence === null) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_unverified",
			"Proposal lacks server-derived snapshot evidence",
		);
	}
	const worktreePath = task.worktreePath;
	if (worktreePath === undefined || worktreePath.length === 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"worktree_missing",
			"Workspace has no git worktree",
		);
	}
	await assertCleanWorktree(gitCli, worktreePath, repositoryRoot);
	const worktreeHead = await readWorktreeHead(gitCli, worktreePath);
	if (worktreeHead !== proposal.sourceRevision) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_stale",
			"Worktree HEAD changed since this proposal was submitted",
		);
	}
	const liveHeadRes = await gitCli.exec(["rev-parse", "HEAD"], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	const liveHead = liveHeadRes.stdout.trim();
	const baseCommit = await resolveAndVerifyBase(gitCli, task.baseRef, liveHead, worktreeHead);
	const evidence = await deriveProposalEvidence({
		allowlist: task.constraints.pathAllowlist,
		baseCommit,
		gitCli,
		repositoryRoot,
		worktreeHead,
		worktreePath,
	});
	if (
		proposal.diffChecksum !== evidence.diffChecksum ||
		proposal.evidence.diffChecksum !== evidence.diffChecksum ||
		proposal.evidence.snapshotChecksum !== evidence.snapshotChecksum
	) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_stale",
			"Worktree snapshot no longer matches the recorded proposal evidence",
		);
	}
}
