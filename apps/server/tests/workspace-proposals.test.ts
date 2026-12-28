import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { DomainCodingStore, WorktreeManager, type ApprovalRequestInput } from "@tsukaima/coding";
import {
	codingDeployments,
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
import { RepositoryLock } from "../src/services/repository-lock.ts";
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
			expect(submitted.requiresRestart).toBe(true);

			const listMap = await latestProposalsByTaskIds(fx.database, [fx.task.id]);
			expect(listMap.get(fx.task.id)).toEqual({
				id: submitted.id,
				requiresRestart: true,
				state: "pending_approval",
			});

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
				requiresRestart: true,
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

			// Uncommitted change in worktree is committed by submit itself (GAP-21).
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 5;\n");
			const autoCommitted = await fx.service.submit({ sessionId: fx.sessionId });
			expect(autoCommitted.status).toBe("pending_approval");
			expect(autoCommitted.changedFiles).toEqual(["src/app.ts"]);
			expect(git(fx.worktreePath, ["status", "--porcelain"])).toBe("");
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

	test("computes requiresRestart false for docs-only changes and true for code", async () => {
		const fx = await createRepoFixture({ allowlist: ["docs", "README.md"] });
		try {
			await fs.mkdir(join(fx.worktreePath, "docs"), { recursive: true });
			await fs.writeFile(join(fx.worktreePath, "docs", "note.md"), "# note\n");
			await fs.writeFile(join(fx.worktreePath, "README.md"), "# readme\n");
			git(fx.worktreePath, ["add", "docs/note.md", "README.md"]);
			git(fx.worktreePath, ["commit", "-m", "docs only"]);
			const submitted = await fx.service.submit({ sessionId: fx.sessionId });
			expect(submitted.requiresRestart).toBe(false);
			expect((await latestProposalsByTaskIds(fx.database, [fx.task.id])).get(fx.task.id)).toEqual({
				id: submitted.id,
				requiresRestart: false,
				state: "pending_approval",
			});
			const approved = await fx.service.review({ decision: "approve", proposalId: submitted.id });
			expect(approved.requiresRestart).toBe(false);
			const merged = await fx.service.merge({ proposalId: submitted.id });
			expect(merged.proposal.requiresRestart).toBe(false);
		} finally {
			fx.database.$client.close();
		}
	});

	test("refuses empty allowlist, dependency changes, and referenced patch files", async () => {
		const fxEmpty = await createRepoFixture({ allowlist: [] });
		try {
			await fs.writeFile(join(fxEmpty.worktreePath, "src", "app.ts"), "export const v = 2;\n");
			git(fxEmpty.worktreePath, ["add", "src/app.ts"]);
			git(fxEmpty.worktreePath, ["commit", "-m", "edit"]);
			await expectReason(
				fxEmpty.service.submit({ sessionId: fxEmpty.sessionId }),
				"proposal_allowlist_invalid",
			);
		} finally {
			fxEmpty.database.$client.close();
		}

		const fxDeps = await createRepoFixture({ allowlist: ["."] });
		try {
			await fs.writeFile(join(fxDeps.worktreePath, "package.json"), '{"name":"fixture"}\n');
			git(fxDeps.worktreePath, ["add", "package.json"]);
			git(fxDeps.worktreePath, ["commit", "-m", "touch package.json"]);
			await expectReason(
				fxDeps.service.submit({ sessionId: fxDeps.sessionId }),
				"dependencies_changed",
			);

			git(fxDeps.worktreePath, ["reset", "--hard", fxDeps.baseSha]);
			await fs.writeFile(join(fxDeps.worktreePath, "bun.lock"), "lock\n");
			git(fxDeps.worktreePath, ["add", "bun.lock"]);
			git(fxDeps.worktreePath, ["commit", "-m", "touch lockfile"]);
			await expectReason(
				fxDeps.service.submit({ sessionId: fxDeps.sessionId }),
				"dependencies_changed",
			);

			// Referenced patch file in patchedDependencies refused at submit.
			git(fxDeps.repoPath, ["reset", "--hard", fxDeps.baseSha]);
			await fs.writeFile(
				join(fxDeps.repoPath, "package.json"),
				JSON.stringify({ patchedDependencies: { "foo@1.0.0": "patches/foo.patch" } }),
			);
			await fs.mkdir(join(fxDeps.repoPath, "patches"), { recursive: true });
			await fs.writeFile(join(fxDeps.repoPath, "patches", "foo.patch"), "orig\n");
			git(fxDeps.repoPath, ["add", "package.json", "patches/foo.patch"]);
			git(fxDeps.repoPath, ["commit", "-m", "add patchedDependencies"]);
			const patchBase = git(fxDeps.repoPath, ["rev-parse", "HEAD"]);
			git(fxDeps.worktreePath, ["reset", "--hard", patchBase]);
			await fs.writeFile(join(fxDeps.worktreePath, "patches", "foo.patch"), "changed\n");
			git(fxDeps.worktreePath, ["add", "patches/foo.patch"]);
			git(fxDeps.worktreePath, ["commit", "-m", "edit referenced patch"]);
			await expectReason(
				fxDeps.service.submit({ sessionId: fxDeps.sessionId }),
				"dependencies_changed",
			);

			// Also refused at merge time even if a proposal was already approved.
			const patchHead = git(fxDeps.worktreePath, ["rev-parse", "HEAD"]);
			const approvedDeps = await fxDeps.coding.createProposal({
				changedFiles: ["patches/foo.patch"],
				diff: "diff",
				evidence: { diffChecksum: "a".repeat(64), items: [], snapshotChecksum: "b".repeat(64) },
				riskAssessment: "high",
				rollbackNotes: "revert",
				sourceRevision: patchHead,
				taskId: fxDeps.task.id,
				title: "Approved patch change",
			});
			await fxDeps.coding.transitionProposal(approvedDeps.id, "pending_approval");
			await fxDeps.coding.transitionProposal(approvedDeps.id, "approved");
			await expectReason(
				fxDeps.service.merge({ proposalId: approvedDeps.id }),
				"dependencies_changed",
			);
		} finally {
			fxDeps.database.$client.close();
		}
	});

	test("supersedes older open proposals and rejects expired approvals without transitioning", async () => {
		const fx = await createRepoFixture();
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 2;\n");
			git(fx.worktreePath, ["add", "src/app.ts"]);
			git(fx.worktreePath, ["commit", "-m", "rev 1"]);
			const first = await fx.service.submit({ sessionId: fx.sessionId });
			await fx.service.review({ decision: "approve", proposalId: first.id });

			// Submit newer revision: older approved proposal is cancelled + audited.
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 3;\n");
			git(fx.worktreePath, ["add", "src/app.ts"]);
			git(fx.worktreePath, ["commit", "-m", "rev 2"]);
			const second = await fx.service.submit({ sessionId: fx.sessionId });
			expect((await fx.coding.getProposal(first.id))?.status).toBe("cancelled");
			expect(
				fx.audits.some(
					(a) => a.action === "workspace.proposal.supersede" && a.targetId === first.id,
				),
			).toBe(true);

			// Create a pending proposal with an expired approval: approve refuses and leaves proposal pending_approval.
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 4;\n");
			git(fx.worktreePath, ["add", "src/app.ts"]);
			git(fx.worktreePath, ["commit", "-m", "rev 3"]);
			const third = await fx.service.submit({ sessionId: fx.sessionId });
			expect((await fx.coding.getProposal(second.id))?.status).toBe("cancelled");
			const approvals = (await fx.coding.listApprovals({ taskId: fx.task.id })).filter(
				(a) => a.proposalId === third.id,
			);
			expect(approvals).toHaveLength(1);
			// Expire directly in DB.
			const expiredAt = Date.now() - 1_000;
			fx.database.$client
				.prepare("UPDATE coding_approvals SET expires_at_ms = ? WHERE id = ?")
				.run(expiredAt, approvals[0]!.id);

			await expectReason(
				fx.service.review({ decision: "approve", proposalId: third.id }),
				"approval_expired",
			);
			expect((await fx.coding.getProposal(third.id))?.status).toBe("pending_approval");
		} finally {
			fx.database.$client.close();
		}
	});

	test("never marks a merged proposal failed after HEAD moved and recovers orphaned deploying rows", async () => {
		const fx = await createRepoFixture({ baseRefMode: "sha" });
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 2;\n");
			git(fx.worktreePath, ["add", "src/app.ts"]);
			git(fx.worktreePath, ["commit", "-m", "merge me"]);
			const submitted = await fx.service.submit({ sessionId: fx.sessionId });
			await fx.service.review({ decision: "approve", proposalId: submitted.id });

			// Inject failure specifically when transitioning deploying -> deployed AFTER git merge moved HEAD.
			const failingStore = {
				approve: (id: string, by: string, note?: string) => fx.coding.approve(id, by, note),
				create: (input: ApprovalRequestInput) => fx.coding.create(input),
				createProposal: (input: Parameters<typeof fx.coding.createProposal>[0]) =>
					fx.coding.createProposal(input),
				getProposal: (id: string) => fx.coding.getProposal(id),
				getTask: (id: string) => fx.coding.getTask(id),
				listApprovals: (opts?: { readonly taskId?: string }) => fx.coding.listApprovals(opts),
				listProposals: (taskId?: string) => fx.coding.listProposals(taskId),
				reject: (id: string, by: string, note?: string) => fx.coding.reject(id, by, note),
				transitionProposal: async (
					id: string,
					toStatus: Parameters<typeof fx.coding.transitionProposal>[1],
				) => {
					if (toStatus === "deployed") throw new Error("simulated post-merge DB failure");
					return fx.coding.transitionProposal(id, toStatus);
				},
				updateTask: (id: string, patch: Parameters<typeof fx.coding.updateTask>[1]) =>
					fx.coding.updateTask(id, patch),
			};
			const faultyService = new WorkspaceProposalService({
				audit: (entry) => {
					fx.audits.push(entry);
				},
				coding: failingStore,
				database: () => fx.database,
				logger: createLogger({ level: "error" }),
				repositoryRoot: fx.repoPath,
			});

			const result = await faultyService.merge({ proposalId: submitted.id });
			expect(result.mergedCommit).not.toBe(fx.baseSha);
			// Must NOT be marked failed! Remains `deploying` for recovery.
			expect((await fx.coding.getProposal(submitted.id))?.status).toBe("deploying");

			// recover() settles it as deployed and is idempotent.
			const rec1 = await fx.service.recover();
			expect(rec1).toEqual({ settledDeployed: 1, settledFailed: 0, skipped: 0 });
			expect((await fx.coding.getProposal(submitted.id))?.status).toBe("deployed");
			const rec2 = await fx.service.recover();
			expect(rec2).toEqual({ settledDeployed: 0, settledFailed: 0, skipped: 0 });

			// Unlanded deploying proposal settles as failed with leftover MERGE_HEAD reported, not deleted.
			const unlanded = await fx.coding.createProposal({
				changedFiles: ["src/other.ts"],
				diff: "diff",
				riskAssessment: "low",
				rollbackNotes: "revert",
				sourceRevision: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
				taskId: fx.task.id,
				title: "Unlanded",
			});
			await fx.coding.transitionProposal(unlanded.id, "pending_approval");
			await fx.coding.transitionProposal(unlanded.id, "approved");
			await fx.coding.transitionProposal(unlanded.id, "deploying");
			const mergeHeadPath = join(fx.repoPath, ".git", "MERGE_HEAD");
			await fs.writeFile(mergeHeadPath, `${fx.baseSha}\n`);

			// Also create a coding_deployments-owned deploying proposal that recover() must skip.
			const deploymentOwned = await fx.coding.createProposal({
				changedFiles: ["src/dep.ts"],
				diff: "diff",
				riskAssessment: "low",
				rollbackNotes: "revert",
				sourceRevision: "cafebabecafebabecafebabecafebabecafebabe",
				taskId: fx.task.id,
				title: "Deployment owned",
			});
			await fx.coding.transitionProposal(deploymentOwned.id, "pending_approval");
			await fx.coding.transitionProposal(deploymentOwned.id, "approved");
			await fx.coding.transitionProposal(deploymentOwned.id, "deploying");
			await fx.database.insert(codingDeployments).values({
				createdAtMs: Date.now(),
				createdBy: "system",
				id: "dep-1",
				proposalId: deploymentOwned.id,
				rollbackPlan: "revert",
				sourceRevision: deploymentOwned.sourceRevision,
				status: "scheduled",
				taskId: fx.task.id,
				updatedAtMs: Date.now(),
			});

			const rec3 = await fx.service.recover();
			expect(rec3).toEqual({ settledDeployed: 0, settledFailed: 1, skipped: 1 });
			expect((await fx.coding.getProposal(unlanded.id))?.status).toBe("failed");
			expect((await fx.coding.getProposal(deploymentOwned.id))?.status).toBe("deploying");
			// MERGE_HEAD must NOT have been silently removed.
			expect(
				await fs.stat(mergeHeadPath).then(
					() => true,
					() => false,
				),
			).toBe(true);
			await fs.rm(mergeHeadPath);
			expect(
				fx.audits.some(
					(a) =>
						a.action === "workspace.proposal.recover" &&
						a.targetId === unlanded.id &&
						a.reason?.includes("MERGE_HEAD"),
				),
			).toBe(true);
		} finally {
			fx.database.$client.close();
		}
	});

	test("serializes proposal operations through the shared RepositoryLock", async () => {
		const fx = await createRepoFixture();
		const lock = new RepositoryLock();
		const service = new WorkspaceProposalService({
			coding: fx.coding,
			database: () => fx.database,
			logger: createLogger({ level: "error" }),
			repositoryLock: lock,
			repositoryRoot: fx.repoPath,
		});
		const events: string[] = [];
		let releaseHolder!: () => void;
		const holderGate = new Promise<void>((res) => {
			releaseHolder = res;
		});
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 2;\n");
			git(fx.worktreePath, ["add", "src/app.ts"]);
			git(fx.worktreePath, ["commit", "-m", "locked change"]);

			const upgradeHold = lock.runExclusive(async () => {
				events.push("upgrade:start");
				await holderGate;
				events.push("upgrade:end");
			});
			const submitWait = service.submit({ sessionId: fx.sessionId }).then((res) => {
				events.push("proposal:done");
				return res;
			});
			await Bun.sleep(25);
			expect(events).toEqual(["upgrade:start"]);
			releaseHolder();
			await Promise.all([upgradeHold, submitWait]);
			expect(events).toEqual(["upgrade:start", "upgrade:end", "proposal:done"]);
		} finally {
			releaseHolder();
			fx.database.$client.close();
		}
	});
});
