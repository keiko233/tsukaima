import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { DomainCodingStore, WorktreeManager } from "@tsukaima/coding";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	runtimeUpgrades,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import { createLogger } from "../src/logging.ts";
import {
	latestProposalsByTaskIds,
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
		["-c", "user.name=test", "-c", "user.email=test@tsukaima.invalid", ...args],
		{ cwd, encoding: "utf8" },
	).trim();
}

async function createRepoFixture(
	options: {
		readonly allowlist?: readonly string[];
		readonly baseRefMode?: "HEAD" | "sha";
		readonly workspaceKind?: "coding" | "sandbox";
	} = {},
) {
	const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-proposals-"));
	directories.push(root);
	const repoPath = join(root, "repo");
	const worktreeRoot = join(root, "worktrees");
	await fs.mkdir(join(repoPath, "src"), { recursive: true });
	await fs.mkdir(join(repoPath, "secret"), { recursive: true });
	await fs.writeFile(join(repoPath, "src", "app.ts"), "export const v = 1;\n");
	await fs.writeFile(join(repoPath, "secret", "config.txt"), "keep\n");
	git(repoPath, ["init", "-b", "main"]);
	git(repoPath, ["add", "."]);
	git(repoPath, ["commit", "-m", "initial"]);
	const baseSha = git(repoPath, ["rev-parse", "HEAD"]);

	const database: TsukaimaDatabase = await openDomainDatabase(join(root, "domain.sqlite"));
	migrateDomainDatabase(database);
	const coding = new DomainCodingStore(() => database);
	const baseRef = options.baseRefMode === "sha" ? baseSha : "HEAD";
	const task = await coding.createTask({
		baseRef,
		constraints: {
			allowedCommands: ["bun", "git"],
			maxOutputBytes: 64 * 1024,
			pathAllowlist: options.allowlist ?? ["src"],
			timeoutMs: 60_000,
		},
		goal: "Update app version",
		mode: "maintenance",
		sourceConversationId: "webui-admin",
	});
	const worktrees = new WorktreeManager({
		pathAllowlist: task.constraints.pathAllowlist,
		repositoryPath: repoPath,
		worktreeRoot,
	});
	const wt = await worktrees.create(task.id, baseSha);
	await coding.updateTask(task.id, { status: "completed", worktreePath: wt.path });

	const nowMs = Date.now();
	const now = new Date(nowMs).toISOString();
	const sessionId = "ws-prop-1";
	await database.insert(chatObjects).values({
		createdAt: now,
		id: "chat-prop-1",
		kind: "workspace",
		title: "Proposal workspace",
		updatedAt: now,
	});
	await database.insert(conversations).values({
		chatObjectId: "chat-prop-1",
		createdAt: now,
		durableConversationId: "durable-prop-1",
		id: sessionId,
		isReceiving: 1,
		kind: "workspace",
		title: "Proposal workspace",
		updatedAt: now,
	});
	await database.insert(workspaceSessions).values({
		baseRef,
		chatObjectId: "chat-prop-1",
		createdAtMs: nowMs,
		goal: "Update app version",
		id: sessionId,
		mode: "maintenance",
		repositoryRoot: repoPath,
		tagsJson: "[]",
		taskId: task.id,
		updatedAtMs: nowMs,
		workspaceKind: options.workspaceKind ?? "coding",
	});

	const audits: AuditEntry[] = [];
	const statusEvents: string[] = [];
	let running = false;
	const service = new WorkspaceProposalService({
		audit: (entry) => {
			audits.push(entry);
		},
		coding,
		database: () => database,
		isRunning: () => running,
		logger: createLogger({ level: "error" }),
		onStatusChanged: (event) => {
			statusEvents.push(`${event.sessionId}:${event.taskStatus}`);
		},
		repositoryRoot: repoPath,
	});

	return {
		audits,
		baseSha,
		coding,
		database,
		repoPath,
		root,
		service,
		sessionId,
		setRunning: (value: boolean) => {
			running = value;
		},
		statusEvents,
		task,
		worktreePath: wt.path,
	};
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

describe("workspace proposals (GAP-08)", () => {
	test("submits, reviews, and merges an approved proposal locally without pushing or restarting", async () => {
		const fx = await createRepoFixture({ baseRefMode: "sha" });
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 2;\n");
			git(fx.worktreePath, ["add", "src/app.ts"]);
			git(fx.worktreePath, ["commit", "-m", "bump v to 2"]);

			// Before submit: no proposal summary in list map.
			expect((await latestProposalsByTaskIds(fx.database, [fx.task.id])).size).toBe(0);

			const submitted = await fx.service.submit({
				requestedBy: "admin:tester",
				sessionId: fx.sessionId,
			});
			expect(submitted.status).toBe("pending_approval");
			expect(submitted.changedFiles).toEqual(["src/app.ts"]);
			expect(submitted.requiresRestart).toBe(false);

			const listMap = await latestProposalsByTaskIds(fx.database, [fx.task.id]);
			expect(listMap.get(fx.task.id)).toEqual({ id: submitted.id, state: "pending_approval" });

			// Duplicate submit with identical evidence is refused.
			await expectReason(
				fx.service.submit({ sessionId: fx.sessionId }),
				"proposal_already_pending",
			);

			// Cannot merge before approval.
			await expectReason(fx.service.merge({ proposalId: submitted.id }), "proposal_not_approved");

			const approved = await fx.service.review({
				decision: "approve",
				note: "LGTM",
				proposalId: submitted.id,
				requestedBy: "admin:tester",
			});
			expect(approved.status).toBe("approved");
			expect((await latestProposalsByTaskIds(fx.database, [fx.task.id])).get(fx.task.id)).toEqual({
				id: submitted.id,
				state: "approved",
			});

			// Matching approval row was resolved.
			const approvals = await fx.coding.listApprovals({ taskId: fx.task.id });
			expect(approvals.some((a) => a.proposalId === submitted.id && a.status === "approved")).toBe(
				true,
			);

			// Concurrent merges: only one wins; the other fails with conflict.
			const results = await Promise.allSettled([
				fx.service.merge({ proposalId: submitted.id, requestedBy: "admin:tester" }),
				fx.service.merge({ proposalId: submitted.id, requestedBy: "admin:tester" }),
			]);
			expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
			expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);

			const merged = (results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<any>)
				.value;
			expect(merged.proposal.status).toBe("deployed");
			expect(merged.baseBranch).toBe("main");
			expect(await fs.readFile(join(fx.repoPath, "src", "app.ts"), "utf8")).toBe(
				"export const v = 2;\n",
			);
			expect((await fx.coding.getTask(fx.task.id))?.status).toBe("completed");
			expect(fx.audits.map((a) => a.action)).toEqual(
				expect.arrayContaining([
					"workspace.proposal.submit",
					"workspace.proposal.review",
					"workspace.proposal.merge",
				]),
			);
			expect(fx.statusEvents).toEqual([
				`${fx.sessionId}:awaiting_approval`,
				`${fx.sessionId}:approved`,
				`${fx.sessionId}:completed`,
			]);
		} finally {
			fx.database.$client.close();
		}
	});

	test("rejecting a proposal transitions task back to in_progress and blocks merge", async () => {
		const fx = await createRepoFixture();
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 99;\n");
			git(fx.worktreePath, ["add", "src/app.ts"]);
			git(fx.worktreePath, ["commit", "-m", "bad change"]);
			const submitted = await fx.service.submit({ sessionId: fx.sessionId });
			const rejected = await fx.service.review({
				decision: "reject",
				note: "Needs tests",
				proposalId: submitted.id,
			});
			expect(rejected.status).toBe("rejected");
			expect((await fx.coding.getTask(fx.task.id))?.status).toBe("in_progress");
			await expectReason(fx.service.merge({ proposalId: submitted.id }), "proposal_not_approved");
		} finally {
			fx.database.$client.close();
		}
	});

	test("refuses dirty checkout, moved base, stale worktree, unallowlisted path, and running workspace", async () => {
		const fx = await createRepoFixture({ allowlist: ["src"], baseRefMode: "HEAD" });
		try {
			// Running workspace refused.
			fx.setRunning(true);
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "workspace_running");
			fx.setRunning(false);

			// Path outside allowlist refused.
			await fs.writeFile(join(fx.worktreePath, "secret", "config.txt"), "changed\n");
			git(fx.worktreePath, ["add", "secret/config.txt"]);
			git(fx.worktreePath, ["commit", "-m", "touch secret"]);
			await expectReason(
				fx.service.submit({ sessionId: fx.sessionId }),
				"proposal_path_not_allowlisted",
			);

			// Reset secret change and make an allowlisted change.
			git(fx.worktreePath, ["reset", "--hard", fx.baseSha]);
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 3;\n");
			git(fx.worktreePath, ["add", "src/app.ts"]);
			git(fx.worktreePath, ["commit", "-m", "allowlisted change"]);

			const submitted = await fx.service.submit({ sessionId: fx.sessionId });
			await fx.service.review({ decision: "approve", proposalId: submitted.id });

			// Dirty live checkout refused on merge.
			await fs.writeFile(join(fx.repoPath, "README.md"), "dirty\n");
			await expectReason(fx.service.merge({ proposalId: submitted.id }), "working_tree_dirty");
			await fs.rm(join(fx.repoPath, "README.md"));

			// Moved base (even with symbolic baseRef "HEAD") refused on merge.
			await fs.writeFile(join(fx.repoPath, "OTHER.md"), "moved\n");
			git(fx.repoPath, ["add", "OTHER.md"]);
			git(fx.repoPath, ["commit", "-m", "move base"]);
			await expectReason(fx.service.merge({ proposalId: submitted.id }), "base_moved");

			// Reset base back, then advance worktree to make proposal stale.
			git(fx.repoPath, ["reset", "--hard", fx.baseSha]);
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 4;\n");
			git(fx.worktreePath, ["add", "src/app.ts"]);
			git(fx.worktreePath, ["commit", "-m", "extra commit"]);
			await expectReason(fx.service.merge({ proposalId: submitted.id }), "proposal_stale");

			// Uncommitted change in worktree refused on submit.
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 5;\n");
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "worktree_dirty");
		} finally {
			fx.database.$client.close();
		}
	});

	test("refuses upgrade-owned proposals and non-coding workspaces", async () => {
		const fx = await createRepoFixture({ workspaceKind: "sandbox" });
		try {
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "workspace_not_coding");
		} finally {
			fx.database.$client.close();
		}

		const fx2 = await createRepoFixture();
		try {
			await fs.writeFile(join(fx2.worktreePath, "src", "app.ts"), "export const v = 7;\n");
			git(fx2.worktreePath, ["add", "src/app.ts"]);
			git(fx2.worktreePath, ["commit", "-m", "upgrade change"]);
			const now = Date.now();
			await fx2.database.insert(runtimeUpgrades).values({
				ahead: 1,
				autoFinalize: false,
				behind: 1,
				branch: "main",
				completedAtMs: null,
				createdAtMs: now,
				currentCommit: fx2.baseSha,
				currentVersion: "1.0.0",
				error: null,
				id: "upg-1",
				mode: "workspace",
				remote: "origin",
				restartId: null,
				status: "ready",
				targetCommit: fx2.baseSha,
				targetVersion: "1.1.0",
				taskId: fx2.task.id,
				updatedAtMs: now,
				upstreamRef: "refs/remotes/origin/main",
				workspaceSessionId: fx2.sessionId,
				worktreePath: fx2.worktreePath,
			});
			await expectReason(
				fx2.service.submit({ sessionId: fx2.sessionId }),
				"upgrade_owned_proposal",
			);
			const inserted = await fx2.coding.createProposal({
				changedFiles: ["src/app.ts"],
				diff: "diff",
				sourceRevision: fx2.baseSha,
				riskAssessment: "low",
				rollbackNotes: "revert",
				taskId: fx2.task.id,
				title: "Upgrade proposal",
			});
			await fx2.coding.transitionProposal(inserted.id, "pending_approval");
			await expectReason(
				fx2.service.review({ decision: "approve", proposalId: inserted.id }),
				"upgrade_owned_proposal",
			);
			const [row] = await fx2.database
				.select()
				.from(runtimeUpgrades)
				.where(eq(runtimeUpgrades.id, "upg-1"));
			expect(row?.status).toBe("ready");
		} finally {
			fx2.database.$client.close();
		}
	});
});
