import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { DomainCodingStore, WorktreeManager, type ApprovalRequestInput } from "@tsukaima/coding";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import { createLogger } from "../src/logging.ts";
import { writeGitIdentity } from "../src/services/git-identity.ts";
import { RepositoryLock } from "../src/services/repository-lock.ts";
import {
	MAX_CONFLICT_FILES,
	readWorkspaceBaseStatus,
} from "../src/services/workspace-proposal-base.ts";
import {
	WorkspaceProposalError,
	WorkspaceProposalService,
} from "../src/services/workspace-proposals.ts";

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
): Promise<WorkspaceProposalError> {
	try {
		await promise;
		throw new Error(`Expected WorkspaceProposalError(${reasonCode}), but resolved`);
	} catch (error) {
		expect(error).toBeInstanceOf(WorkspaceProposalError);
		const propErr = error as WorkspaceProposalError;
		expect(propErr.reasonCode).toBe(reasonCode);
		return propErr;
	}
}

async function createMultiWorkspaceFixture(
	options: {
		readonly allowlist1?: readonly string[];
		readonly allowlist2?: readonly string[];
	} = {},
) {
	const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-gap26-"));
	directories.push(root);
	const repoPath = join(root, "repo");
	const worktreeRoot = join(root, "worktrees");
	await fs.mkdir(join(repoPath, "src"), { recursive: true });
	await fs.mkdir(join(repoPath, "other"), { recursive: true });
	await fs.writeFile(join(repoPath, "src", "app.ts"), "export const v = 1;\n");
	await fs.writeFile(join(repoPath, "src", "a.ts"), "export const a = 1;\n");
	await fs.writeFile(join(repoPath, "src", "b.ts"), "export const b = 1;\n");
	await fs.writeFile(join(repoPath, "other", "outside.txt"), "orig\n");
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

	async function addWorkspace(id: string, allowlist: readonly string[]) {
		const task = await coding.createTask({
			baseRef: baseSha,
			constraints: {
				allowedCommands: ["bun", "git"],
				maxOutputBytes: 64 * 1024,
				pathAllowlist: [...allowlist],
				timeoutMs: 60_000,
			},
			goal: `Task ${id}`,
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
		await database.insert(chatObjects).values({
			createdAt: now,
			id: `chat-${id}`,
			kind: "workspace",
			title: `Workspace ${id}`,
			updatedAt: now,
		});
		await database.insert(conversations).values({
			chatObjectId: `chat-${id}`,
			createdAt: now,
			durableConversationId: `durable-${id}`,
			id,
			isReceiving: 1,
			kind: "workspace",
			title: `Workspace ${id}`,
			updatedAt: now,
		});
		await database.insert(workspaceSessions).values({
			baseRef: baseSha,
			chatObjectId: `chat-${id}`,
			createdAtMs: nowMs,
			goal: `Task ${id}`,
			id,
			mode: "maintenance",
			repositoryRoot: repoPath,
			tagsJson: "[]",
			taskId: task.id,
			updatedAtMs: nowMs,
			workspaceKind: "coding",
		});
		return { sessionId: id, task, worktreePath: wt.path };
	}

	const ws1 = await addWorkspace("ws-1", options.allowlist1 ?? ["src", "other"]);
	const ws2 = await addWorkspace("ws-2", options.allowlist2 ?? ["src"]);
	const audits: AuditEntry[] = [];
	const service = new WorkspaceProposalService({
		audit: (entry) => {
			audits.push(entry);
		},
		coding,
		database: () => database,
		logger: createLogger({ level: "error" }),
		repositoryLock: new RepositoryLock(),
		repositoryRoot: repoPath,
	});

	return { audits, baseSha, coding, database, repoPath, root, service, ws1, ws2 };
}

describe("proposal base update and re-submit (GAP-26)", () => {
	test("two workspaces merge disjoint files; second evidence lists only its own files and records baseUpdatedFrom/To", async () => {
		const fx = await createMultiWorkspaceFixture();
		try {
			await fs.writeFile(join(fx.ws1.worktreePath, "src", "a.ts"), "export const a = 2;\n");
			const p1 = await fx.service.submit({ sessionId: fx.ws1.sessionId });
			await fx.service.review({ decision: "approve", proposalId: p1.id });
			const m1 = await fx.service.merge({ proposalId: p1.id });
			const liveAfterM1 = m1.mergedCommit;

			// ws2 edits a disjoint file (uncommitted pending edit)
			await fs.writeFile(join(fx.ws2.worktreePath, "src", "b.ts"), "export const b = 2;\n");
			const p2 = await fx.service.submit({ sessionId: fx.ws2.sessionId });
			expect(p2.changedFiles).toEqual(["src/b.ts"]);
			expect(p2.baseUpdatedFrom).toBe(fx.baseSha);
			expect(p2.baseUpdatedTo).toBe(liveAfterM1);

			const submitAudit = fx.audits.find(
				(a) => a.action === "workspace.proposal.submit" && a.targetId === p2.id,
			);
			const payload = submitAudit?.payload as Record<string, unknown> | undefined;
			expect(payload?.baseUpdatedFrom).toBe(fx.baseSha);
			expect(payload?.baseUpdatedTo).toBe(liveAfterM1);

			// Both coding_tasks.base_ref and workspace_sessions.base_ref updated to liveAfterM1
			expect((await fx.coding.getTask(fx.ws2.task.id))?.baseRef).toBe(liveAfterM1);
			const [wsRow] = await fx.database
				.select({ baseRef: workspaceSessions.baseRef })
				.from(workspaceSessions)
				.where(eq(workspaceSessions.id, fx.ws2.sessionId));
			expect(wsRow?.baseRef).toBe(liveAfterM1);

			await fx.service.review({ decision: "approve", proposalId: p2.id });
			await fx.service.merge({ proposalId: p2.id });
			expect(await fs.readFile(join(fx.repoPath, "src", "a.ts"), "utf8")).toBe(
				"export const a = 2;\n",
			);
			expect(await fs.readFile(join(fx.repoPath, "src", "b.ts"), "utf8")).toBe(
				"export const b = 2;\n",
			);
		} finally {
			fx.database.$client.close();
		}
	});

	test("conflict is refused with file names, byte-identical worktree, and no MERGE_HEAD", async () => {
		const fx = await createMultiWorkspaceFixture();
		try {
			await fs.writeFile(join(fx.ws1.worktreePath, "src", "app.ts"), "export const v = 100;\n");
			const p1 = await fx.service.submit({ sessionId: fx.ws1.sessionId });
			await fx.service.review({ decision: "approve", proposalId: p1.id });
			await fx.service.merge({ proposalId: p1.id });

			const ws2Before = "export const v = 200;\n";
			await fs.writeFile(join(fx.ws2.worktreePath, "src", "app.ts"), ws2Before);
			const headBefore = git(fx.ws2.worktreePath, ["rev-parse", "HEAD"]);
			const err = await expectReason(
				fx.service.submit({ sessionId: fx.ws2.sessionId }),
				"base_conflict",
			);
			expect(err.files).toEqual(["src/app.ts"]);
			expect(err.totalFiles).toBe(1);
			expect(git(fx.ws2.worktreePath, ["rev-parse", "HEAD"])).toBe(headBefore);
			expect(await fs.readFile(join(fx.ws2.worktreePath, "src", "app.ts"), "utf8")).toBe(ws2Before);
			expect(git(fx.ws2.worktreePath, ["diff", "--cached", "--name-only"])).toBe("");
			const mergeHeadPath = git(fx.ws2.worktreePath, ["rev-parse", "--git-path", "MERGE_HEAD"]);
			const hasMergeHead = await fs
				.access(
					mergeHeadPath.startsWith("/") ? mergeHeadPath : join(fx.ws2.worktreePath, mergeHeadPath),
				)
				.then(
					() => true,
					() => false,
				);
			expect(hasMergeHead).toBe(false);
		} finally {
			fx.database.$client.close();
		}
	});

	test("conflict file list is bounded to 50 paths while reporting totalFiles", async () => {
		const fx = await createMultiWorkspaceFixture();
		try {
			const count = MAX_CONFLICT_FILES + 5;
			for (let i = 0; i < count; i += 1) {
				await fs.writeFile(
					join(fx.ws1.worktreePath, "src", `c-${i}.ts`),
					`export const x = ${i};\n`,
				);
				await fs.writeFile(
					join(fx.ws2.worktreePath, "src", `c-${i}.ts`),
					`export const y = ${i};\n`,
				);
			}
			const p1 = await fx.service.submit({ sessionId: fx.ws1.sessionId });
			await fx.service.review({ decision: "approve", proposalId: p1.id });
			await fx.service.merge({ proposalId: p1.id });

			const err = await expectReason(
				fx.service.submit({ sessionId: fx.ws2.sessionId }),
				"base_conflict",
			);
			expect(err.files).toHaveLength(MAX_CONFLICT_FILES);
			expect(err.totalFiles).toBe(count);
		} finally {
			fx.database.$client.close();
		}
	}, 20_000);

	test("pending and approved proposals with moved base can be re-submitted and supersede the old one; unmoved base stays refused", async () => {
		const fx = await createMultiWorkspaceFixture();
		try {
			// ws2 submits pending proposal P2a
			await fs.writeFile(join(fx.ws2.worktreePath, "src", "b.ts"), "export const b = 2;\n");
			const p2a = await fx.service.submit({ sessionId: fx.ws2.sessionId });
			const beforeMove = await readWorkspaceBaseStatus({
				baseRef: fx.baseSha,
				proposals: [p2a],
				repositoryRoot: fx.repoPath,
				worktreePath: fx.ws2.worktreePath,
			});
			expect(beforeMove.baseMoved).toBe(false);
			expect(beforeMove.proposals[0]?.baseMoved).toBe(false);

			// Unmoved base: duplicate submit stays refused
			await expectReason(
				fx.service.submit({ sessionId: fx.ws2.sessionId }),
				"proposal_already_pending",
			);

			// Merge ws1 so live HEAD moves
			await fs.writeFile(join(fx.ws1.worktreePath, "src", "a.ts"), "export const a = 2;\n");
			const p1 = await fx.service.submit({ sessionId: fx.ws1.sessionId });
			await fx.service.review({ decision: "approve", proposalId: p1.id });
			await fx.service.merge({ proposalId: p1.id });

			const afterMove = await readWorkspaceBaseStatus({
				baseRef: fx.baseSha,
				proposals: [p2a],
				repositoryRoot: fx.repoPath,
				worktreePath: fx.ws2.worktreePath,
			});
			expect(afterMove.baseMoved).toBe(true);
			expect(afterMove.proposals[0]?.baseMoved).toBe(true);

			// Re-submit ws2: supersedes pending P2a and rejects its approval
			const p2b = await fx.service.submit({ sessionId: fx.ws2.sessionId });
			expect(p2b.id).not.toBe(p2a.id);
			expect((await fx.coding.getProposal(p2a.id))?.status).toBe("cancelled");
			const p2aApprovals = (await fx.coding.listApprovals({ taskId: fx.ws2.task.id })).filter(
				(a) => a.proposalId === p2a.id,
			);
			expect(p2aApprovals.every((a) => a.status === "rejected")).toBe(true);
			await expectReason(
				fx.service.review({ decision: "approve", proposalId: p2a.id }),
				"proposal_not_pending",
			);

			// Approve P2b, then move live HEAD again -> merge(P2b) refused, re-submit supersedes approved P2b
			await fx.service.review({ decision: "approve", proposalId: p2b.id });
			await fs.writeFile(join(fx.repoPath, "other", "outside.txt"), "moved again\n");
			git(fx.repoPath, ["add", "other/outside.txt"]);
			git(fx.repoPath, ["commit", "-m", "move base again"]);
			await expectReason(fx.service.merge({ proposalId: p2b.id }), "base_moved");

			const p2c = await fx.service.submit({ sessionId: fx.ws2.sessionId });
			expect((await fx.coding.getProposal(p2b.id))?.status).toBe("cancelled");
			await fx.service.review({ decision: "approve", proposalId: p2c.id });
			await fx.service.merge({ proposalId: p2c.id });
		} finally {
			fx.database.$client.close();
		}
	});

	test("base bringing a disallowed file is not a violation; workspace changing a disallowed file (even in a merge resolution) is refused", async () => {
		const fx = await createMultiWorkspaceFixture({ allowlist1: ["other"], allowlist2: ["src"] });
		try {
			// ws1 changes other/outside.txt (outside ws2's allowlist) and merges it
			await fs.writeFile(join(fx.ws1.worktreePath, "other", "outside.txt"), "from base\n");
			const p1 = await fx.service.submit({ sessionId: fx.ws1.sessionId });
			await fx.service.review({ decision: "approve", proposalId: p1.id });
			await fx.service.merge({ proposalId: p1.id });

			// ws2 edits only src/b.ts -> NOT penalized for other/outside.txt from base
			await fs.writeFile(join(fx.ws2.worktreePath, "src", "b.ts"), "export const b = 3;\n");
			const p2 = await fx.service.submit({ sessionId: fx.ws2.sessionId });
			expect(p2.changedFiles).toEqual(["src/b.ts"]);

			// Now simulate a hidden disallowed edit inside a merge commit on ws2
			const liveHead = git(fx.repoPath, ["rev-parse", "HEAD"]);
			await fs.writeFile(join(fx.ws2.worktreePath, "other", "outside.txt"), "smuggled\n");
			git(fx.ws2.worktreePath, ["add", "other/outside.txt"]);
			git(fx.ws2.worktreePath, ["commit", "-m", "smuggled edit"]);
			expect(git(fx.ws2.worktreePath, ["merge-base", "--is-ancestor", liveHead, "HEAD"])).toBe("");
			await expectReason(
				fx.service.submit({ sessionId: fx.ws2.sessionId }),
				"proposal_path_not_allowlisted",
			);
		} finally {
			fx.database.$client.close();
		}
	});

	test("malicious merge driver, filter, and hooks are not executed during base merge", async () => {
		const fx = await createMultiWorkspaceFixture({ allowlist2: ["."] });
		try {
			const marker = join(fx.root, "driver.marker");
			const evil = join(fx.root, "evil.sh");
			await fs.writeFile(evil, `#!/bin/sh\necho ran >> "${marker}"\ncat\n`);
			await fs.chmod(evil, 0o755);

			await fs.writeFile(join(fx.ws1.worktreePath, "src", "a.ts"), "export const a = 9;\n");
			const p1 = await fx.service.submit({ sessionId: fx.ws1.sessionId });
			await fx.service.review({ decision: "approve", proposalId: p1.id });
			await fx.service.merge({ proposalId: p1.id });

			const hooksDir = join(fx.repoPath, ".git", "hooks");
			await fs.mkdir(hooksDir, { recursive: true });
			for (const name of ["pre-commit", "commit-msg", "post-commit", "post-merge"]) {
				const hook = join(hooksDir, name);
				await fs.writeFile(hook, `#!/bin/sh\necho ${name} >> "${marker}"\n`);
				await fs.chmod(hook, 0o755);
			}
			git(fx.repoPath, ["config", "merge.evil.driver", evil]);
			git(fx.repoPath, ["config", "filter.evil.clean", evil]);
			git(fx.repoPath, ["config", "filter.evil.required", "true"]);
			await fs.writeFile(
				join(fx.ws2.worktreePath, ".gitattributes"),
				"*.ts merge=evil filter=evil\n",
			);
			await fs.writeFile(join(fx.ws2.worktreePath, "src", "b.ts"), "export const b = 9;\n");

			const p2 = await fx.service.submit({ sessionId: fx.ws2.sessionId });
			expect(p2.status).toBe("pending_approval");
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

	test("failure after base merge rolls back merge commit, step-2 commit, proposal, and baseRef cleanly", async () => {
		const fx = await createMultiWorkspaceFixture();
		try {
			await fs.writeFile(join(fx.ws1.worktreePath, "src", "a.ts"), "export const a = 5;\n");
			const p1 = await fx.service.submit({ sessionId: fx.ws1.sessionId });
			await fx.service.review({ decision: "approve", proposalId: p1.id });
			await fx.service.merge({ proposalId: p1.id });

			await fs.writeFile(join(fx.ws2.worktreePath, "src", "b.ts"), "export const b = 5;\n");
			const failingStore = {
				approve: (id: string, by: string, note?: string) => fx.coding.approve(id, by, note),
				create: async (_input: ApprovalRequestInput) => {
					throw new Error("simulated failure after baseRef update");
				},
				createProposal: (input: Parameters<typeof fx.coding.createProposal>[0]) =>
					fx.coding.createProposal(input),
				getProposal: (id: string) => fx.coding.getProposal(id),
				getTask: (id: string) => fx.coding.getTask(id),
				listApprovals: (opts?: { readonly taskId?: string }) => fx.coding.listApprovals(opts),
				listProposals: (taskId?: string) => fx.coding.listProposals(taskId),
				reject: (id: string, by: string, note?: string) => fx.coding.reject(id, by, note),
				transitionProposal: (id: string, to: Parameters<typeof fx.coding.transitionProposal>[1]) =>
					fx.coding.transitionProposal(id, to),
				updateTask: (id: string, patch: Parameters<typeof fx.coding.updateTask>[1]) =>
					fx.coding.updateTask(id, patch),
			};
			const faulty = new WorkspaceProposalService({
				coding: failingStore,
				database: () => fx.database,
				logger: createLogger({ level: "error" }),
				repositoryRoot: fx.repoPath,
			});

			await expect(faulty.submit({ sessionId: fx.ws2.sessionId })).rejects.toThrow(
				"simulated failure after baseRef update",
			);
			// HEAD rolled back past BOTH merge commit and step-2 commit
			expect(git(fx.ws2.worktreePath, ["rev-parse", "HEAD"])).toBe(fx.baseSha);
			// Base-only file is NOT left dirty in ws2's worktree
			expect(await fs.readFile(join(fx.ws2.worktreePath, "src", "a.ts"), "utf8")).toBe(
				"export const a = 1;\n",
			);
			// ws2's own edit is preserved unstaged
			expect(await fs.readFile(join(fx.ws2.worktreePath, "src", "b.ts"), "utf8")).toBe(
				"export const b = 5;\n",
			);
			expect(git(fx.ws2.worktreePath, ["diff", "--cached", "--name-only"])).toBe("");
			// Recorded baseRef restored and created proposal cancelled
			expect((await fx.coding.getTask(fx.ws2.task.id))?.baseRef).toBe(fx.baseSha);
			const [wsRow] = await fx.database
				.select({ baseRef: workspaceSessions.baseRef })
				.from(workspaceSessions)
				.where(eq(workspaceSessions.id, fx.ws2.sessionId));
			expect(wsRow?.baseRef).toBe(fx.baseSha);
			const ws2Proposals = await fx.coding.listProposals(fx.ws2.task.id);
			expect(ws2Proposals).toHaveLength(1);
			expect(ws2Proposals[0]?.status).toBe("cancelled");
		} finally {
			fx.database.$client.close();
		}
	});

	test("new edits after an unfinished submission are not refused for files the base brought in", async () => {
		const fx = await createMultiWorkspaceFixture();
		try {
			await fs.writeFile(join(fx.repoPath, "outside.txt"), "from the base\n");
			git(fx.repoPath, ["add", "outside.txt"]);
			git(fx.repoPath, ["commit", "-m", "base brings a file outside the allowlist"]);
			const liveHead = git(fx.repoPath, ["rev-parse", "HEAD"]);

			// The base already reached the worktree, but the recorded base is still the old one.
			git(fx.ws2.worktreePath, ["merge", "--no-ff", "--no-edit", liveHead]);
			await fs.writeFile(join(fx.ws2.worktreePath, "src", "b.ts"), "export const b = 9;\n");

			const proposal = await fx.service.submit({ sessionId: fx.ws2.sessionId });
			expect(proposal.changedFiles).toEqual(["src/b.ts"]);
			expect((await fx.coding.getTask(fx.ws2.task.id))?.baseRef).toBe(liveHead);
		} finally {
			fx.database.$client.close();
		}
	});

	test("crash recovery: pre-merged worktree submits cleanly; leftover worktree MERGE_HEAD is refused and ignored by recover()", async () => {
		const fx = await createMultiWorkspaceFixture();
		try {
			await fs.writeFile(join(fx.ws1.worktreePath, "src", "a.ts"), "export const a = 8;\n");
			const p1 = await fx.service.submit({ sessionId: fx.ws1.sessionId });
			await fx.service.review({ decision: "approve", proposalId: p1.id });
			const m1 = await fx.service.merge({ proposalId: p1.id });

			// Simulate Window 1 crash: live HEAD already merged into ws2, but DB still has old baseSha
			await fs.writeFile(join(fx.ws2.worktreePath, "src", "b.ts"), "export const b = 8;\n");
			git(fx.ws2.worktreePath, ["add", "src/b.ts"]);
			git(fx.ws2.worktreePath, ["commit", "-m", "ws2 edit"]);
			git(fx.ws2.worktreePath, ["merge", "--no-ff", "--no-edit", m1.mergedCommit]);

			const p2 = await fx.service.submit({ sessionId: fx.ws2.sessionId });
			expect(p2.changedFiles).toEqual(["src/b.ts"]);
			expect(p2.baseUpdatedFrom).toBe(fx.baseSha);
			expect(p2.baseUpdatedTo).toBe(m1.mergedCommit);
			expect((await fx.coding.getTask(fx.ws2.task.id))?.baseRef).toBe(m1.mergedCommit);

			// Simulate leftover MERGE_HEAD in ws2 worktree: recover() ignores it; submit refuses cleanly
			const mhPathRaw = git(fx.ws2.worktreePath, ["rev-parse", "--git-path", "MERGE_HEAD"]);
			const mhPath = mhPathRaw.startsWith("/") ? mhPathRaw : join(fx.ws2.worktreePath, mhPathRaw);
			await fs.writeFile(mhPath, `${m1.mergedCommit}\n`);
			expect(await fx.service.recover()).toEqual({
				settledDeployed: 0,
				settledFailed: 0,
				skipped: 0,
			});
			await expectReason(fx.service.submit({ sessionId: fx.ws2.sessionId }), "merge_head_present");
			await fs.rm(mhPath);
		} finally {
			fx.database.$client.close();
		}
	});
});
