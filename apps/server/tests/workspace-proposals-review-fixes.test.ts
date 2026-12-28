import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DomainCodingStore,
	GitCli,
	HARDENED_GIT_ENV,
	HardenedGitConfigError,
	WorktreeManager,
	buildHardenedGitArgs,
	type ApprovalRequestInput,
	type GitCommandResult,
} from "@tsukaima/coding";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { createLogger } from "../src/logging.ts";
import { writeGitIdentity } from "../src/services/git-identity.ts";
import { inspectWorkspaceGit } from "../src/services/workspace-git.ts";
import { WorkspaceProposalError } from "../src/services/workspace-proposal-git.ts";
import { executeProposalMerge } from "../src/services/workspace-proposal-merge.ts";
import { WorkspaceProposalService } from "../src/services/workspace-proposals.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
	);
});

function git(cwd: string, args: readonly string[]): string {
	return execFileSync(
		"git",
		["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args],
		{ cwd, encoding: "utf8" },
	).trim();
}

async function expectReason(
	promise: Promise<unknown>,
	reasonCode: WorkspaceProposalError["reasonCode"],
) {
	try {
		await promise;
		throw new Error(`Expected WorkspaceProposalError(${reasonCode}), but resolved`);
	} catch (error) {
		expect(error).toBeInstanceOf(WorkspaceProposalError);
		expect((error as WorkspaceProposalError).reasonCode).toBe(reasonCode);
	}
}

async function createFixture(options: { readonly allowlist?: readonly string[] } = {}) {
	const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-pr465-fixes-"));
	directories.push(root);
	const repoPath = join(root, "repo");
	const worktreeRoot = join(root, "worktrees");
	await fs.mkdir(join(repoPath, "src"), { recursive: true });
	await fs.writeFile(join(repoPath, "src", "app.ts"), "export const v = 1;\n");
	git(repoPath, ["init", "-b", "main"]);
	git(repoPath, ["add", "."]);
	git(repoPath, ["commit", "-m", "initial"]);
	const baseSha = git(repoPath, ["rev-parse", "HEAD"]);

	const database: TsukaimaDatabase = await openDomainDatabase(join(root, "domain.sqlite"));
	migrateDomainDatabase(database);
	await writeGitIdentity(database, {
		email: "synthetic-bot@example.test",
		name: "Synthetic Bot",
	});
	const coding = new DomainCodingStore(() => database);
	const task = await coding.createTask({
		baseRef: baseSha,
		constraints: {
			allowedCommands: ["bun", "git"],
			maxOutputBytes: 64 * 1024,
			pathAllowlist: options.allowlist ?? ["."],
			timeoutMs: 60_000,
		},
		goal: "Verify review fixes",
		mode: "maintenance",
		sourceConversationId: "webui-admin",
	});
	const worktrees = new WorktreeManager({
		pathAllowlist: task.constraints.pathAllowlist,
		repositoryPath: repoPath,
		worktreeRoot,
	});
	const wt = await worktrees.create(task.id, baseSha);
	await coding.updateTask(task.id, { status: "in_progress", worktreePath: wt.path });

	const nowMs = Date.now();
	const now = new Date(nowMs).toISOString();
	const sessionId = "ws-fix-1";
	await database.insert(chatObjects).values({
		createdAt: now,
		id: "chat-fix-1",
		kind: "workspace",
		title: "Fix workspace",
		updatedAt: now,
	});
	await database.insert(conversations).values({
		chatObjectId: "chat-fix-1",
		createdAt: now,
		durableConversationId: "durable-fix-1",
		id: sessionId,
		isReceiving: 1,
		kind: "workspace",
		title: "Fix workspace",
		updatedAt: now,
	});
	await database.insert(workspaceSessions).values({
		baseRef: baseSha,
		chatObjectId: "chat-fix-1",
		createdAtMs: nowMs,
		goal: "Verify review fixes",
		id: sessionId,
		mode: "maintenance",
		repositoryRoot: repoPath,
		tagsJson: "[]",
		taskId: task.id,
		updatedAtMs: nowMs,
		workspaceKind: "coding",
	});

	const service = new WorkspaceProposalService({
		coding,
		database: () => database,
		logger: createLogger({ level: "error" }),
		repositoryRoot: repoPath,
	});

	return {
		baseSha,
		coding,
		database,
		repoPath,
		root,
		service,
		sessionId,
		task,
		worktreePath: wt.path,
	};
}

function fakeResult(overrides: Partial<GitCommandResult>): GitCommandResult {
	return {
		args: [],
		cwd: "/tmp",
		durationMs: 1,
		exitCode: 0,
		signal: null,
		stderr: "",
		stderrTruncated: false,
		stdout: "",
		stdoutTruncated: false,
		timedOut: false,
		...overrides,
	};
}

describe("PR #465 review fixes (R1-R8)", () => {
	test("R1: refuses filter, diff textconv/command, and merge driver keys containing '='", async () => {
		const fx = await createFixture();
		try {
			const marker = join(fx.root, "pwned.marker");
			const evil = join(fx.root, "evil.sh");
			await fs.writeFile(evil, `#!/bin/sh\ntouch "${marker}"\ncat\n`);
			await fs.chmod(evil, 0o755);

			const cases: readonly [string, string][] = [
				["filter.a=b.clean", evil],
				["diff.a=b.textconv", evil],
				["diff.a=b.command", evil],
				["merge.a=b.driver", evil],
			];
			const cli = new GitCli({ repositoryPath: fx.repoPath });
			for (const [key, value] of cases) {
				git(fx.repoPath, ["config", key, value]);
				await expect(buildHardenedGitArgs(cli, fx.worktreePath)).rejects.toThrow(
					HardenedGitConfigError,
				);
				if (key === "filter.a=b.clean") {
					await fs.writeFile(join(fx.worktreePath, ".gitattributes"), "*.ts filter=a=b\n");
					await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 2;\n");
					await expectReason(
						fx.service.submit({ sessionId: fx.sessionId }),
						"worktree_unavailable",
					);
				}
				git(fx.repoPath, ["config", "--unset", key]);
			}
			expect(
				await fs.access(marker).then(
					() => true,
					() => false,
				),
			).toBe(false);
		} finally {
			fx.database.$client.close();
		}
	});

	test("R2: buildHardenedGitArgs fails closed on config error, truncation, or missing NUL", async () => {
		const fx = await createFixture();
		try {
			const failingCli = {
				exec: async () => fakeResult({ exitCode: 128, stderr: "config error" }),
				repositoryPath: fx.repoPath,
			} as unknown as GitCli;
			await expect(buildHardenedGitArgs(failingCli, fx.worktreePath)).rejects.toThrow(
				HardenedGitConfigError,
			);

			const truncatedCli = {
				exec: async () =>
					fakeResult({ exitCode: 0, stdout: "core.bare=false\0", stdoutTruncated: true }),
				repositoryPath: fx.repoPath,
			} as unknown as GitCli;
			await expect(buildHardenedGitArgs(truncatedCli, fx.worktreePath)).rejects.toThrow(
				HardenedGitConfigError,
			);

			const incompleteCli = {
				exec: async () => fakeResult({ exitCode: 0, stdout: "core.bare=false" }),
				repositoryPath: fx.repoPath,
			} as unknown as GitCli;
			await expect(buildHardenedGitArgs(incompleteCli, fx.worktreePath)).rejects.toThrow(
				HardenedGitConfigError,
			);
		} finally {
			fx.database.$client.close();
		}
	});

	test("R3: includes command-scoped safe.directory and works under GIT_TEST_ASSUME_DIFFERENT_OWNER=1", async () => {
		const fx = await createFixture();
		try {
			const linkPath = join(fx.root, "repo-link");
			await fs.symlink(fx.repoPath, linkPath);
			const cli = new GitCli({ repositoryPath: linkPath });
			const args = await buildHardenedGitArgs(cli, linkPath);
			expect(args).toContain(`safe.directory=${linkPath}`);
			expect(args).toContain(`safe.directory=${await fs.realpath(fx.repoPath)}`);

			const status = await cli.exec([...args, "status", "--porcelain"], {
				env: { ...HARDENED_GIT_ENV, GIT_TEST_ASSUME_DIFFERENT_OWNER: "1" },
			});
			expect(status.exitCode).toBe(0);
		} finally {
			fx.database.$client.close();
		}
	});

	test("R4: validates committed git objects (secret, .env, submodule, escaping symlink) even with clean worktree", async () => {
		const fx = await createFixture();
		try {
			// 1. Committed .env
			await fs.writeFile(join(fx.worktreePath, ".env"), "LOG_LEVEL=info\n");
			git(fx.worktreePath, ["add", ".env"]);
			git(fx.worktreePath, ["commit", "-m", "commit env"]);
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "proposal_forbidden_file");
			git(fx.worktreePath, ["reset", "--hard", fx.baseSha]);

			// 2. Committed secret token
			const fakeToken = ["ghp_", "B".repeat(38)].join("");
			await fs.writeFile(
				join(fx.worktreePath, "src", "leak.ts"),
				`export const t = "${fakeToken}";\n`,
			);
			git(fx.worktreePath, ["add", "src/leak.ts"]);
			git(fx.worktreePath, ["commit", "-m", "commit leak"]);
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "proposal_forbidden_file");
			git(fx.worktreePath, ["reset", "--hard", fx.baseSha]);

			// 3. Committed .gitmodules
			await fs.writeFile(join(fx.worktreePath, ".gitmodules"), '[submodule "x"]\n\tpath = x\n');
			git(fx.worktreePath, ["add", ".gitmodules"]);
			git(fx.worktreePath, ["commit", "-m", "commit gitmodules"]);
			await expectReason(
				fx.service.submit({ sessionId: fx.sessionId }),
				"proposal_submodule_forbidden",
			);
			git(fx.worktreePath, ["reset", "--hard", fx.baseSha]);

			// 4. Committed escaping symlink
			await fs.symlink("../../outside.txt", join(fx.worktreePath, "src", "escape"));
			git(fx.worktreePath, ["add", "src/escape"]);
			git(fx.worktreePath, ["commit", "-m", "commit escaping symlink"]);
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "proposal_symlink_escape");
			git(fx.worktreePath, ["reset", "--hard", fx.baseSha]);

			// 5. Committed symlink targeting forbidden file (.env)
			await fs.symlink("../.env", join(fx.worktreePath, "src", "env-link"));
			git(fx.worktreePath, ["add", "src/env-link"]);
			git(fx.worktreePath, ["commit", "-m", "commit env symlink"]);
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "proposal_forbidden_file");
			git(fx.worktreePath, ["reset", "--hard", fx.baseSha]);

			// 6. Mixed: pre-committed forbidden file + pending allowlisted edit -> submit rolls back its commit.
			await fs.writeFile(join(fx.worktreePath, ".env"), "LOG_LEVEL=debug\n");
			git(fx.worktreePath, ["add", ".env"]);
			git(fx.worktreePath, ["commit", "-m", "pre-committed env"]);
			const preSubmitHead = git(fx.worktreePath, ["rev-parse", "HEAD"]);
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 99;\n");
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "proposal_forbidden_file");
			expect(git(fx.worktreePath, ["rev-parse", "HEAD"])).toBe(preSubmitHead);
		} finally {
			fx.database.$client.close();
		}
	});

	test("R5: cancels proposal and undoes commit before approval exists; keeps both after approval exists", async () => {
		// Case 1: failure BEFORE approval row is created (coding.create throws)
		const fx1 = await createFixture();
		try {
			await fs.writeFile(join(fx1.worktreePath, "src", "app.ts"), "export const v = 2;\n");
			const failBeforeApproval = {
				approve: (id: string, by: string, note?: string) => fx1.coding.approve(id, by, note),
				create: async (_input: ApprovalRequestInput) => {
					throw new Error("simulated approval create failure");
				},
				createProposal: (input: Parameters<typeof fx1.coding.createProposal>[0]) =>
					fx1.coding.createProposal(input),
				getProposal: (id: string) => fx1.coding.getProposal(id),
				getTask: (id: string) => fx1.coding.getTask(id),
				listApprovals: (opts?: { readonly taskId?: string }) => fx1.coding.listApprovals(opts),
				listProposals: (taskId?: string) => fx1.coding.listProposals(taskId),
				reject: (id: string, by: string, note?: string) => fx1.coding.reject(id, by, note),
				transitionProposal: (id: string, to: Parameters<typeof fx1.coding.transitionProposal>[1]) =>
					fx1.coding.transitionProposal(id, to),
				updateTask: (id: string, patch: Parameters<typeof fx1.coding.updateTask>[1]) =>
					fx1.coding.updateTask(id, patch),
			};
			const svc1 = new WorkspaceProposalService({
				coding: failBeforeApproval,
				database: () => fx1.database,
				logger: createLogger({ level: "error" }),
				repositoryRoot: fx1.repoPath,
			});
			await expect(svc1.submit({ sessionId: fx1.sessionId })).rejects.toThrow(
				"simulated approval create failure",
			);
			expect(git(fx1.worktreePath, ["rev-parse", "HEAD"])).toBe(fx1.baseSha);
			const proposals1 = await fx1.coding.listProposals(fx1.task.id);
			expect(proposals1).toHaveLength(1);
			expect(proposals1[0]?.status).toBe("cancelled");
		} finally {
			fx1.database.$client.close();
		}

		// Case 2: failure AFTER approval row exists (updateTask throws)
		const fx2 = await createFixture();
		try {
			await fs.writeFile(join(fx2.worktreePath, "src", "app.ts"), "export const v = 3;\n");
			const failAfterApproval = {
				approve: (id: string, by: string, note?: string) => fx2.coding.approve(id, by, note),
				create: (input: ApprovalRequestInput) => fx2.coding.create(input),
				createProposal: (input: Parameters<typeof fx2.coding.createProposal>[0]) =>
					fx2.coding.createProposal(input),
				getProposal: (id: string) => fx2.coding.getProposal(id),
				getTask: (id: string) => fx2.coding.getTask(id),
				listApprovals: (opts?: { readonly taskId?: string }) => fx2.coding.listApprovals(opts),
				listProposals: (taskId?: string) => fx2.coding.listProposals(taskId),
				reject: (id: string, by: string, note?: string) => fx2.coding.reject(id, by, note),
				transitionProposal: (id: string, to: Parameters<typeof fx2.coding.transitionProposal>[1]) =>
					fx2.coding.transitionProposal(id, to),
				updateTask: async () => {
					throw new Error("simulated post-approval updateTask failure");
				},
			};
			const svc2 = new WorkspaceProposalService({
				coding: failAfterApproval,
				database: () => fx2.database,
				logger: createLogger({ level: "error" }),
				repositoryRoot: fx2.repoPath,
			});
			const record = await svc2.submit({ sessionId: fx2.sessionId });
			expect(record.status).toBe("pending_approval");
			expect(git(fx2.worktreePath, ["rev-parse", "HEAD"])).toBe(record.sourceRevision);
			expect((await fx2.coding.getProposal(record.id))?.status).toBe("pending_approval");
		} finally {
			fx2.database.$client.close();
		}
	});

	test("R6: merge catch marks failed when checkout state is dirty or unknown, never throws secondary errors, and restores approved on clean abort", async () => {
		// Case 1: clean conflict abort restores `approved` and allows retry once resolved.
		const fxClean = await createFixture();
		try {
			await fs.writeFile(join(fxClean.worktreePath, "src", "app.ts"), "export const v = 2;\n");
			const submitted = await fxClean.service.submit({ sessionId: fxClean.sessionId });
			const approved = await fxClean.service.review({
				decision: "approve",
				proposalId: submitted.id,
			});
			const proposalObj = (await fxClean.coding.getProposal(approved.id))!;

			// Create a conflicting commit directly on main to trigger real merge conflict + abort.
			await fs.writeFile(join(fxClean.repoPath, "src", "app.ts"), "export const v = 999;\n");
			git(fxClean.repoPath, ["add", "src/app.ts"]);
			git(fxClean.repoPath, ["commit", "-m", "conflicting main commit"]);

			await expectReason(
				executeProposalMerge({
					auditRecord: async () => undefined,
					baseBranch: "main",
					coding: fxClean.coding,
					gitCli: new GitCli({ repositoryPath: fxClean.repoPath }),
					identity: { email: "bot@example.test", name: "Bot" },
					logger: createLogger({ level: "error" }),
					proposal: proposalObj,
					requestedBy: "admin:tester",
					sessionId: fxClean.sessionId,
					task: fxClean.task,
				}),
				"merge_failed",
			);
			expect((await fxClean.coding.getProposal(approved.id))?.status).toBe("approved");
		} finally {
			fxClean.database.$client.close();
		}

		// Case 2: status/hasMergeHead throwing in catch marks `failed` and preserves the original error.
		const fxThrow = await createFixture();
		try {
			await fs.writeFile(join(fxThrow.worktreePath, "src", "app.ts"), "export const v = 4;\n");
			const submitted = await fxThrow.service.submit({ sessionId: fxThrow.sessionId });
			const approved = await fxThrow.service.review({
				decision: "approve",
				proposalId: submitted.id,
			});
			const proposalObj = (await fxThrow.coding.getProposal(approved.id))!;

			const realCli = new GitCli({ repositoryPath: fxThrow.repoPath });
			const flakyCli = {
				exec: async (args: readonly string[], options?: Parameters<GitCli["exec"]>[1]) => {
					if (args.includes("config")) return realCli.exec(args, options);
					if (args.includes("merge")) throw new Error("original merge failure");
					if (args.includes("MERGE_HEAD")) throw new Error("secondary MERGE_HEAD failure");
					if (args.includes("merge-base")) return fakeResult({ exitCode: 1 });
					return fakeResult({ exitCode: 1 });
				},
				repositoryPath: fxThrow.repoPath,
			} as unknown as GitCli;

			await expect(
				executeProposalMerge({
					auditRecord: async () => {
						throw new Error("secondary audit failure");
					},
					baseBranch: "main",
					coding: fxThrow.coding,
					gitCli: flakyCli,
					identity: { email: "bot@example.test", name: "Bot" },
					logger: createLogger({ level: "error" }),
					proposal: proposalObj,
					requestedBy: "admin:tester",
					sessionId: fxThrow.sessionId,
					task: fxThrow.task,
				}),
			).rejects.toThrow("original merge failure");
			expect((await fxThrow.coding.getProposal(approved.id))?.status).toBe("failed");
		} finally {
			fxThrow.database.$client.close();
		}
	});

	test("R7: counts untracked text file lines and omits counts for binary and oversized files", async () => {
		const fx = await createFixture();
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "text.ts"), "a\nb\nc\n");
			await fs.writeFile(join(fx.worktreePath, "src", "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
			await fs.writeFile(join(fx.worktreePath, "src", "huge.txt"), "x".repeat(130 * 1024));
			await fs.writeFile(
				join(fx.repoPath, "src", "tracked-bin.dat"),
				Buffer.from([0x00, 0x01, 0x02]),
			);
			git(fx.repoPath, ["add", "src/tracked-bin.dat"]);
			git(fx.repoPath, ["commit", "-m", "add binary"]);
			const nextBase = git(fx.repoPath, ["rev-parse", "HEAD"]);
			await fs.writeFile(
				join(fx.worktreePath, "src", "tracked-bin.dat"),
				Buffer.from([0x00, 0x01, 0x02, 0x03]),
			);

			const view = await inspectWorkspaceGit({
				baseRef: nextBase,
				repositoryRoot: fx.repoPath,
				worktree: fx.worktreePath,
			});
			const byPath = new Map(view?.files.map((f) => [f.path, f]));
			expect(byPath.get("src/text.ts")?.additions).toBe(3);
			expect(byPath.get("src/text.ts")?.deletions).toBe(0);
			expect(byPath.get("src/bin.dat")?.additions).toBeUndefined();
			expect(byPath.get("src/bin.dat")?.deletions).toBeUndefined();
			expect(byPath.get("src/huge.txt")?.additions).toBeUndefined();
			expect(byPath.get("src/huge.txt")?.deletions).toBeUndefined();
			expect(byPath.get("src/tracked-bin.dat")?.additions).toBeUndefined();
			expect(byPath.get("src/tracked-bin.dat")?.deletions).toBeUndefined();
			expect(view?.totals?.additions).toBe(3);
		} finally {
			fx.database.$client.close();
		}
	});

	test("R8: inspectProposalObjects throws WorkspaceProposalError(proposal_diff_failed) when revision is missing or invalid", async () => {
		const fx = await createFixture();
		try {
			await expectReason(
				inspectWorkspaceGit({
					baseRef: fx.baseSha,
					proposal: { id: "p-missing", sourceRevision: "deadbeef".repeat(5) },
					repositoryRoot: fx.repoPath,
					worktree: fx.worktreePath,
				}),
				"proposal_diff_failed",
			);
			await expectReason(
				inspectWorkspaceGit({
					baseRef: fx.baseSha,
					proposal: { id: "p-invalid", sourceRevision: "not-a-sha" },
					repositoryRoot: fx.repoPath,
					worktree: fx.worktreePath,
				}),
				"proposal_diff_failed",
			);
		} finally {
			fx.database.$client.close();
		}
	});
});
