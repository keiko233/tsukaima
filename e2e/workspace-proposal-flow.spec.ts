import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { readStackRuntime, repositoryRoot } from "./stack.ts";

function git(cwd: string, args: readonly string[]): string {
	return execFileSync(
		"git",
		["-c", "user.name=E2E Bot", "-c", "user.email=e2e-bot@example.invalid", ...args],
		{ cwd, encoding: "utf8" },
	).trim();
}

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			if (address === null || typeof address === "string") {
				server.close();
				reject(new Error("Could not allocate port"));
				return;
			}
			const port = address.port;
			server.close(() => resolve(port));
		});
	});
}

async function waitForReady(url: string, timeoutMs = 45_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(url);
			if (res.status === 204) return;
		} catch {
			// Server still starting.
		}
		await new Promise((r) => setTimeout(r, 250));
	}
	throw new Error(`Timed out waiting for ${url}`);
}

async function stopProcess(child: ChildProcess | undefined): Promise<void> {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	child.kill("SIGTERM");
	const exited = await Promise.race([
		new Promise<boolean>((r) => child.once("exit", () => r(true))),
		new Promise<boolean>((r) => setTimeout(() => r(false), 3_000)),
	]);
	if (!exited) child.kill("SIGKILL");
}

function seedWorkspaceViaBun(input: {
	readonly baseSha: string;
	readonly dataDir: string;
	readonly repoPath: string;
	readonly worktreeRoot: string;
}): void {
	const script = `
		import { promises as fs } from "node:fs";
		import { join } from "node:path";
		import { DomainCodingStore, WorktreeManager } from "./packages/coding/src/index.ts";
		import { chatObjects, conversations, openDomainDatabase, workspaceSessions } from "./packages/db/src/index.ts";
		import { writeGitIdentity } from "./apps/server/src/services/git-identity.ts";

		const input = JSON.parse(process.argv[1]);
		const db = await openDomainDatabase(join(input.dataDir, "domain.sqlite"));
		try {
			await writeGitIdentity(db, {
				email: "synthetic-prop@example.invalid",
				name: "Synthetic Proposal Bot",
			});
			const coding = new DomainCodingStore(() => db);
			const task = await coding.createTask({
				baseRef: input.baseSha,
				constraints: {
					allowedCommands: ["bun", "git"],
					maxOutputBytes: 64 * 1024,
					pathAllowlist: ["src"],
					timeoutMs: 60_000,
				},
				goal: "Update version to 2",
				mode: "maintenance",
				sourceConversationId: "webui-admin",
			});
			const worktrees = new WorktreeManager({
				pathAllowlist: task.constraints.pathAllowlist,
				repositoryPath: input.repoPath,
				worktreeRoot: input.worktreeRoot,
			});
			const wt = await worktrees.create(task.id, input.baseSha);
			await fs.writeFile(join(wt.path, "src", "app.ts"), "export const version = 2;\\n");
			await coding.updateTask(task.id, { status: "in_progress", worktreePath: wt.path });

			const nowMs = Date.now();
			const nowIso = new Date(nowMs).toISOString();
			db.insert(chatObjects).values({
				createdAt: nowIso,
				id: "chat-e2e-prop",
				kind: "workspace",
				title: "Temp repo proposal test",
				updatedAt: nowIso,
			}).run();
			db.insert(conversations).values({
				chatObjectId: "chat-e2e-prop",
				createdAt: nowIso,
				durableConversationId: "durable-e2e-prop",
				id: "ws-e2e-prop",
				isReceiving: 1,
				kind: "workspace",
				title: "Temp repo proposal test",
				updatedAt: nowIso,
			}).run();
			db.insert(workspaceSessions).values({
				baseRef: input.baseSha,
				chatObjectId: "chat-e2e-prop",
				createdAtMs: nowMs,
				goal: "Update version to 2",
				id: "ws-e2e-prop",
				mode: "maintenance",
				repositoryRoot: input.repoPath,
				tagsJson: "[]",
				taskId: task.id,
				updatedAtMs: nowMs,
				workspaceKind: "coding",
			}).run();
		} finally {
			db.$client?.close?.();
		}
	`;
	execFileSync("bun", ["-e", script, JSON.stringify(input)], {
		cwd: repositoryRoot,
		encoding: "utf8",
	});
}

test("submits, reviews proposalId diff, and merges against real server and temp git repo", async ({
	page,
}) => {
	const stack = await readStackRuntime();
	const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-e2e-proposal-"));
	const repoPath = join(root, "repo");
	const dataDir = join(root, "data");
	const worktreeRoot = join(dataDir, "worktrees");
	const port = await freePort();
	const isolatedUrl = `http://127.0.0.1:${port}`;
	const username = `e2e_prop_${randomUUID().replaceAll("-", "").slice(0, 8)}`;
	const password = randomBytes(18).toString("base64url");
	const authSecret = randomBytes(48).toString("base64url");
	let server: ChildProcess | undefined;

	try {
		await fs.mkdir(join(repoPath, "src"), { recursive: true });
		await fs.writeFile(join(repoPath, "src", "app.ts"), "export const version = 1;\n");
		git(repoPath, ["init", "-b", "main"]);
		git(repoPath, ["add", "."]);
		git(repoPath, ["commit", "-m", "initial commit"]);
		const baseSha = git(repoPath, ["rev-parse", "HEAD"]);

		const env: Record<string, string> = {
			HOME: process.env.HOME ?? root,
			NODE_ENV: "test",
			PATH: process.env.PATH ?? "",
			TSUKAIMA_ADMIN_PASSWORD: password,
			TSUKAIMA_ADMIN_USERNAME: username,
			TSUKAIMA_AUTH_SECRET: authSecret,
			TSUKAIMA_DATA_DIR: dataDir,
			TSUKAIMA_HOST: "127.0.0.1",
			TSUKAIMA_LOG_LEVEL: "warn",
			TSUKAIMA_PORT: String(port),
			TSUKAIMA_PUBLIC_URL: isolatedUrl,
			TSUKAIMA_REPOSITORY_ROOT: repoPath,
			TSUKAIMA_TRUSTED_ORIGINS: `${stack.webUrl},${isolatedUrl}`,
			TSUKAIMA_TRUSTED_PROXIES: "127.0.0.1",
			TSUKAIMA_WEB_ORIGIN: stack.webUrl,
		};
		server = spawn("bun", ["apps/server/src/main.ts"], {
			cwd: repositoryRoot,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		// Liveness comes before the administrator account exists; readiness does not.
		await waitForReady(`${isolatedUrl}/readyz`);

		// Sign in to the isolated real server.
		const loginRes = await fetch(`${isolatedUrl}/api/auth/sign-in/username`, {
			body: JSON.stringify({ password, username }),
			headers: { "content-type": "application/json", origin: stack.webUrl },
			method: "POST",
		});
		expect(loginRes.ok).toBe(true);
		const cookie =
			(loginRes.headers.getSetCookie?.()[0] ?? loginRes.headers.get("set-cookie") ?? "").split(
				";",
			)[0] ?? "";
		expect(cookie.length).toBeGreaterThan(0);

		// Seed a real coding workspace, task, git identity, and uncommitted worktree change via Bun.
		seedWorkspaceViaBun({ baseSha, dataDir, repoPath, worktreeRoot });

		// Proxy WebUI RPC calls to the isolated real server backed by our temporary git repo.
		await page.route("**/rpc/admin/**", async (route) => {
			const reqUrl = new URL(route.request().url());
			const target = `${isolatedUrl}${reqUrl.pathname}${reqUrl.search}`;
			const headers: Record<string, string> = {
				...route.request().headers(),
				cookie,
				origin: stack.webUrl,
			};
			Reflect.deleteProperty(headers, "host");
			const response = await route.fetch({ headers, url: target });
			await route.fulfill({ response });
		});

		const gitRequests: Array<{ proposalId?: string | undefined }> = [];
		page.on("request", (req) => {
			if (req.url().includes("/admin/workspace/git")) {
				try {
					const body = JSON.parse(req.postData() ?? "{}") as { json?: { proposalId?: string } };
					gitRequests.push({ proposalId: body.json?.proposalId });
				} catch {
					// Ignore non-JSON.
				}
			}
		});

		await page.goto(new URL("/workspace/ws-e2e-prop", stack.webUrl).toString());
		await expect(page.getByRole("heading", { name: "Temp repo proposal test" })).toBeVisible();

		// B4: Uncommitted worktree change surfaces Submit for review.
		const submitBtn = page.getByRole("button", { name: /Submit for review|提交审核/u });
		await expect(submitBtn).toBeVisible();
		await expect(submitBtn).toBeEnabled();
		await submitBtn.click();
		await expect(submitBtn).toHaveCount(0);

		// B5: Open change review and confirm proposal diff loads via proposalId.
		await page.goto(
			new URL("/workspace/ws-e2e-prop?view=changes&file=src%2Fapp.ts", stack.webUrl).toString(),
		);
		await expect(page.getByTestId("workspace-diff-scroller")).toBeVisible();
		await expect.poll(() => gitRequests.some((r) => Boolean(r.proposalId))).toBe(true);
		await expect(page.getByTestId("workspace-diff-scroller")).not.toContainText("diff --git");
		await expect(page.getByTestId("workspace-diff-scroller")).toContainText(
			"export const version = 2;",
		);

		// W5 & P-WS-16: Approve and merge names real branch `main` (never HEAD) and the file list.
		await page.getByRole("button", { name: /Approve and merge|批准并合并/u }).click();
		const dialog = page.getByRole("alertdialog");
		await expect(dialog).toBeVisible();
		await expect(dialog).toContainText("main");
		await expect(dialog).toContainText("src/app.ts");
		await dialog.getByRole("button", { name: /Approve and merge|批准并合并/u }).click();
		await expect(dialog).toHaveCount(0);

		// Real git repo received the merged commit.
		const mergedContent = git(repoPath, ["show", "main:src/app.ts"]);
		expect(mergedContent).toBe("export const version = 2;");
	} finally {
		await stopProcess(server);
		await fs.rm(root, { force: true, recursive: true }).catch(() => undefined);
	}
});
