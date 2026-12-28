import { eq } from "drizzle-orm";
import { GitCli, HARDENED_GIT_ENV, safeDirectoryArgs } from "@tsukaima/coding";
import { codingTasks, workspaceSessions, type TsukaimaDatabase } from "@tsukaima/db";
import type { Logger } from "../logging.ts";
import { gitIdentityArgs, gitIdentityEnv, type GitIdentity } from "./git-identity.ts";
import { undoWorktreeCommit } from "./workspace-proposal-commit.ts";
import {
	PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	PROPOSAL_GIT_TIMEOUT_MS,
	WorkspaceProposalError,
} from "./workspace-proposal-error.ts";
import { readWorktreeHead, resolveTargetBranch } from "./workspace-proposal-git.ts";

const SAFE_COMMIT = /^[0-9a-f]{7,64}$/u;
export const MAX_CONFLICT_FILES = 50;
const BASE_MERGE_MAX_OUTPUT_BYTES = 256 * 1024;
const STATUS_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export interface WorktreeBaseMergeResult {
	readonly baseMergeApplied: boolean;
	readonly finalHead: string;
	readonly preMergeHead: string;
}

export async function hasWorktreeMergeHead(
	gitCli: GitCli,
	worktreePath: string,
	hardenedArgs: readonly string[],
): Promise<boolean> {
	const res = await gitCli.exec(
		["-C", worktreePath, ...hardenedArgs, "rev-parse", "--verify", "-q", "MERGE_HEAD"],
		{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
	);
	return res.exitCode === 0 && res.stdout.trim().length > 0;
}

export async function isCommitAncestor(
	gitCli: GitCli,
	repositoryPath: string,
	hardenedArgs: readonly string[],
	ancestor: string,
	descendant: string,
): Promise<boolean> {
	if (SAFE_COMMIT.test(ancestor) && SAFE_COMMIT.test(descendant)) {
		const res = await gitCli.exec(
			["-C", repositoryPath, ...hardenedArgs, "merge-base", "--is-ancestor", ancestor, descendant],
			{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
		);
		if (res.exitCode === 0) return true;
		if (res.exitCode === 1) return false;
	}
	// Any other outcome is an error, not a "no": reading it as a moved base would start a merge.
	throw new WorkspaceProposalError(
		"CONFLICT",
		"worktree_unavailable",
		"Could not compare the workspace with the current base",
	);
}

/**
 * The newest commit the workspace shares with the live checkout. Changes are validated against it,
 * so base commits that already reached the worktree (a merge whose submission never finished, or
 * one made while resolving a conflict) do not count as the workspace's own.
 */
export async function resolveSharedBaseCommit(input: {
	readonly gitCli: GitCli;
	readonly hardenedArgs: readonly string[];
	readonly liveHead: string;
	readonly worktreeHead: string;
	readonly worktreePath: string;
}): Promise<string> {
	const mb = await input.gitCli.exec(
		[
			"-C",
			input.worktreePath,
			...input.hardenedArgs,
			"merge-base",
			input.liveHead,
			input.worktreeHead,
		],
		{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
	);
	const resolved = mb.exitCode === 0 ? mb.stdout.trim() : "";
	if (SAFE_COMMIT.test(resolved)) return resolved;
	throw new WorkspaceProposalError(
		"CONFLICT",
		"worktree_unavailable",
		"The workspace shares no commit with the current base",
	);
}

async function readWorktreeStatusRaw(
	gitCli: GitCli,
	worktreePath: string,
	hardenedArgs: readonly string[],
): Promise<string | null> {
	const res = await gitCli.exec(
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
		{
			env: HARDENED_GIT_ENV,
			maxOutputBytes: STATUS_MAX_OUTPUT_BYTES,
			timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
		},
	);
	if (res.exitCode !== 0 || res.stdoutTruncated) return null;
	if (res.stdout.length > 0 && !res.stdout.endsWith("\0")) return null;
	return res.stdout;
}

async function collectConflictingFiles(
	gitCli: GitCli,
	worktreePath: string,
	hardenedArgs: readonly string[],
): Promise<{ readonly files: readonly string[]; readonly totalFiles: number }> {
	const res = await gitCli.exec(
		[
			"-C",
			worktreePath,
			...hardenedArgs,
			"--literal-pathspecs",
			"diff",
			"--name-only",
			"--diff-filter=U",
			"-z",
		],
		{
			env: HARDENED_GIT_ENV,
			maxOutputBytes: STATUS_MAX_OUTPUT_BYTES,
			timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
		},
	);
	if (res.exitCode !== 0 || res.stdoutTruncated) {
		return { files: [], totalFiles: 0 };
	}
	const unique = new Set<string>();
	for (const path of res.stdout.split("\0")) {
		if (path.length > 0) unique.add(path);
	}
	const sorted = [...unique].toSorted();
	return {
		files: sorted.slice(0, MAX_CONFLICT_FILES),
		totalFiles: sorted.length,
	};
}

/**
 * Merge `liveHead` (by resolved SHA, never a ref name) into the task worktree with hardened git
 * flags and environment. On conflict or failure, collects up to 50 conflicting paths, aborts the
 * merge, verifies HEAD/status/MERGE_HEAD are restored, and undoes any step-2 commit created in
 * this submit. Fails closed with `base_merge_abort_failed` if the abort cannot be verified.
 */
export async function mergeLiveBaseIntoWorktree(input: {
	readonly createdCommit: string | null;
	readonly gitCli: GitCli;
	readonly hardenedArgs: readonly string[];
	readonly identity: GitIdentity;
	readonly liveHead: string;
	readonly logger: Logger;
	readonly originalHead: string;
	readonly preMergeHead: string;
	readonly sessionId: string;
	readonly worktreePath: string;
}): Promise<WorktreeBaseMergeResult> {
	if (!SAFE_COMMIT.test(input.liveHead)) {
		throw new WorkspaceProposalError("CONFLICT", "base_merge_failed", "Live HEAD SHA is invalid");
	}
	const preMergeStatus = await readWorktreeStatusRaw(
		input.gitCli,
		input.worktreePath,
		input.hardenedArgs,
	);
	const undoSubmitCommit = async (): Promise<void> => {
		if (input.createdCommit === null) return;
		const undone = await undoWorktreeCommit({
			expectedHead: input.createdCommit,
			gitCli: input.gitCli,
			hardenedArgs: input.hardenedArgs,
			resetTo: input.originalHead,
			worktreePath: input.worktreePath,
		}).catch(() => false);
		if (!undone) {
			input.logger.error("failed to undo submit commit after base merge failure", {
				createdCommit: input.createdCommit,
				originalHead: input.originalHead,
				sessionId: input.sessionId,
			});
		}
	};
	if (preMergeStatus === null) {
		await undoSubmitCommit();
		throw new WorkspaceProposalError(
			"CONFLICT",
			"worktree_unavailable",
			"Could not verify worktree status before merging base",
		);
	}

	const mergeResult = await input.gitCli
		.exec(
			[
				"-C",
				input.worktreePath,
				...input.hardenedArgs,
				...gitIdentityArgs(input.identity),
				"merge",
				"--no-ff",
				"--no-edit",
				"--no-verify",
				"--no-gpg-sign",
				"--no-autostash",
				"-m",
				`merge(workspace): update base to ${input.liveHead.slice(0, 12)}`,
				input.liveHead,
			],
			{
				env: { ...HARDENED_GIT_ENV, ...gitIdentityEnv(input.identity) },
				maxOutputBytes: BASE_MERGE_MAX_OUTPUT_BYTES,
				timeoutMs: PROPOSAL_GIT_TIMEOUT_MS,
			},
		)
		.catch((error: unknown) => ({
			exitCode: null,
			stderr: error instanceof Error ? error.message : String(error),
		}));

	if (mergeResult.exitCode !== 0) {
		const conflicts = await collectConflictingFiles(
			input.gitCli,
			input.worktreePath,
			input.hardenedArgs,
		).catch(() => ({ files: [] as readonly string[], totalFiles: 0 }));

		let abortOk = true;
		if (
			await hasWorktreeMergeHead(input.gitCli, input.worktreePath, input.hardenedArgs).catch(
				() => true,
			)
		) {
			const abort = await input.gitCli
				.exec(["-C", input.worktreePath, ...input.hardenedArgs, "merge", "--abort"], {
					env: HARDENED_GIT_ENV,
					maxOutputBytes: BASE_MERGE_MAX_OUTPUT_BYTES,
					timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
				})
				.catch(() => ({ exitCode: 1 }));
			abortOk = abort.exitCode === 0;
		}

		const mergeHeadLeft = await hasWorktreeMergeHead(
			input.gitCli,
			input.worktreePath,
			input.hardenedArgs,
		).catch(() => true);
		const headAfter = await readWorktreeHead(input.gitCli, input.worktreePath).catch(() => "");
		const statusAfter = await readWorktreeStatusRaw(
			input.gitCli,
			input.worktreePath,
			input.hardenedArgs,
		).catch(() => null);

		if (
			!abortOk ||
			mergeHeadLeft ||
			headAfter !== input.preMergeHead ||
			statusAfter !== preMergeStatus
		) {
			input.logger.error("failed to cleanly abort conflicting base merge in worktree", {
				abortOk,
				headAfter,
				mergeHeadLeft,
				preMergeHead: input.preMergeHead,
				sessionId: input.sessionId,
				statusRestored: statusAfter === preMergeStatus,
				worktreePath: input.worktreePath,
			});
			throw new WorkspaceProposalError(
				"CONFLICT",
				"base_merge_abort_failed",
				"Failed to abort base merge cleanly; inspect the worktree before retrying",
				conflicts.totalFiles > 0
					? { files: conflicts.files, totalFiles: conflicts.totalFiles }
					: undefined,
			);
		}

		// Abort is verified clean: undo any commit created earlier in this submit.
		await undoSubmitCommit();

		if (conflicts.totalFiles > 0) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"base_conflict",
				`Updating workspace base conflicted in ${conflicts.totalFiles} file(s)`,
				{ files: conflicts.files, totalFiles: conflicts.totalFiles },
			);
		}
		throw new WorkspaceProposalError(
			"CONFLICT",
			"base_merge_failed",
			mergeResult.stderr.trim() || "Failed to merge current base into the workspace",
		);
	}

	const finalHead = await readWorktreeHead(input.gitCli, input.worktreePath);
	const merged = await isCommitAncestor(
		input.gitCli,
		input.worktreePath,
		input.hardenedArgs,
		input.liveHead,
		finalHead,
	);
	if (!merged) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"base_merge_failed",
			"Merged worktree HEAD does not contain the current live base commit",
		);
	}
	return {
		baseMergeApplied: true,
		finalHead,
		preMergeHead: input.preMergeHead,
	};
}

/**
 * Undo a merge commit created inside `worktreePath` during this submit using `git reset --hard`
 * ONLY when HEAD still equals `expectedMergeHead`. Drops base-only files cleanly before any
 * subsequent `undoWorktreeCommit` mixed-resets the workspace's own commit.
 */
export async function undoWorktreeBaseMerge(input: {
	readonly expectedMergeHead: string;
	readonly gitCli: GitCli;
	readonly hardenedArgs: readonly string[];
	readonly preMergeHead: string;
	readonly worktreePath: string;
}): Promise<boolean> {
	const currentHead = await readWorktreeHead(input.gitCli, input.worktreePath).catch(
		() => undefined,
	);
	if (currentHead !== input.expectedMergeHead) return false;
	const reset = await input.gitCli.exec(
		["-C", input.worktreePath, ...input.hardenedArgs, "reset", "--hard", input.preMergeHead],
		{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
	);
	return reset.exitCode === 0;
}

/**
 * Roll back a submission that failed before the approval row was created:
 * cancel any created proposal, restore recorded baseRef values, undo any base merge commit
 * (hard reset to preMergeHead to drop base-only files cleanly), and undo any step-2 commit
 * (mixed reset to originalHead to keep the workspace's own pending changes).
 */
export async function rollbackPreApprovalSubmit(input: {
	readonly baseMergeApplied: boolean;
	readonly baseUpdated: boolean;
	readonly cancelProposal: (proposalId: string) => Promise<void>;
	readonly createdCommit: string | null;
	readonly createdProposalId: string | null;
	readonly database: TsukaimaDatabase;
	readonly finalHead: string;
	readonly gitCli: GitCli;
	readonly hardenedArgs: readonly string[];
	readonly logger: Logger;
	readonly originalHead: string;
	readonly preMergeHead: string;
	readonly previousTaskBaseRef: string;
	readonly previousWorkspaceBaseRef: string;
	readonly sessionId: string;
	readonly taskId: string;
	readonly worktreePath: string;
}): Promise<void> {
	if (input.createdProposalId !== null) {
		await input.cancelProposal(input.createdProposalId).catch((err) => {
			input.logger.error("failed to cancel proposal after submission rollback", {
				error: err instanceof Error ? err.message : String(err),
				proposalId: input.createdProposalId,
				sessionId: input.sessionId,
			});
		});
	}
	if (input.baseUpdated) {
		try {
			updateRecordedBaseRef(input.database, {
				sessionId: input.sessionId,
				taskBaseRef: input.previousTaskBaseRef,
				taskId: input.taskId,
				workspaceBaseRef: input.previousWorkspaceBaseRef,
			});
		} catch (err) {
			input.logger.error("failed to restore recorded baseRef after submission rollback", {
				error: err instanceof Error ? err.message : String(err),
				sessionId: input.sessionId,
				taskId: input.taskId,
			});
		}
	}
	if (input.baseMergeApplied) {
		const undoneMerge = await undoWorktreeBaseMerge({
			expectedMergeHead: input.finalHead,
			gitCli: input.gitCli,
			hardenedArgs: input.hardenedArgs,
			preMergeHead: input.preMergeHead,
			worktreePath: input.worktreePath,
		}).catch(() => false);
		if (!undoneMerge) {
			input.logger.error("failed to undo base merge commit after proposal submission error", {
				finalHead: input.finalHead,
				preMergeHead: input.preMergeHead,
				sessionId: input.sessionId,
			});
			// Do not run a mixed reset if the merge commit could not be undone cleanly.
			return;
		}
	}
	if (input.createdCommit !== null) {
		const undone = await undoWorktreeCommit({
			expectedHead: input.createdCommit,
			gitCli: input.gitCli,
			hardenedArgs: input.hardenedArgs,
			resetTo: input.originalHead,
			worktreePath: input.worktreePath,
		}).catch(() => false);
		if (!undone) {
			input.logger.error("failed to undo worktree commit after proposal submission error", {
				createdCommit: input.createdCommit,
				preCommitHead: input.originalHead,
				sessionId: input.sessionId,
			});
		}
	}
}

export function updateRecordedBaseRef(
	database: TsukaimaDatabase,
	input: {
		readonly sessionId: string;
		readonly taskBaseRef: string;
		readonly taskId: string;
		readonly workspaceBaseRef: string;
	},
): void {
	database.transaction((tx) => {
		tx.update(codingTasks)
			.set({ baseRef: input.taskBaseRef, updatedAtMs: Date.now() })
			.where(eq(codingTasks.id, input.taskId))
			.run();
		tx.update(workspaceSessions)
			.set({ baseRef: input.workspaceBaseRef, updatedAtMs: Date.now() })
			.where(eq(workspaceSessions.id, input.sessionId))
			.run();
	});
}

/**
 * Cheap read-only probe for `admin.workspace.get`: resolves `targetBranch` (never `"HEAD"`) and
 * whether the live HEAD has moved past the workspace/proposal commits (one `rev-parse` +
 * `merge-base --is-ancestor`, no writes).
 */
export async function readWorkspaceBaseStatus<
	T extends {
		readonly id: string;
		readonly sourceRevision?: string | undefined;
		readonly status: string;
	},
>(input: {
	readonly baseRef: string;
	readonly proposals: readonly T[];
	readonly repositoryRoot: string;
	readonly worktreePath: string | null;
}): Promise<{
	readonly baseMoved?: boolean;
	readonly proposals: (T & { readonly baseMoved?: boolean })[];
	readonly targetBranch: string | null;
}> {
	if (input.repositoryRoot.length === 0) {
		return { proposals: [...input.proposals], targetBranch: null };
	}
	const gitCli = new GitCli({ repositoryPath: input.repositoryRoot });
	const targetBranch = await resolveTargetBranch(gitCli, input.repositoryRoot, input.baseRef).catch(
		() => null,
	);
	const safeDir = await safeDirectoryArgs(input.repositoryRoot).catch(() => []);
	const liveHeadRes = await gitCli
		.exec(["-C", input.repositoryRoot, ...safeDir, "rev-parse", "HEAD"], {
			env: HARDENED_GIT_ENV,
			timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
		})
		.catch(() => undefined);
	const liveHead = liveHeadRes?.exitCode === 0 ? liveHeadRes.stdout.trim() : "";
	if (!SAFE_COMMIT.test(liveHead)) {
		return { proposals: [...input.proposals], targetBranch };
	}

	let baseMoved: boolean | undefined;
	if (input.worktreePath !== null && input.worktreePath.length > 0) {
		const wtSafeDir = await safeDirectoryArgs(input.worktreePath).catch(() => []);
		const wtHeadRes = await gitCli
			.exec(["-C", input.worktreePath, ...wtSafeDir, "rev-parse", "HEAD"], {
				env: HARDENED_GIT_ENV,
				timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
			})
			.catch(() => undefined);
		const wtHead = wtHeadRes?.exitCode === 0 ? wtHeadRes.stdout.trim() : "";
		if (SAFE_COMMIT.test(wtHead)) {
			const ancestor = await isCommitAncestor(
				gitCli,
				input.worktreePath,
				wtSafeDir,
				liveHead,
				wtHead,
			).catch(() => undefined);
			if (ancestor !== undefined) {
				baseMoved = !ancestor;
			}
		}
	}

	const proposals = await Promise.all(
		input.proposals.map(async (proposal) => {
			if (proposal.status !== "pending_approval" && proposal.status !== "approved") {
				return proposal;
			}
			const src = proposal.sourceRevision;
			if (src === undefined || !SAFE_COMMIT.test(src)) return proposal;
			const ancestor = await isCommitAncestor(
				gitCli,
				input.repositoryRoot,
				safeDir,
				liveHead,
				src,
			).catch(() => undefined);
			return ancestor === undefined ? proposal : { ...proposal, baseMoved: !ancestor };
		}),
	);

	return {
		...(baseMoved === undefined ? {} : { baseMoved }),
		proposals,
		targetBranch,
	};
}
