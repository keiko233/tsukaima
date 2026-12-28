import { and, eq } from "drizzle-orm";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import {
	HARDENED_GIT_ENV,
	GitCli,
	assertSafeBaseRef,
	isWorktreeNodeModulesLink,
	safeDirectoryArgs,
	sha256Hex,
} from "@tsukaima/coding";
import {
	codingProposals,
	codingTasks,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import {
	WorkspaceProposalError,
	resolveHardenedGitArgs,
	resolveTargetBranch,
} from "./workspace-proposal-git.ts";

const MAX_FILE_BYTES = 128 * 1024;
const MAX_DIFF_CHECKSUM_BYTES = 1024 * 1024;
const MAX_FILES = 250;
const SAFE_COMMIT = /^[0-9a-f]{7,64}$/u;

export interface InspectWorkspaceGitProposalInput {
	readonly baseCommit?: string | null;
	readonly id: string;
	readonly sourceRevision: string;
}

export interface InspectWorkspaceGitInput {
	readonly baseRef?: string;
	readonly path?: string;
	readonly proposal?: InspectWorkspaceGitProposalInput;
	readonly repositoryRoot?: string;
	readonly worktree: string;
}

interface WorkspaceGitFileEntry {
	readonly additions?: number;
	readonly deletions?: number;
	readonly path: string;
	readonly status: string;
}

function inside(root: string, file: string): boolean {
	const path = relative(root, file);
	return path !== "" && !isAbsolute(path) && !path.split(sep).includes("..");
}

function isSafeRepoRelativePath(path: string): boolean {
	if (path.length === 0 || path.includes("\0") || isAbsolute(path)) return false;
	const segments = path.replaceAll("\\", "/").split("/");
	return !segments.some((segment) => segment === ".." || segment === ".git");
}

function createReadOnlyGit(repositoryPath: string): GitCli {
	return new GitCli({
		baseEnv: {
			...HARDENED_GIT_ENV,
			GIT_OPTIONAL_LOCKS: "0",
			PATH: process.env.PATH ?? "/usr/bin:/bin",
		},
		repositoryPath,
		timeoutMs: 5_000,
	});
}

async function readCodeFromWorktree(root: string, path: string) {
	const unavailable = { code: null, truncated: false };
	const target = resolve(root, path);
	if (!inside(root, target) || path.split("/").includes(".git")) return unavailable;
	const resolved = await realpath(target).catch(() => undefined);
	if (resolved !== target) return unavailable;
	const file = await open(
		target,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	).catch(() => undefined);
	if (file === undefined) return unavailable;
	try {
		if (
			process.platform === "linux" &&
			(await realpath(`/proc/self/fd/${file.fd}`).catch(() => undefined)) !== target
		) {
			return unavailable;
		}
		if (!(await file.stat()).isFile()) return unavailable;
		const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
		const content = buffer.subarray(0, Math.min(bytesRead, MAX_FILE_BYTES));
		if (content.includes(0)) return unavailable;
		return { code: content.toString("utf8"), truncated: bytesRead > MAX_FILE_BYTES };
	} finally {
		await file.close();
	}
}

async function readCodeFromGitObject(
	git: GitCli,
	hardenedArgs: readonly string[],
	revision: string,
	path: string,
) {
	const unavailable = { code: null, truncated: false };
	if (!isSafeRepoRelativePath(path) || !SAFE_COMMIT.test(revision)) return unavailable;
	const show = await git.exec([...hardenedArgs, "show", `${revision}:${path}`], {
		maxOutputBytes: MAX_FILE_BYTES + 1,
	});
	if (show.exitCode !== 0) return unavailable;
	if (show.stdout.includes("\0")) return unavailable;
	const truncated = show.stdoutTruncated || show.stdout.length > MAX_FILE_BYTES;
	return { code: show.stdout.slice(0, MAX_FILE_BYTES), truncated };
}

function parseNameStatusZ(output: string): { path: string; status: string }[] {
	const parts = output.split("\0");
	const entries: { path: string; status: string }[] = [];
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const code = parts[i] ?? "";
		const path = parts[i + 1] ?? "";
		if (code.length === 0 || path.length === 0) continue;
		entries.push({ path, status: `${code[0]} ` });
	}
	return entries;
}

/**
 * Safely count lines in an untracked regular non-binary file within `MAX_FILE_BYTES`.
 * Returns `undefined` for symlinks, directories, binary files, oversized files, or read errors.
 */
async function countUntrackedFileLines(root: string, path: string): Promise<number | undefined> {
	const target = resolve(root, path);
	if (!inside(root, target) || path.split("/").includes(".git")) return undefined;
	const resolved = await realpath(target).catch(() => undefined);
	if (resolved !== target) return undefined;
	const file = await open(
		target,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	).catch(() => undefined);
	if (file === undefined) return undefined;
	try {
		if (
			process.platform === "linux" &&
			(await realpath(`/proc/self/fd/${file.fd}`).catch(() => undefined)) !== target
		) {
			return undefined;
		}
		if (!(await file.stat()).isFile()) return undefined;
		const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
		if (bytesRead > MAX_FILE_BYTES) return undefined;
		const content = buffer.subarray(0, bytesRead);
		if (content.includes(0)) return undefined;
		if (bytesRead === 0) return 0;
		let lines = 0;
		for (let i = 0; i < content.length; i += 1) {
			if (content[i] === 0x0a) lines += 1;
		}
		if (content[content.length - 1] !== 0x0a) lines += 1;
		return lines;
	} finally {
		await file.close();
	}
}

function parseNumstatZ(
	output: string,
): Map<string, { additions: number; deletions: number } | null> {
	const map = new Map<string, { additions: number; deletions: number } | null>();
	for (const record of output.split("\0")) {
		if (record.length === 0) continue;
		const firstTab = record.indexOf("\t");
		if (firstTab < 0) continue;
		const secondTab = record.indexOf("\t", firstTab + 1);
		if (secondTab < 0) continue;
		const addedRaw = record.slice(0, firstTab);
		const deletedRaw = record.slice(firstTab + 1, secondTab);
		const path = record.slice(secondTab + 1);
		if (addedRaw === "-" || deletedRaw === "-") {
			// Binary file: omit counts instead of reporting 0.
			map.set(path, null);
			continue;
		}
		const additions = Number.parseInt(addedRaw, 10);
		const deletions = Number.parseInt(deletedRaw, 10);
		if (!Number.isFinite(additions) || !Number.isFinite(deletions)) {
			map.set(path, null);
			continue;
		}
		map.set(path, { additions, deletions });
	}
	return map;
}

async function resolveBaseCommitFromRef(input: {
	readonly baseRef: string | undefined;
	readonly git: GitCli;
	readonly repoGit: GitCli;
	readonly targetRevision: string;
}): Promise<string | null> {
	if (input.baseRef === undefined || input.baseRef.trim().length === 0) return null;
	let safeRef: string;
	try {
		safeRef = assertSafeBaseRef(input.baseRef);
	} catch {
		return null;
	}
	const repoSafeDir = await safeDirectoryArgs(input.repoGit.repositoryPath).catch(() => []);
	const wtSafeDir = await safeDirectoryArgs(input.git.repositoryPath).catch(() => []);
	const resolved = await input.repoGit.exec([
		...repoSafeDir,
		"rev-parse",
		"--verify",
		`${safeRef}^{commit}`,
	]);
	if (resolved.exitCode !== 0) return null;
	const refCommit = resolved.stdout.trim();
	if (!SAFE_COMMIT.test(refCommit)) return null;
	const mb = await input.git.exec([...wtSafeDir, "merge-base", refCommit, input.targetRevision]);
	if (mb.exitCode === 0) {
		const mergeBase = mb.stdout.trim();
		if (SAFE_COMMIT.test(mergeBase)) return mergeBase;
	}
	return refCommit;
}

function summarizeTotals(files: readonly WorkspaceGitFileEntry[]) {
	let additions = 0;
	let deletions = 0;
	for (const file of files) {
		if (file.additions !== undefined) additions += file.additions;
		if (file.deletions !== undefined) deletions += file.deletions;
	}
	return { additions, deletions, files: files.length };
}

function buildFileEntry(
	entry: { path: string; status: string },
	counts: { additions: number; deletions: number } | null | undefined,
): WorkspaceGitFileEntry {
	if (counts === null || counts === undefined) {
		return { path: entry.path, status: entry.status };
	}
	return {
		additions: counts.additions,
		deletions: counts.deletions,
		path: entry.path,
		status: entry.status,
	};
}

/**
 * Inspect a proposal strictly from git objects in `repositoryRoot`. Never reads the worktree,
 * so later edits in the worktree never alter what an approver sees for the proposal.
 */
async function inspectProposalObjects(input: {
	readonly baseRef: string | undefined;
	readonly path: string | undefined;
	readonly proposal: InspectWorkspaceGitProposalInput;
	readonly repositoryRoot: string;
}) {
	const repoRoot = await realpath(input.repositoryRoot).catch(() => undefined);
	if (repoRoot === undefined) return null;
	if (!SAFE_COMMIT.test(input.proposal.sourceRevision)) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_diff_failed",
			"Proposal source revision is invalid",
		);
	}
	const git = createReadOnlyGit(repoRoot);
	const hardenedArgs = await resolveHardenedGitArgs(git, repoRoot);
	const targetBranch = await resolveTargetBranch(git, repoRoot, input.baseRef);

	const exists = await git.exec([
		...hardenedArgs,
		"cat-file",
		"-e",
		`${input.proposal.sourceRevision}^{commit}`,
	]);
	if (exists.exitCode !== 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_diff_failed",
			"Proposal source revision is unavailable in repository",
		);
	}

	let baseCommit: string | null = null;
	if (input.proposal.baseCommit && SAFE_COMMIT.test(input.proposal.baseCommit)) {
		baseCommit = input.proposal.baseCommit;
	} else {
		baseCommit = await resolveBaseCommitFromRef({
			baseRef: input.baseRef,
			git,
			repoGit: git,
			targetRevision: input.proposal.sourceRevision,
		});
	}
	if (baseCommit === null) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_diff_failed",
			"Unable to resolve base commit for proposal",
		);
	}
	const range = `${baseCommit}..${input.proposal.sourceRevision}`;
	const [nameStatusRes, numstatRes, fullDiffRes] = await Promise.all([
		git.exec(
			[
				...hardenedArgs,
				"--literal-pathspecs",
				"diff",
				"--name-status",
				"-z",
				"--no-renames",
				"--no-ext-diff",
				"--no-textconv",
				range,
			],
			{ maxOutputBytes: 4 * 1024 * 1024 },
		),
		git.exec(
			[
				...hardenedArgs,
				"--literal-pathspecs",
				"diff",
				"--numstat",
				"-z",
				"--no-renames",
				"--no-ext-diff",
				"--no-textconv",
				range,
			],
			{ maxOutputBytes: 4 * 1024 * 1024 },
		),
		git.exec(
			[
				...hardenedArgs,
				"--literal-pathspecs",
				"diff",
				"--binary",
				"--no-color",
				"--no-ext-diff",
				"--no-textconv",
				range,
			],
			{ maxOutputBytes: MAX_DIFF_CHECKSUM_BYTES },
		),
	]);
	if (nameStatusRes.exitCode !== 0 || numstatRes.exitCode !== 0 || fullDiffRes.exitCode !== 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_diff_failed",
			"Unable to read proposal Git diff",
		);
	}
	const rawFiles = parseNameStatusZ(nameStatusRes.stdout);
	const stats = parseNumstatZ(numstatRes.stdout);
	const allFiles: WorkspaceGitFileEntry[] = rawFiles.map((entry) =>
		buildFileEntry(entry, stats.get(entry.path)),
	);
	const files = allFiles.slice(0, MAX_FILES);
	const truncated = nameStatusRes.stdoutTruncated || rawFiles.length > MAX_FILES;
	const totals = summarizeTotals(allFiles);
	const diffChecksum = fullDiffRes.stdoutTruncated ? undefined : sha256Hex(fullDiffRes.stdout);

	const basePayload = {
		baseCommit,
		...(diffChecksum === undefined ? {} : { diffChecksum }),
		files,
		proposalId: input.proposal.id,
		sourceRevision: input.proposal.sourceRevision,
		targetBranch,
		totals,
		truncated,
	};

	if (input.path === undefined || !files.some((file) => file.path === input.path)) {
		return { ...basePayload, file: null };
	}
	const activeEntry = files.find((file) => file.path === input.path)!;
	const [patch, source] = await Promise.all([
		git.exec(
			[
				...hardenedArgs,
				"--literal-pathspecs",
				"diff",
				"--no-ext-diff",
				"--no-textconv",
				"--no-color",
				range,
				"--",
				input.path,
			],
			{ maxOutputBytes: MAX_FILE_BYTES + 1 },
		),
		activeEntry.status.trim() === "D"
			? Promise.resolve({ code: null, truncated: false })
			: readCodeFromGitObject(git, hardenedArgs, input.proposal.sourceRevision, input.path),
	]);
	if (patch.exitCode !== 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_diff_failed",
			"Unable to read proposal file Git diff",
		);
	}
	return {
		...basePayload,
		file: {
			code: source.code,
			diff: patch.stdout.slice(0, MAX_FILE_BYTES),
			truncated: source.truncated || patch.stdoutTruncated || patch.stdout.length > MAX_FILE_BYTES,
		},
	};
}

/**
 * Inspect workspace git changes against the task's merge-base with `baseRef` (including committed,
 * staged, unstaged, and untracked changes), or — when `proposal` is provided — inspect exactly
 * that proposal's `baseCommit..sourceRevision` from git objects instead of the worktree.
 */
export async function inspectWorkspaceGit(
	worktreeOrInput: string | InspectWorkspaceGitInput,
	pathArg?: string,
) {
	const input: InspectWorkspaceGitInput =
		typeof worktreeOrInput === "string"
			? { worktree: worktreeOrInput, ...(pathArg === undefined ? {} : { path: pathArg }) }
			: worktreeOrInput;

	if (input.proposal !== undefined) {
		const repoRoot = input.repositoryRoot ?? input.worktree;
		return inspectProposalObjects({
			baseRef: input.baseRef,
			path: input.path,
			proposal: input.proposal,
			repositoryRoot: repoRoot,
		});
	}

	const root = await realpath(input.worktree).catch(() => undefined);
	if (root === undefined) return null;
	const git = createReadOnlyGit(root);
	const repoRoot = input.repositoryRoot
		? await realpath(input.repositoryRoot).catch(() => input.repositoryRoot!)
		: undefined;
	const repoGit = repoRoot ? createReadOnlyGit(repoRoot) : git;
	const hardenedArgs = await resolveHardenedGitArgs(git, root);
	const targetBranch = await resolveTargetBranch(repoGit, repoRoot ?? root, input.baseRef);

	const headRes = await git.exec([...hardenedArgs, "rev-parse", "HEAD"]);
	const headCommit = headRes.exitCode === 0 ? headRes.stdout.trim() : "";
	const baseCommit =
		input.baseRef !== undefined && SAFE_COMMIT.test(headCommit)
			? await resolveBaseCommitFromRef({
					baseRef: input.baseRef,
					git,
					repoGit,
					targetRevision: headCommit,
				})
			: null;
	const diffTarget = baseCommit ?? "HEAD";

	const [nameStatusRes, numstatRes, untrackedRes, fullDiffRes] = await Promise.all([
		git.exec(
			[
				...hardenedArgs,
				"--literal-pathspecs",
				"diff",
				"--name-status",
				"-z",
				"--no-renames",
				"--no-ext-diff",
				"--no-textconv",
				diffTarget,
			],
			{ maxOutputBytes: 4 * 1024 * 1024 },
		),
		git.exec(
			[
				...hardenedArgs,
				"--literal-pathspecs",
				"diff",
				"--numstat",
				"-z",
				"--no-renames",
				"--no-ext-diff",
				"--no-textconv",
				diffTarget,
			],
			{ maxOutputBytes: 4 * 1024 * 1024 },
		),
		git.exec(
			[...hardenedArgs, "--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z"],
			{ maxOutputBytes: 4 * 1024 * 1024 },
		),
		git.exec(
			[
				...hardenedArgs,
				"--literal-pathspecs",
				"diff",
				"--binary",
				"--no-color",
				"--no-ext-diff",
				"--no-textconv",
				diffTarget,
			],
			{ maxOutputBytes: MAX_DIFF_CHECKSUM_BYTES },
		),
	]);
	if (nameStatusRes.exitCode !== 0 || numstatRes.exitCode !== 0 || untrackedRes.exitCode !== 0) {
		throw new Error("Unable to read workspace Git status");
	}
	const tracked = parseNameStatusZ(nameStatusRes.stdout);
	const stats = parseNumstatZ(numstatRes.stdout);
	const allEntries: WorkspaceGitFileEntry[] = tracked.map((entry) =>
		buildFileEntry(entry, stats.get(entry.path)),
	);
	const seen = new Set(allEntries.map((entry) => entry.path));
	for (const rawPath of untrackedRes.stdout.split("\0")) {
		if (rawPath.length === 0 || seen.has(rawPath)) continue;
		if (
			repoRoot !== undefined &&
			rawPath === "node_modules" &&
			(await isWorktreeNodeModulesLink(root, repoRoot))
		) {
			continue;
		}
		// Entries past the returned page are not read: an unignored build directory can hold thousands.
		const lines =
			allEntries.length < MAX_FILES ? await countUntrackedFileLines(root, rawPath) : undefined;
		allEntries.push(
			lines === undefined
				? { path: rawPath, status: "??" }
				: { additions: lines, deletions: 0, path: rawPath, status: "??" },
		);
	}
	const files = allEntries.slice(0, MAX_FILES);
	const truncated =
		nameStatusRes.stdoutTruncated || untrackedRes.stdoutTruncated || allEntries.length > MAX_FILES;
	const totals = summarizeTotals(allEntries);
	const diffChecksum =
		fullDiffRes.exitCode === 0 && !fullDiffRes.stdoutTruncated
			? sha256Hex(fullDiffRes.stdout)
			: undefined;

	const basePayload = {
		...(baseCommit === null ? {} : { baseCommit }),
		...(diffChecksum === undefined ? {} : { diffChecksum }),
		files,
		...(SAFE_COMMIT.test(headCommit) ? { sourceRevision: headCommit } : {}),
		targetBranch,
		totals,
		truncated,
	};

	if (input.path === undefined || !files.some((file) => file.path === input.path)) {
		return { ...basePayload, file: null };
	}
	const activeEntry = files.find((file) => file.path === input.path)!;
	const isUntracked = activeEntry.status.trim() === "??";
	const [patch, source] = await Promise.all([
		isUntracked
			? Promise.resolve({ exitCode: 0, stdout: "", stdoutTruncated: false })
			: git.exec(
					[
						...hardenedArgs,
						"--literal-pathspecs",
						"diff",
						"--no-ext-diff",
						"--no-textconv",
						"--no-color",
						diffTarget,
						"--",
						input.path,
					],
					{ maxOutputBytes: MAX_FILE_BYTES + 1 },
				),
		activeEntry.status.trim() === "D"
			? Promise.resolve({ code: null, truncated: false })
			: readCodeFromWorktree(root, input.path),
	]);
	if (patch.exitCode !== 0) throw new Error("Unable to read workspace Git diff");
	return {
		...basePayload,
		file: {
			code: source.code,
			diff: patch.stdout.slice(0, MAX_FILE_BYTES),
			truncated: source.truncated || patch.stdoutTruncated || patch.stdout.length > MAX_FILE_BYTES,
		},
	};
}

/**
 * Look up a coding workspace session (and optional proposal owned by that session's task) and
 * inspect git changes against the task's base, or strictly that proposal's git objects.
 */
export async function inspectWorkspaceSessionGit(input: {
	readonly database: TsukaimaDatabase;
	readonly defaultRepositoryRoot: string;
	readonly path?: string | undefined;
	readonly proposalId?: string | undefined;
	readonly sessionId: string;
}) {
	const { database, path, proposalId, sessionId } = input;
	const [row] = await database
		.select({
			baseRef: codingTasks.baseRef,
			repositoryRoot: workspaceSessions.repositoryRoot,
			taskId: codingTasks.id,
			workspaceBaseRef: workspaceSessions.baseRef,
			workspaceKind: workspaceSessions.workspaceKind,
			worktree: codingTasks.worktreePath,
		})
		.from(workspaceSessions)
		.leftJoin(codingTasks, eq(codingTasks.id, workspaceSessions.taskId))
		.where(eq(workspaceSessions.id, sessionId))
		.limit(1);
	if (row === undefined || row.workspaceKind !== "coding") {
		if (proposalId !== undefined) {
			throw new WorkspaceProposalError(
				"NOT_FOUND",
				"proposal_not_found",
				"Proposal does not belong to this workspace session",
			);
		}
		return null;
	}
	const repositoryRoot = row.repositoryRoot || input.defaultRepositoryRoot;
	const baseRef = row.baseRef ?? row.workspaceBaseRef;
	if (proposalId !== undefined) {
		if (row.taskId === null) {
			throw new WorkspaceProposalError(
				"NOT_FOUND",
				"proposal_not_found",
				"Proposal does not belong to this workspace session",
			);
		}
		const [proposalRow] = await database
			.select({
				evidenceJson: codingProposals.evidenceJson,
				id: codingProposals.id,
				sourceRevision: codingProposals.sourceRevision,
				taskId: codingProposals.taskId,
			})
			.from(codingProposals)
			.where(and(eq(codingProposals.id, proposalId), eq(codingProposals.taskId, row.taskId)))
			.limit(1);
		if (proposalRow === undefined) {
			throw new WorkspaceProposalError(
				"NOT_FOUND",
				"proposal_not_found",
				"Proposal does not belong to this workspace session",
			);
		}
		let baseCommit: string | null = null;
		if (proposalRow.evidenceJson !== null) {
			try {
				const parsed = JSON.parse(proposalRow.evidenceJson) as { baseCommit?: unknown };
				if (typeof parsed.baseCommit === "string" && parsed.baseCommit.length > 0) {
					baseCommit = parsed.baseCommit;
				}
			} catch {
				baseCommit = null;
			}
		}
		return inspectWorkspaceGit({
			baseRef,
			...(path === undefined ? {} : { path }),
			proposal: {
				baseCommit,
				id: proposalRow.id,
				sourceRevision: proposalRow.sourceRevision,
			},
			repositoryRoot,
			worktree: row.worktree ?? repositoryRoot,
		});
	}
	return row.worktree
		? inspectWorkspaceGit({
				baseRef,
				...(path === undefined ? {} : { path }),
				repositoryRoot,
				worktree: row.worktree,
			})
		: null;
}
