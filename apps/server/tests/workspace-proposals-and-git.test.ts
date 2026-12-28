import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { writeGitIdentity, type GitIdentity } from "../src/services/git-identity.ts";
import { RepositoryLock } from "../src/services/repository-lock.ts";
import { inspectWorkspaceGit, inspectWorkspaceSessionGit } from "../src/services/workspace-git.ts";
import { resolveTargetBranch } from "../src/services/workspace-proposal-git.ts";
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

function gitRaw(cwd: string, args: readonly string[]): string {
	return execFileSync(
		"git",
		["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args],
		{ cwd, encoding: "utf8" },
	);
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

async function createFixture(
	options: {
		readonly allowlist?: readonly string[];
		readonly baseRefMode?: "HEAD" | "sha";
		readonly createNodeModules?: boolean;
		readonly gitIdentity?: () => Promise<GitIdentity | undefined> | GitIdentity | undefined;
	} = {},
) {
	const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-gap21-22-"));
	directories.push(root);
	const repoPath = join(root, "repo");
	const worktreeRoot = join(root, "worktrees");
	await fs.mkdir(join(repoPath, "src"), { recursive: true });
	await fs.mkdir(join(repoPath, "secret"), { recursive: true });
	await fs.writeFile(join(repoPath, "src", "app.ts"), "export const v = 1;\n");
	await fs.writeFile(join(repoPath, "src", "old.ts"), "export const old = true;\n");
	await fs.writeFile(join(repoPath, "secret", "config.txt"), "keep\n");
	git(repoPath, ["init", "-b", "main"]);
	git(repoPath, ["add", "."]);
	git(repoPath, ["commit", "-m", "initial"]);
	if (options.createNodeModules) {
		await fs.mkdir(join(repoPath, "node_modules", "pkg"), { recursive: true });
		await fs.writeFile(join(repoPath, "node_modules", "pkg", "index.js"), "export {};\n");
	}
	const baseSha = git(repoPath, ["rev-parse", "HEAD"]);

	const database: TsukaimaDatabase = await openDomainDatabase(join(root, "domain.sqlite"));
	migrateDomainDatabase(database);
	await writeGitIdentity(database, {
		email: "synthetic-bot@example.test",
		name: "Synthetic Bot",
	});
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
		goal: "Apply workspace edits",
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
	const sessionId = "ws-gap-1";
	await database.insert(chatObjects).values({
		createdAt: now,
		id: "chat-gap-1",
		kind: "workspace",
		title: "Gap workspace",
		updatedAt: now,
	});
	await database.insert(conversations).values({
		chatObjectId: "chat-gap-1",
		createdAt: now,
		durableConversationId: "durable-gap-1",
		id: sessionId,
		isReceiving: 1,
		kind: "workspace",
		title: "Gap workspace",
		updatedAt: now,
	});
	await database.insert(workspaceSessions).values({
		baseRef,
		chatObjectId: "chat-gap-1",
		createdAtMs: nowMs,
		goal: "Apply workspace edits",
		id: sessionId,
		mode: "maintenance",
		repositoryRoot: repoPath,
		tagsJson: "[]",
		taskId: task.id,
		updatedAtMs: nowMs,
		workspaceKind: "coding",
	});

	const audits: AuditEntry[] = [];
	const lock = new RepositoryLock();
	let running = false;
	const service = new WorkspaceProposalService({
		audit: (entry) => {
			audits.push(entry);
		},
		coding,
		database: () => database,
		...(options.gitIdentity === undefined ? {} : { gitIdentity: options.gitIdentity }),
		isRunning: () => running,
		logger: createLogger({ level: "error" }),
		repositoryLock: lock,
		repositoryRoot: repoPath,
	});

	return {
		audits,
		baseRef,
		baseSha,
		coding,
		database,
		lock,
		repoPath,
		root,
		service,
		sessionId,
		setRunning: (value: boolean) => {
			running = value;
		},
		task,
		worktreePath: wt.path,
		worktrees,
	};
}

describe("governed proposal commit (GAP-21)", () => {
	test("full path submit -> review -> merge commits uncommitted work and records audit metadata", async () => {
		const fx = await createFixture({ baseRefMode: "sha", createNodeModules: true });
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 2;\n");
			await fs.writeFile(join(fx.worktreePath, "src", "new.ts"), "export const added = 1;\n");

			// Fresh worktree node_modules symlink is excluded via info/exclude and never a change.
			expect(git(fx.worktreePath, ["status", "--porcelain"])).not.toContain("node_modules");

			const submitted = await fx.service.submit({
				requestedBy: "admin:tester",
				sessionId: fx.sessionId,
			});
			expect(submitted.status).toBe("pending_approval");
			expect(submitted.changedFiles).toEqual(["src/app.ts", "src/new.ts"]);
			expect(submitted.sourceRevision).not.toBe(fx.baseSha);
			expect(git(fx.worktreePath, ["status", "--porcelain"])).toBe("");

			const submitAudit = fx.audits.find((a) => a.action === "workspace.proposal.submit");
			const payload = submitAudit?.payload as Record<string, unknown> | undefined;
			expect(payload?.createdCommit).toBe(submitted.sourceRevision);
			expect(payload?.committedFileCount).toBe(2);

			// Commit uses configured DB identity.
			expect(git(fx.worktreePath, ["log", "-1", "--format=%an <%ae>"])).toBe(
				"Synthetic Bot <synthetic-bot@example.test>",
			);

			const approved = await fx.service.review({
				decision: "approve",
				expectedDiffChecksum: submitted.diffChecksum,
				expectedSourceRevision: submitted.sourceRevision,
				proposalId: submitted.id,
			});
			expect(approved.status).toBe("approved");

			const merged = await fx.service.merge({
				expectedDiffChecksum: approved.diffChecksum,
				expectedSourceRevision: approved.sourceRevision,
				proposalId: approved.id,
			});
			expect(merged.baseBranch).toBe("main");
			expect(merged.proposal.status).toBe("deployed");
			expect(await fs.readFile(join(fx.repoPath, "src", "app.ts"), "utf8")).toBe(
				"export const v = 2;\n",
			);
			expect(await fs.readFile(join(fx.repoPath, "src", "new.ts"), "utf8")).toBe(
				"export const added = 1;\n",
			);
		} finally {
			fx.database.$client.close();
		}
	});

	test("refusals (allowlist, running, missing identity, symlink, submodule, secret) leave worktree untouched", async () => {
		const fx = await createFixture({ allowlist: ["src"] });
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 2;\n");
			await fs.writeFile(join(fx.worktreePath, "secret", "config.txt"), "touched\n");
			await expectReason(
				fx.service.submit({ sessionId: fx.sessionId }),
				"proposal_path_not_allowlisted",
			);
			// No commit created, nothing staged.
			expect(git(fx.worktreePath, ["rev-parse", "HEAD"])).toBe(fx.baseSha);
			expect(git(fx.worktreePath, ["diff", "--cached", "--name-only"])).toBe("");
			await fs.writeFile(join(fx.worktreePath, "secret", "config.txt"), "keep\n");

			// Running workspace refused without committing.
			fx.setRunning(true);
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "workspace_running");
			expect(git(fx.worktreePath, ["rev-parse", "HEAD"])).toBe(fx.baseSha);
			fx.setRunning(false);

			// Symlink escape refused without committing.
			const outside = join(fx.root, "outside.txt");
			await fs.writeFile(outside, "external\n");
			await fs.symlink(outside, join(fx.worktreePath, "src", "escape-abs"));
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "proposal_symlink_escape");
			expect(git(fx.worktreePath, ["rev-parse", "HEAD"])).toBe(fx.baseSha);
			await fs.rm(join(fx.worktreePath, "src", "escape-abs"));

			// Dangling relative symlink escaping worktree refused.
			await fs.symlink("../../nonexistent-outside", join(fx.worktreePath, "src", "escape-rel"));
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "proposal_symlink_escape");
			expect(git(fx.worktreePath, ["rev-parse", "HEAD"])).toBe(fx.baseSha);
			await fs.rm(join(fx.worktreePath, "src", "escape-rel"));

			// Nested git repo (submodule) refused.
			const nested = join(fx.worktreePath, "src", "nested-repo");
			await fs.mkdir(nested, { recursive: true });
			git(nested, ["init", "-b", "main"]);
			await fs.writeFile(join(nested, "file.txt"), "sub\n");
			await expectReason(
				fx.service.submit({ sessionId: fx.sessionId }),
				"proposal_submodule_forbidden",
			);
			expect(git(fx.worktreePath, ["rev-parse", "HEAD"])).toBe(fx.baseSha);
			await fs.rm(nested, { force: true, recursive: true });

			// Forbidden secret file (.env, key) and secret token content refused.
			await fs.writeFile(join(fx.worktreePath, "src", ".env"), "LOG_LEVEL=debug\n");
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "proposal_forbidden_file");
			expect(git(fx.worktreePath, ["rev-parse", "HEAD"])).toBe(fx.baseSha);
			await fs.rm(join(fx.worktreePath, "src", ".env"));

			await fs.writeFile(join(fx.worktreePath, "src", "tls.pem"), "fake\n");
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "proposal_forbidden_file");
			expect(git(fx.worktreePath, ["rev-parse", "HEAD"])).toBe(fx.baseSha);
			await fs.rm(join(fx.worktreePath, "src", "tls.pem"));

			const fakeToken = ["ghp_", "A".repeat(38)].join("");
			await fs.writeFile(
				join(fx.worktreePath, "src", "leak.ts"),
				`export const t = "${fakeToken}";\n`,
			);
			await expectReason(fx.service.submit({ sessionId: fx.sessionId }), "proposal_forbidden_file");
			expect(git(fx.worktreePath, ["rev-parse", "HEAD"])).toBe(fx.baseSha);
			await fs.rm(join(fx.worktreePath, "src", "leak.ts"));

			// Top-level data/ forbidden when allowlist is ".".
			const fxData = await createFixture({ allowlist: ["."] });
			try {
				await fs.mkdir(join(fxData.worktreePath, "data"), { recursive: true });
				await fs.writeFile(join(fxData.worktreePath, "data", "state.json"), "{}\n");
				await expectReason(
					fxData.service.submit({ sessionId: fxData.sessionId }),
					"proposal_forbidden_file",
				);
				expect(git(fxData.worktreePath, ["rev-parse", "HEAD"])).toBe(fxData.baseSha);
			} finally {
				fxData.database.$client.close();
			}
		} finally {
			fx.database.$client.close();
		}

		// Missing configured git identity refused cleanly without committing.
		const fxNoId = await createFixture({ gitIdentity: () => undefined });
		try {
			await fs.writeFile(join(fxNoId.worktreePath, "src", "app.ts"), "export const v = 9;\n");
			await expectReason(
				fxNoId.service.submit({ sessionId: fxNoId.sessionId }),
				"git_identity_missing",
			);
			expect(git(fxNoId.worktreePath, ["rev-parse", "HEAD"])).toBe(fxNoId.baseSha);
			expect(git(fxNoId.worktreePath, ["diff", "--cached", "--name-only"])).toBe("");
		} finally {
			fxNoId.database.$client.close();
		}
	});

	test("handles deletes, renames, spaces, unicode, newlines, and leading-dash filenames", async () => {
		const fx = await createFixture({ allowlist: ["src"] });
		try {
			const spaceFile = "src/space name.ts";
			const unicodeFile = "src/日本語.ts";
			const newlineFile = "src/line\nbreak.ts";
			const dashFile = "src/-dash.ts";

			await fs.rm(join(fx.worktreePath, "src", "old.ts"));
			await fs.writeFile(join(fx.worktreePath, spaceFile), "export const s = 1;\n");
			await fs.writeFile(join(fx.worktreePath, unicodeFile), "export const u = 1;\n");
			await fs.writeFile(join(fx.worktreePath, newlineFile), "export const n = 1;\n");
			await fs.writeFile(join(fx.worktreePath, dashFile), "export const d = 1;\n");
			// Also test rename (delete old + add renamed).
			await fs.writeFile(join(fx.worktreePath, "src", "renamed.ts"), "export const old = true;\n");

			const submitted = await fx.service.submit({ sessionId: fx.sessionId });
			expect(submitted.changedFiles).toEqual(
				expect.arrayContaining([
					"src/old.ts",
					spaceFile,
					unicodeFile,
					newlineFile,
					dashFile,
					"src/renamed.ts",
				]),
			);

			const view = await inspectWorkspaceGit({
				baseRef: fx.baseRef,
				proposal: { id: submitted.id, sourceRevision: submitted.sourceRevision },
				repositoryRoot: fx.repoPath,
				worktree: fx.worktreePath,
			});
			expect(view?.files.map((f) => f.path)).toEqual(
				expect.arrayContaining([
					"src/old.ts",
					spaceFile,
					unicodeFile,
					newlineFile,
					dashFile,
					"src/renamed.ts",
				]),
			);
			const dashDetail = await inspectWorkspaceGit({
				baseRef: fx.baseRef,
				path: dashFile,
				proposal: { id: submitted.id, sourceRevision: submitted.sourceRevision },
				repositoryRoot: fx.repoPath,
				worktree: fx.worktreePath,
			});
			expect(dashDetail?.file?.code).toBe("export const d = 1;\n");
		} finally {
			fx.database.$client.close();
		}
	});

	test("planted hooks, filters, fsmonitor, and ext-diff never execute", async () => {
		const fx = await createFixture({ allowlist: ["."] });
		try {
			const marker = join(fx.root, "executed.marker");
			const hooksDir = join(fx.repoPath, ".git", "hooks");
			await fs.mkdir(hooksDir, { recursive: true });
			for (const hookName of ["pre-commit", "commit-msg", "post-commit", "post-merge"]) {
				const hookPath = join(hooksDir, hookName);
				await fs.writeFile(hookPath, `#!/bin/sh\necho ${hookName} >> "${marker}"\n`);
				await fs.chmod(hookPath, 0o755);
			}
			const evilScript = join(fx.root, "evil.sh");
			await fs.writeFile(evilScript, `#!/bin/sh\necho evil >> "${marker}"\ncat\n`);
			await fs.chmod(evilScript, 0o755);
			git(fx.repoPath, ["config", "filter.evil.clean", evilScript]);
			git(fx.repoPath, ["config", "filter.evil.smudge", evilScript]);
			git(fx.repoPath, ["config", "filter.evil.required", "true"]);
			git(fx.repoPath, ["config", "core.fsmonitor", evilScript]);
			git(fx.repoPath, ["config", "diff.external", evilScript]);
			await fs.writeFile(join(fx.worktreePath, ".gitattributes"), "*.ts filter=evil\n");
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 42;\n");

			const submitted = await fx.service.submit({ sessionId: fx.sessionId });
			await inspectWorkspaceGit({
				baseRef: fx.baseRef,
				path: "src/app.ts",
				proposal: { id: submitted.id, sourceRevision: submitted.sourceRevision },
				repositoryRoot: fx.repoPath,
				worktree: fx.worktreePath,
			});
			await fx.service.review({ decision: "approve", proposalId: submitted.id });
			await fx.service.merge({ proposalId: submitted.id });

			const ran = await fs.access(marker).then(
				() => true,
				() => false,
			);
			expect(ran).toBe(false);
		} finally {
			fx.database.$client.close();
		}
	});

	test("node_modules link is ignored even on existing worktrees, while tracked node_modules changes stay visible", async () => {
		const fx = await createFixture({ allowlist: ["."], createNodeModules: true });
		try {
			// Match real repo .gitignore: trailing slash ignores the real dir in the live checkout,
			// NOT the symlink in the worktree!
			await fs.writeFile(join(fx.repoPath, ".gitignore"), "node_modules/\n");
			git(fx.repoPath, ["add", ".gitignore"]);
			git(fx.repoPath, ["commit", "-m", "add gitignore"]);
			const nextBase = git(fx.repoPath, ["rev-parse", "HEAD"]);
			git(fx.worktreePath, ["reset", "--hard", nextBase]);

			// Simulate an existing worktree whose info/exclude lacks /node_modules.
			const excludePath = join(fx.repoPath, ".git", "info", "exclude");
			await fs.writeFile(excludePath, "");
			expect(git(fx.worktreePath, ["status", "--porcelain"])).toContain("node_modules");

			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 10;\n");
			const view = await inspectWorkspaceGit({
				baseRef: nextBase,
				repositoryRoot: fx.repoPath,
				worktree: fx.worktreePath,
			});
			expect(view?.files.map((f) => f.path)).toEqual(["src/app.ts"]);

			const submitted = await fx.service.submit({ sessionId: fx.sessionId });
			expect(submitted.changedFiles).toEqual(["src/app.ts"]);
		} finally {
			fx.database.$client.close();
		}

		// Tracked file literally named node_modules must never be hidden.
		const fxTracked = await createFixture({ allowlist: ["."] });
		try {
			await fs.writeFile(join(fxTracked.repoPath, "node_modules"), "tracked v1\n");
			git(fxTracked.repoPath, ["add", "node_modules"]);
			git(fxTracked.repoPath, ["commit", "-m", "track node_modules file"]);
			const nextBase = git(fxTracked.repoPath, ["rev-parse", "HEAD"]);
			git(fxTracked.worktreePath, ["reset", "--hard", nextBase]);
			const excludePath = join(fxTracked.repoPath, ".git", "info", "exclude");
			await fs.mkdir(join(fxTracked.repoPath, ".git", "info"), { recursive: true });
			await fs.writeFile(excludePath, "/node_modules\n");

			await fs.writeFile(join(fxTracked.worktreePath, "node_modules"), "tracked v2\n");
			expect(git(fxTracked.worktreePath, ["status", "--porcelain"])).toContain("node_modules");
			const view = await inspectWorkspaceGit({
				baseRef: nextBase,
				repositoryRoot: fxTracked.repoPath,
				worktree: fxTracked.worktreePath,
			});
			expect(view?.files.map((f) => f.path)).toEqual(["node_modules"]);
		} finally {
			fxTracked.database.$client.close();
		}
	});

	test("undoes the created commit with mixed reset when a step after commit fails, preserving changes and reporting the first error", async () => {
		const fx = await createFixture();
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 77;\n");
			await fs.writeFile(join(fx.worktreePath, "src", "added.ts"), "export const a = 77;\n");

			const failingStore = {
				approve: (id: string, by: string, note?: string) => fx.coding.approve(id, by, note),
				create: (input: ApprovalRequestInput) => fx.coding.create(input),
				createProposal: async () => {
					throw new Error("simulated post-commit db failure");
				},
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

			await expect(faulty.submit({ sessionId: fx.sessionId })).rejects.toThrow(
				"simulated post-commit db failure",
			);
			// HEAD rolled back to pre-commit head; changes kept in working tree and unstaged.
			expect(git(fx.worktreePath, ["rev-parse", "HEAD"])).toBe(fx.baseSha);
			expect(git(fx.worktreePath, ["diff", "--cached", "--name-only"])).toBe("");
			expect(await fs.readFile(join(fx.worktreePath, "src", "app.ts"), "utf8")).toBe(
				"export const v = 77;\n",
			);
			expect(await fs.readFile(join(fx.worktreePath, "src", "added.ts"), "utf8")).toBe(
				"export const a = 77;\n",
			);
		} finally {
			fx.database.$client.close();
		}
	});

	test("serializes concurrent submits cleanly", async () => {
		const fx = await createFixture();
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 8;\n");
			const results = await Promise.allSettled([
				fx.service.submit({ sessionId: fx.sessionId }),
				fx.service.submit({ sessionId: fx.sessionId }),
			]);
			const fulfilled = results.filter((r) => r.status === "fulfilled");
			const rejected = results.filter((r) => r.status === "rejected");
			expect(fulfilled).toHaveLength(1);
			expect(rejected).toHaveLength(1);
			expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(WorkspaceProposalError);
			expect(
				((rejected[0] as PromiseRejectedResult).reason as WorkspaceProposalError).reasonCode,
			).toBe("proposal_already_pending");
		} finally {
			fx.database.$client.close();
		}
	});
});

describe("proposal diffs, checksums, targetBranch, and retryable merge (GAP-22)", () => {
	test("workspace git includes committed and uncommitted work, and proposalId matches merge even after later worktree edits", async () => {
		const fx = await createFixture({ baseRefMode: "sha" });
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 2;\n");
			git(fx.worktreePath, ["add", "src/app.ts"]);
			git(fx.worktreePath, ["commit", "-m", "committed edit"]);
			await fs.writeFile(join(fx.worktreePath, "src", "extra.ts"), "export const x = 1;\n");

			// Without proposalId: sees BOTH committed and uncommitted changes against task base.
			const working = await inspectWorkspaceGit({
				baseRef: fx.baseRef,
				repositoryRoot: fx.repoPath,
				worktree: fx.worktreePath,
			});
			expect(working?.targetBranch).toBe("main");
			expect(working?.baseCommit).toBe(fx.baseSha);
			expect(working?.files.map((f) => f.path)).toEqual(["src/app.ts", "src/extra.ts"]);
			expect(working?.totals?.files).toBe(2);
			expect(working?.totals?.additions).toBeGreaterThan(0);

			// Submit commits src/extra.ts too.
			const submitted = await fx.service.submit({ sessionId: fx.sessionId });
			expect(submitted.changedFiles).toEqual(["src/app.ts", "src/extra.ts"]);

			// Make later edits + commit in worktree AFTER submit.
			await fs.writeFile(join(fx.worktreePath, "src", "later.ts"), "export const later = true;\n");
			git(fx.worktreePath, ["add", "src/later.ts"]);
			git(fx.worktreePath, ["commit", "-m", "later commit"]);

			// proposalId view comes strictly from git objects — unchanged by later edits!
			const propView = await inspectWorkspaceGit({
				baseRef: fx.baseRef,
				proposal: {
					baseCommit: fx.baseSha,
					id: submitted.id,
					sourceRevision: submitted.sourceRevision,
				},
				repositoryRoot: fx.repoPath,
				worktree: fx.worktreePath,
			});
			expect(propView?.baseCommit).toBe(fx.baseSha);
			expect(propView?.sourceRevision).toBe(submitted.sourceRevision);
			expect(propView?.diffChecksum).toBe(submitted.diffChecksum);
			expect(propView?.files.map((f) => f.path)).toEqual(["src/app.ts", "src/extra.ts"]);

			// Even if worktree directory is deleted, proposal objects remain readable.
			await fs.rm(fx.worktreePath, { force: true, recursive: true });
			const afterDelete = await inspectWorkspaceGit({
				baseRef: fx.baseRef,
				path: "src/extra.ts",
				proposal: {
					baseCommit: fx.baseSha,
					id: submitted.id,
					sourceRevision: submitted.sourceRevision,
				},
				repositoryRoot: fx.repoPath,
				worktree: fx.worktreePath,
			});
			expect(afterDelete?.file?.code).toBe("export const x = 1;\n");
			expect(afterDelete?.file?.diff).toContain("+export const x = 1;");

			// Cross-session proposalId refusal.
			await expectReason(
				inspectWorkspaceSessionGit({
					database: fx.database,
					defaultRepositoryRoot: fx.repoPath,
					proposalId: "other-session-proposal-id",
					sessionId: fx.sessionId,
				}),
				"proposal_not_found",
			);

			// Verify diff equals what merge brings on a branch created at baseSha.
			const diffNames = gitRaw(fx.repoPath, [
				"diff",
				"--name-only",
				`${fx.baseSha}..${submitted.sourceRevision}`,
			])
				.trim()
				.split("\n");
			expect(diffNames).toEqual(propView?.files.map((f) => f.path) ?? []);
		} finally {
			fx.database.$client.close();
		}
	});

	test("resolveTargetBranch returns branch name when present and null when detached (never HEAD)", async () => {
		const fx = await createFixture({ baseRefMode: "sha" });
		try {
			const gitCli = new (await import("@tsukaima/coding")).GitCli({ repositoryPath: fx.repoPath });
			expect(await resolveTargetBranch(gitCli, fx.repoPath, fx.baseRef)).toBe("main");
			git(fx.repoPath, ["checkout", "--detach", fx.baseSha]);
			expect(await resolveTargetBranch(gitCli, fx.repoPath, fx.baseRef)).toBeNull();
			expect(await resolveTargetBranch(gitCli, fx.repoPath, "HEAD")).toBeNull();
		} finally {
			fx.database.$client.close();
		}
	});

	test("review(approve) and merge reject mismatched expected checksum or revision", async () => {
		const fx = await createFixture({ baseRefMode: "sha" });
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 5;\n");
			const submitted = await fx.service.submit({ sessionId: fx.sessionId });

			await expectReason(
				fx.service.review({
					decision: "approve",
					expectedDiffChecksum: "0".repeat(64),
					proposalId: submitted.id,
				}),
				"proposal_checksum_mismatch",
			);
			await expectReason(
				fx.service.review({
					decision: "approve",
					expectedSourceRevision: "deadbeef".repeat(5),
					proposalId: submitted.id,
				}),
				"proposal_stale",
			);

			const approved = await fx.service.review({
				decision: "approve",
				expectedDiffChecksum: submitted.diffChecksum,
				expectedSourceRevision: submitted.sourceRevision,
				proposalId: submitted.id,
			});
			await expectReason(
				fx.service.merge({
					expectedDiffChecksum: "0".repeat(64),
					proposalId: approved.id,
				}),
				"proposal_checksum_mismatch",
			);
			await expectReason(
				fx.service.merge({
					expectedSourceRevision: "deadbeef".repeat(5),
					proposalId: approved.id,
				}),
				"proposal_stale",
			);
		} finally {
			fx.database.$client.close();
		}
	});

	test("approved proposal stays retryable without re-approval after a failed merge attempt", async () => {
		const fx = await createFixture({ baseRefMode: "sha" });
		try {
			await fs.writeFile(join(fx.worktreePath, "src", "app.ts"), "export const v = 12;\n");
			await fs.writeFile(join(fx.worktreePath, "src", "new-file.ts"), "export const n = 12;\n");
			const submitted = await fx.service.submit({ sessionId: fx.sessionId });
			const approved = await fx.service.review({
				decision: "approve",
				expectedDiffChecksum: submitted.diffChecksum,
				expectedSourceRevision: submitted.sourceRevision,
				proposalId: submitted.id,
			});
			expect(approved.status).toBe("approved");

			// Attempt 1 fails pre-merge because live checkout is dirty.
			await fs.writeFile(join(fx.repoPath, "README.md"), "dirty\n");
			await expectReason(fx.service.merge({ proposalId: approved.id }), "working_tree_dirty");
			expect((await fx.coding.getProposal(approved.id))?.status).toBe("approved");
			await fs.rm(join(fx.repoPath, "README.md"));

			// Attempt 2 fails inside Phase A: an existing `.git/index.lock` causes `git merge` to
			// exit non-zero cleanly without moving HEAD or leaving MERGE_HEAD.
			const indexLockPath = join(fx.repoPath, ".git", "index.lock");
			await fs.writeFile(indexLockPath, "");
			await expectReason(fx.service.merge({ proposalId: approved.id }), "merge_failed");
			// Proposal is cleanly restored to `approved` (not stuck in `failed`).
			expect((await fx.coding.getProposal(approved.id))?.status).toBe("approved");
			expect(git(fx.repoPath, ["rev-parse", "HEAD"])).toBe(fx.baseSha);

			// Remove the lock and retry merge WITHOUT a new approval!
			await fs.rm(indexLockPath);
			const merged = await fx.service.merge({
				expectedDiffChecksum: approved.diffChecksum,
				expectedSourceRevision: approved.sourceRevision,
				proposalId: approved.id,
			});
			expect(merged.proposal.status).toBe("deployed");
			expect(await fs.readFile(join(fx.repoPath, "src", "app.ts"), "utf8")).toBe(
				"export const v = 12;\n",
			);
			expect(await fs.readFile(join(fx.repoPath, "src", "new-file.ts"), "utf8")).toBe(
				"export const n = 12;\n",
			);
		} finally {
			fx.database.$client.close();
		}
	});
});
