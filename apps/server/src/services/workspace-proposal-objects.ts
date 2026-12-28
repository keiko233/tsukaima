import { basename, posix } from "node:path";
import {
	HARDENED_GIT_ENV,
	findForbiddenSensitivePathRule,
	scanSensitiveContent,
	type GitCli,
} from "@tsukaima/coding";
import {
	PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	WorkspaceProposalError,
} from "./workspace-proposal-error.ts";

const MAX_OBJECT_SCAN_BYTES = 2 * 1024 * 1024;
const SAFE_SHA = /^[0-9a-f]{7,64}$/u;

interface RawDiffEntry {
	readonly newMode: string;
	readonly newSha: string;
	readonly oldMode: string;
	readonly path: string;
	readonly status: string;
}

function parseRawDiffZ(output: string): RawDiffEntry[] {
	const parts = output.split("\0");
	const entries: RawDiffEntry[] = [];
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const meta = parts[i] ?? "";
		const path = parts[i + 1] ?? "";
		if (!meta.startsWith(":") || path.length === 0) continue;
		const fields = meta.slice(1).split(" ");
		if (fields.length < 5) continue;
		entries.push({
			newMode: fields[1]!,
			newSha: fields[3]!,
			oldMode: fields[0]!,
			path,
			status: fields[4]!,
		});
	}
	return entries;
}

function isSymlinkTargetEscapingRepo(linkPath: string, rawTarget: string): boolean {
	if (rawTarget.length === 0 || rawTarget.includes("\0")) return true;
	const normalizedTarget = rawTarget.replaceAll("\\", "/");
	if (posix.isAbsolute(normalizedTarget)) return true;
	const baseDir = posix.dirname(linkPath.replaceAll("\\", "/"));
	const joined = posix.join(baseDir, normalizedTarget);
	return joined === ".." || joined.startsWith("../") || posix.isAbsolute(joined);
}

function resolvedRepoRelativeTarget(linkPath: string, rawTarget: string): string {
	const baseDir = posix.dirname(linkPath.replaceAll("\\", "/"));
	return posix.join(baseDir, rawTarget.replaceAll("\\", "/"));
}

async function readBlobSize(
	gitCli: GitCli,
	worktreePath: string,
	hardenedArgs: readonly string[],
	sha: string,
): Promise<number | null> {
	if (!SAFE_SHA.test(sha)) return null;
	const res = await gitCli.exec(["-C", worktreePath, ...hardenedArgs, "cat-file", "-s", sha], {
		env: HARDENED_GIT_ENV,
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	if (res.exitCode !== 0) return null;
	const size = Number.parseInt(res.stdout.trim(), 10);
	return Number.isFinite(size) && size >= 0 ? size : null;
}

function unreadableObject(path: string): WorkspaceProposalError {
	return new WorkspaceProposalError(
		"CONFLICT",
		"proposal_diff_failed",
		`Cannot read committed file "${path}"`,
	);
}

/**
 * Validate every committed change in `baseCommit..worktreeHead` directly from git objects.
 * Enforces submodule, symlink-escape, forbidden-file, and secret-content policies even when
 * the agent committed changes directly before submit, approve, or merge.
 */
export async function validateCommittedRangeObjects(input: {
	readonly baseCommit: string;
	readonly gitCli: GitCli;
	readonly hardenedArgs: readonly string[];
	readonly worktreeHead: string;
	readonly worktreePath: string;
}): Promise<void> {
	const raw = await input.gitCli.exec(
		[
			"-C",
			input.worktreePath,
			...input.hardenedArgs,
			"--literal-pathspecs",
			"diff",
			"--raw",
			"-z",
			"--no-renames",
			"--no-ext-diff",
			"--no-textconv",
			`${input.baseCommit}..${input.worktreeHead}`,
		],
		{
			env: HARDENED_GIT_ENV,
			maxOutputBytes: 4 * 1024 * 1024,
			timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
		},
	);
	if (raw.exitCode !== 0 || raw.stdoutTruncated) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_diff_failed",
			"Failed to inspect committed proposal objects",
		);
	}
	if (raw.stdout.length > 0 && !raw.stdout.endsWith("\0")) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_diff_failed",
			"Committed proposal object listing was incomplete",
		);
	}

	const entries = parseRawDiffZ(raw.stdout);
	for (const entry of entries) {
		const isDeleted = entry.status.startsWith("D") || entry.newMode === "000000";
		if (entry.newMode === "160000") {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_submodule_forbidden",
				`Committed submodule entry "${entry.path}" cannot be submitted`,
			);
		}
		if (isDeleted) continue;
		if (basename(entry.path) === ".gitmodules") {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_submodule_forbidden",
				`Submodule entry "${entry.path}" cannot be submitted`,
			);
		}

		const pathRule = findForbiddenSensitivePathRule(entry.path, { includeRuntimeDataDirs: true });
		if (pathRule !== null) {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_forbidden_file",
				`Committed path "${entry.path}" is forbidden by repository privacy policy (${pathRule})`,
			);
		}

		if (entry.newMode === "120000") {
			if (!SAFE_SHA.test(entry.newSha)) {
				throw new WorkspaceProposalError(
					"CONFLICT",
					"proposal_diff_failed",
					`Cannot inspect symlink target for "${entry.path}"`,
				);
			}
			const blob = await input.gitCli.exec(
				["-C", input.worktreePath, ...input.hardenedArgs, "cat-file", "blob", entry.newSha],
				{
					env: HARDENED_GIT_ENV,
					maxOutputBytes: 16 * 1024,
					timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
				},
			);
			if (blob.exitCode !== 0 || blob.stdoutTruncated) {
				throw new WorkspaceProposalError(
					"CONFLICT",
					"proposal_diff_failed",
					`Cannot read symlink target blob for "${entry.path}"`,
				);
			}
			const target = blob.stdout;
			if (isSymlinkTargetEscapingRepo(entry.path, target)) {
				throw new WorkspaceProposalError(
					"BAD_REQUEST",
					"proposal_symlink_escape",
					`Committed symlink "${entry.path}" points outside the repository`,
				);
			}
			const resolvedRel = resolvedRepoRelativeTarget(entry.path, target);
			const targetRule = findForbiddenSensitivePathRule(resolvedRel, {
				includeRuntimeDataDirs: true,
			});
			if (targetRule !== null) {
				throw new WorkspaceProposalError(
					"BAD_REQUEST",
					"proposal_forbidden_file",
					`Committed symlink "${entry.path}" targets a forbidden path (${targetRule})`,
				);
			}
			continue;
		}

		if (entry.newMode !== "100644" && entry.newMode !== "100755") {
			continue;
		}
		const size = await readBlobSize(
			input.gitCli,
			input.worktreePath,
			input.hardenedArgs,
			entry.newSha,
		);
		if (size === null) {
			throw unreadableObject(entry.path);
		}
		if (size > MAX_OBJECT_SCAN_BYTES) {
			continue;
		}
		const blob = await input.gitCli.exec(
			["-C", input.worktreePath, ...input.hardenedArgs, "cat-file", "blob", entry.newSha],
			{
				env: HARDENED_GIT_ENV,
				maxOutputBytes: MAX_OBJECT_SCAN_BYTES,
				timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
			},
		);
		if (blob.exitCode !== 0) {
			throw unreadableObject(entry.path);
		}
		if (blob.stdout.includes("\0")) {
			continue;
		}
		const findings = scanSensitiveContent(entry.path.replaceAll("\\", "/"), blob.stdout);
		if (findings.length > 0) {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_forbidden_file",
				`Committed file "${entry.path}" violates repository secret policy (${findings[0]!.rule})`,
			);
		}
	}
}
