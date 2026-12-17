import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, asc, eq } from "drizzle-orm";
import type { MemoryStatus, MemoryVfsPatchOperation } from "@tsukaima/contracts";
import {
	chatObjects,
	conversations,
	goals,
	memories,
	memoryVfsNodes,
	memoryVfsRevisions,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
	users,
} from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import { createLogger } from "../src/logging.ts";
import { ConversationPolicyService } from "../src/services/conversation-policy.ts";
import { GoalRepository, type CreateGoalRowInput } from "../src/services/goals/goal-repository.ts";
import { MemoryService } from "../src/services/memory-service.ts";
const directories: string[] = [];
const logger = createLogger({ level: "error" });
const BASE_TIME = Date.parse("2026-12-18T00:00:00.000Z");
afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});
interface Harness {
	readonly audits: AuditEntry[];
	readonly db: TsukaimaDatabase;
	readonly directory: string;
	readonly memory: MemoryService;
	readonly policy: ConversationPolicyService;
	readonly repo: GoalRepository;
	advance(ms: number): void;
}
async function setupHarness(): Promise<Harness> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-goal-notebook-vfs-"));
	directories.push(directory);
	const db = await openDomainDatabase(join(directory, "domain.sqlite"));
	migrateDomainDatabase(db);
	const audits: AuditEntry[] = [];
	let nowMs = BASE_TIME;
	const policy = new ConversationPolicyService({
		database: () => db,
		host: () => undefined,
		logger,
	});
	const memory = new MemoryService({
		audit: async (entry) => {
			audits.push(entry);
		},
		database: () => db,
		logger,
		now: () => new Date(nowMs),
		policyService: policy,
	});
	await db.insert(users).values([
		{ displayName: "Test Admin", id: "user-10001", kind: "human" },
		{ displayName: "Test Member", id: "user-20001", kind: "human" },
	]);
	return {
		advance(ms) {
			nowMs += ms;
		},
		audits,
		db,
		directory,
		memory,
		policy,
		repo: new GoalRepository(() => db),
	};
}
async function dispose(harness: Harness): Promise<void> {
	await harness.db.$client.close();
	await fs.rm(harness.directory, { force: true, recursive: true });
	const index = directories.indexOf(harness.directory);
	if (index >= 0) directories.splice(index, 1);
}
async function seedChat(
	db: TsukaimaDatabase,
	id: string,
	kind: "private" | "group" | "webui" | "workspace",
	title: string,
	chatObjectId?: string,
): Promise<void> {
	if (chatObjectId !== undefined)
		await db.insert(chatObjects).values({ id: chatObjectId, kind, title });
	await db.insert(conversations).values({
		...(chatObjectId === undefined ? {} : { chatObjectId }),
		durableConversationId: `durable-${id}`,
		id,
		isReceiving: chatObjectId === undefined ? 0 : 1,
		kind,
		title,
	});
}
const budget: CreateGoalRowInput["budget"] = {
	maxActions: 10,
	maxConsecutiveFailures: 3,
	maxCostUsd: 1,
	maxIdleMs: 60_000,
	maxModelTurns: 10,
	maxWallTimeMs: 60_000,
};
const stopPolicy: CreateGoalRowInput["stopPolicy"] = {
	mode: "complete_when_done",
	onBudgetExhausted: "pause",
	pauseOnHumanTakeover: true,
};
interface GoalOptions {
	readonly originChatKind?: string | undefined;
	readonly ownerIsAdmin?: boolean | undefined;
	readonly ownerUserId?: string | null | undefined;
	readonly parent?: { readonly chatObjectId: string; readonly sessionId: string } | undefined;
}
function createGoal(repo: GoalRepository, notebook: string, options: GoalOptions = {}) {
	const admin = options.ownerIsAdmin !== false;
	return repo.create({
		adapterKind: "device",
		allowedCapabilities: ["device.control"],
		budget,
		checklist: [],
		constraints: [],
		notebook,
		objective: "Synthetic Tactics notebook objective",
		ownership: {
			originChatKind: options.originChatKind ?? "private",
			ownerDisplayName: admin ? "Test Admin" : "Test Member",
			ownerIsAdmin: admin,
			ownerPlatformId: admin ? "10001" : "20001",
			ownerUserId: options.ownerUserId === undefined ? "user-10001" : options.ownerUserId,
		},
		parentChatObjectId: options.parent?.chatObjectId ?? null,
		parentSessionId: options.parent?.sessionId ?? null,
		stage: "operating",
		stopPolicy,
		targetId: "android:synthetic-pad",
		title: "Synthetic Tactics",
	}).goal;
}
type PatchExtra = Partial<
	Record<"content" | "expiresAt" | "heading" | "newText" | "oldText" | "summary", string>
> & { readonly confidence?: number };
function patch(
	harness: Harness,
	sessionId: string,
	path: string,
	operation: MemoryVfsPatchOperation,
	extra: PatchExtra = {},
) {
	return harness.memory.vfs.patch({ operation, path, sessionId, ...extra });
}
async function patchStatus(
	harness: Harness,
	sessionId: string,
	path: string,
	operation: MemoryVfsPatchOperation,
	extra: PatchExtra = {},
	expected: MemoryStatus = "active",
): Promise<void> {
	expect((await patch(harness, sessionId, path, operation, extra)).status).toBe(expected);
}
async function expectDenied(
	harness: Harness,
	sessionId: string,
	path: string,
	message: string | RegExp,
): Promise<AuditEntry[]> {
	const before = harness.audits.length;
	await expect(
		patch(harness, sessionId, path, "create", { content: "# Synthetic denied write" }),
	).rejects.toThrow(message);
	return harness.audits.slice(before);
}
async function treePaths(harness: Harness, sessionId: string, pathPrefix?: string) {
	return (
		await harness.memory.vfs.tree({
			...(pathPrefix === undefined ? {} : { pathPrefix }),
			sessionId,
		})
	).map((entry) => entry.mountPath);
}
async function grepPaths(harness: Harness, sessionId: string, query: string, pathPrefix?: string) {
	return (
		await harness.memory.vfs.grep({
			...(pathPrefix === undefined ? {} : { pathPrefix }),
			query,
			sessionId,
		})
	).map((entry) => entry.mountPath);
}
function deniedAuditsFor(audits: readonly AuditEntry[], sessionId: string): AuditEntry[] {
	return audits.filter((entry) => {
		const payload = entry.payload as { conversationId?: string } | undefined;
		return entry.action === "memory.tool.denied" && payload?.conversationId === sessionId;
	});
}
describe("Goal notebook VFS", () => {
	test("writes its own notebook with active revisions, goal provenance, fact kind and pinned index", async () => {
		const harness = await setupHarness();
		try {
			await seedChat(
				harness.db,
				"session-parent-private",
				"private",
				"Synthetic Parent",
				"chat-parent",
			);
			const goal = createGoal(harness.repo, "alpha", {
				parent: { chatObjectId: "chat-parent", sessionId: "session-parent-private" },
			});
			await harness.policy.update({
				conversationId: goal.sessionId,
				policy: { memoryReviewRequired: true },
				scope: "conversation",
			});
			const root = "/projects/goal-alpha";
			const index = `${root}/index.md`;
			const logPath = `${root}/log/${goal.id}.md`;
			const steps: Array<[string, MemoryVfsPatchOperation, PatchExtra]> = [
				[
					index,
					"create",
					{ content: "# Synthetic Tactics\n\n## Strategy\n\n- scout", summary: "Synthetic index" },
				],
				[index, "append", { content: "## Updates\n\n- banked a skill point" }],
				[index, "replace_section", { content: "- revised strategy", heading: "Strategy" }],
				[index, "replace_text", { newText: "- final strategy", oldText: "- revised strategy" }],
				[`${root}/ui/home.md`, "create", { content: "# Home\n\n- pad home screen" }],
				[logPath, "create", { content: "# Synthetic log\n\n- started" }],
				[logPath, "append", { content: "- checkpoint saved" }],
				[`${root}/todo/x.md`, "create", { content: "# Synthetic todo\n\n- verify pad state" }],
			];
			for (const [path, operation, extra] of steps) {
				await patchStatus(harness, goal.sessionId, path, operation, extra);
			}
			await patchStatus(harness, goal.sessionId, `${root}/ui/home.md`, "delete", {}, "revoked");
			// A model-supplied decay or expiry must not erase a playbook note.
			await patchStatus(harness, goal.sessionId, `${root}/pitfalls.md`, "create", {
				confidence: 0.2,
				content: "# Pitfalls\n\n- avoid the loading screen",
				expiresAt: "2026-01-01T00:00:00.000Z",
			});
			const pitfalls = await harness.db
				.select()
				.from(memoryVfsNodes)
				.where(
					and(eq(memoryVfsNodes.ownerId, "goal-alpha"), eq(memoryVfsNodes.vfsPath, "pitfalls.md")),
				);
			expect({ confidence: pitfalls[0]?.confidence, expiresAt: pitfalls[0]?.expiresAt }).toEqual({
				confidence: 1,
				expiresAt: null,
			});
			await harness.db
				.delete(memoryVfsNodes)
				.where(
					and(eq(memoryVfsNodes.ownerId, "goal-alpha"), eq(memoryVfsNodes.vfsPath, "pitfalls.md")),
				);
			const nodes = await harness.db
				.select()
				.from(memoryVfsNodes)
				.where(eq(memoryVfsNodes.ownerId, "goal-alpha"))
				.orderBy(asc(memoryVfsNodes.vfsPath));
			expect(nodes.map((node) => node.vfsPath).toSorted()).toEqual([
				"index.md",
				`log/${goal.id}.md`,
				"todo/x.md",
				"ui/home.md",
			]);
			expect(nodes.every((node) => node.kind === "fact" && node.confidence === 1)).toBe(true);
			const indexNode = nodes.find((node) => node.vfsPath === "index.md");
			expect(indexNode?.pinned).toBe(1);
			const revisions = await harness.db
				.select()
				.from(memoryVfsRevisions)
				.orderBy(asc(memoryVfsRevisions.createdAt), asc(memoryVfsRevisions.revision));
			expect(revisions.every((revision) => revision.actorId === goal.id)).toBe(true);
			expect(
				revisions
					.filter((revision) => revision.nodeId === indexNode?.id)
					.map((revision) => revision.operation),
			).toEqual(["create", "append", "replace_section", "replace_text"]);
		} finally {
			await dispose(harness);
		}
	});
	test("denies other notebooks, non-admin Goals, parent-disabled memory, chat project and workspace writes", async () => {
		const harness = await setupHarness();
		try {
			const goal = createGoal(harness.repo, "alpha");
			createGoal(harness.repo, "beta");
			const attempts = [
				{ message: "A Goal may only write its own notebook.", path: "/projects/goal-beta/x.md" },
				{ message: "only write its own notebook", path: "/global/x.md" },
				{ message: "only write its own notebook", path: "/persona/x.md" },
				{ message: "only write its own notebook", path: "/users/user-10001/x.md" },
				{ message: "only write its own notebook", path: "/chat/x.md" },
			];
			for (const attempt of attempts) {
				const added = await expectDenied(harness, goal.sessionId, attempt.path, attempt.message);
				expect(
					added.some(
						(entry) =>
							entry.action === "memory.tool.denied" &&
							(entry.payload as { sessionKind?: string }).sessionKind === "goal",
					),
				).toBe(true);
			}
			expect(deniedAuditsFor(harness.audits, goal.sessionId)).toHaveLength(attempts.length);
			expect(await harness.db.select().from(memoryVfsNodes)).toHaveLength(0);
			const memberGoal = createGoal(harness.repo, "member-notes");
			await harness.db.update(goals).set({ ownerIsAdmin: 0 }).where(eq(goals.id, memberGoal.id));
			await expectDenied(
				harness,
				memberGoal.sessionId,
				"/projects/goal-member-notes/x.md",
				"Goal notebooks require an admin-owned Goal.",
			);
			expect(deniedAuditsFor(harness.audits, memberGoal.sessionId)).toHaveLength(1);
			await seedChat(harness.db, "session-private", "private", "Synthetic Private", "chat-private");
			await expectDenied(
				harness,
				"session-private",
				"/projects/goal-alpha/x.md",
				"Project VFS mounts are not writable from chat sessions.",
			);
			expect(deniedAuditsFor(harness.audits, "session-private")).toHaveLength(1);
			await seedChat(harness.db, "session-workspace", "workspace", "Synthetic Workspace");
			await expectDenied(
				harness,
				"session-workspace",
				"/chat/x.md",
				"Scoped Memory VFS is isolated from workspace sessions.",
			);
			const workspaceAudits = deniedAuditsFor(harness.audits, "session-workspace").length;
			await seedChat(
				harness.db,
				"session-parent-off",
				"private",
				"Synthetic Parent Off",
				"chat-parent-off",
			);
			await harness.policy.update({
				conversationId: "session-parent-off",
				policy: { memoryEnabled: false },
				scope: "conversation",
			});
			const parentGoal = createGoal(harness.repo, "parent-off", {
				parent: { chatObjectId: "chat-parent-off", sessionId: "session-parent-off" },
			});
			await expectDenied(
				harness,
				parentGoal.sessionId,
				"/projects/goal-parent-off/x.md",
				"Memory is disabled for this conversation.",
			);
			const parentAudits = deniedAuditsFor(harness.audits, parentGoal.sessionId).length;
			// Mount resolution rejects these sessions before the patch-level denial audit; the plugin tool
			// guard records the denial for them instead.
			expect({ parentAudits, workspaceAudits }).toEqual({ parentAudits: 0, workspaceAudits: 0 });
		} finally {
			await dispose(harness);
		}
	});
	test("hardens notebook paths and treats path-prefix underscores literally", async () => {
		const harness = await setupHarness();
		try {
			const goal = createGoal(harness.repo, "alpha");
			createGoal(harness.repo, "beta");
			await patchStatus(harness, goal.sessionId, "/projects/goal-alpha/index.md", "create", {
				content: "# Synthetic index\n\n## Notes\n\n- initial",
			});
			const rejected = [
				{ message: /traversal/i, path: "/projects/goal-alpha/../goal-beta/x.md" },
				{ message: /Invalid VFS path segment/, path: "/projects/goal-alpha/%2e%2e/x.md" },
				{ message: /backslash/i, path: "/projects/goal-alpha/ui\\home.md" },
				{ message: /control/i, path: "/projects/goal-alpha/ui/\u0000evil.md" },
				{ message: /directory/i, path: "/projects/goal-alpha/notes/" },
				{ message: /lowercase ASCII/i, path: "/projects/goal-alpha/Index.md" },
				{ message: /lowercase ASCII/i, path: "/projects/goal-alpha/Log/x.md" },
				{ message: /lowercase ASCII/i, path: "/projects/goal-alpha/index.MD" },
			];
			for (const attempt of rejected) {
				await expect(
					patch(harness, goal.sessionId, attempt.path, "create", { content: "# Rejected" }),
				).rejects.toThrow(attempt.message);
			}
			expect(await harness.db.select().from(memoryVfsNodes)).toHaveLength(1);
			const trick = await patch(
				harness,
				goal.sessionId,
				"/projects/goal-alpha/index.md#/../goal-beta/x.md",
				"append",
				{ content: "- fragment-safe note" },
			);
			expect(trick.mountPath).toBe("/projects/goal-alpha/index.md");
			expect(trick.revision).toBe(2);
			expect(
				await harness.db
					.select()
					.from(memoryVfsNodes)
					.where(eq(memoryVfsNodes.ownerId, "goal-beta")),
			).toHaveLength(0);
			await patchStatus(harness, goal.sessionId, "/projects/goal-alpha/ui_1/a.md", "create", {
				content: "# Underscore\n\nsynthetic needle",
			});
			await patchStatus(harness, goal.sessionId, "/projects/goal-alpha/uix1/b.md", "create", {
				content: "# Shadow\n\nsynthetic needle",
			});
			expect(await treePaths(harness, goal.sessionId, "/projects/goal-alpha/ui_1")).toEqual([
				"/projects/goal-alpha/ui_1/a.md",
			]);
			expect(
				await grepPaths(harness, goal.sessionId, "needle", "/projects/goal-alpha/ui_1"),
			).toEqual(["/projects/goal-alpha/ui_1/a.md"]);
			expect(
				(await grepPaths(harness, goal.sessionId, "needle", "/projects/goal-alpha")).toSorted(),
			).toEqual(["/projects/goal-alpha/ui_1/a.md", "/projects/goal-alpha/uix1/b.md"]);
		} finally {
			await dispose(harness);
		}
	});
	test("scopes reads: own notebook, parent chat mount, users by origin and admin chat mounts", async () => {
		const harness = await setupHarness();
		try {
			await seedChat(
				harness.db,
				"session-parent-private",
				"private",
				"Synthetic Parent",
				"chat-parent",
			);
			await seedChat(harness.db, "session-group", "group", "Synthetic Group", "chat-group");
			await seedChat(harness.db, "session-webui", "webui", "Synthetic WebUI", "chat-webui");
			const privateGoal = createGoal(harness.repo, "alpha", {
				parent: { chatObjectId: "chat-parent", sessionId: "session-parent-private" },
			});
			const groupGoal = createGoal(harness.repo, "group-notes", {
				originChatKind: "group",
				parent: { chatObjectId: "chat-group", sessionId: "session-group" },
			});
			const memberGoal = createGoal(harness.repo, "member-notes", {
				ownerIsAdmin: false,
				ownerUserId: "user-20001",
			});
			await patchStatus(harness, privateGoal.sessionId, "/projects/goal-alpha/index.md", "create", {
				content: "# Synthetic index\n\n- synthetic opening",
			});
			await patchStatus(
				harness,
				privateGoal.sessionId,
				"/projects/goal-alpha/pitfalls.md",
				"create",
				{
					content: "# Synthetic pitfalls\n\n- synthetic trap",
				},
			);
			await patchStatus(harness, "session-parent-private", "/chat/parent-note.md", "create", {
				content: "# Synthetic parent note\n\n- synthetic parent memory",
			});
			await patchStatus(harness, "session-parent-private", "/users/user-10001/prefs.md", "create", {
				content: "# Synthetic preferences\n\n- synthetic preference",
			});
			const mounts = (await harness.memory.vfs.resolveSessionMounts(privateGoal.sessionId)).mounts;
			expect(mounts.find((mount) => mount.ownerId === "chat:chat-parent")).toMatchObject({
				readOnly: true,
				scope: "conversation",
			});
			expect(
				mounts.find((mount) => mount.ownerId === "goal-alpha" && mount.scope === "project"),
			).toBeDefined();
			expect(mounts.filter((mount) => mount.scope === "user")).toEqual([
				{ ownerId: "user-10001", scope: "user" },
			]);
			expect(
				(await treePaths(harness, privateGoal.sessionId, "/projects/goal-alpha")).toSorted(),
			).toEqual(["/projects/goal-alpha/index.md", "/projects/goal-alpha/pitfalls.md"]);
			expect(
				(
					await harness.memory.vfs.read({
						path: "/projects/goal-alpha/index.md",
						sessionId: privateGoal.sessionId,
					})
				).numberedText,
			).toContain("synthetic opening");
			expect(
				await grepPaths(harness, privateGoal.sessionId, "trap", "/projects/goal-alpha"),
			).toEqual(["/projects/goal-alpha/pitfalls.md"]);
			expect(await treePaths(harness, privateGoal.sessionId, "/users/user-10001")).toEqual([
				"/users/user-10001/prefs.md",
			]);
			const rootTree = await harness.memory.vfs.tree({ sessionId: privateGoal.sessionId });
			expect(rootTree.map((entry) => entry.mountPath)).toContain("/chat/parent-note.md");
			expect(
				rootTree.find((entry) => entry.mountPath === "/chat/parent-note.md")?.summary,
			).toContain("synthetic parent memory");
			await expectDenied(
				harness,
				privateGoal.sessionId,
				"/chat/parent-note.md",
				"A Goal may only write its own notebook",
			);
			expect(
				(await harness.memory.vfs.resolveSessionMounts(groupGoal.sessionId)).mounts.filter(
					(mount) => mount.scope === "user",
				),
			).toHaveLength(0);
			expect(
				(await harness.memory.vfs.resolveSessionMounts(memberGoal.sessionId)).mounts.filter(
					(mount) => mount.scope === "project",
				),
			).toHaveLength(0);
			for (const sessionId of ["session-parent-private", "session-webui"]) {
				const adminMounts = (
					await harness.memory.vfs.resolveSessionMounts(sessionId, { callerIsAdmin: true })
				).mounts.filter((mount) => mount.scope === "project");
				expect(adminMounts.map((mount) => mount.ownerId)).toContain("goal-alpha");
				expect(adminMounts.every((mount) => mount.readOnly === true)).toBe(true);
				expect(
					(
						await harness.memory.vfs.resolveSessionMounts(sessionId, {
							callerIsAdmin: false,
						})
					).mounts.filter((mount) => mount.scope === "project"),
				).toHaveLength(0);
			}
			expect(
				(
					await harness.memory.vfs.resolveSessionMounts("session-group", {
						callerIsAdmin: true,
					})
				).mounts.filter((mount) => mount.scope === "project"),
			).toHaveLength(0);
			expect(
				(
					await harness.memory.vfs.read({
						callerIsAdmin: true,
						path: "/projects/goal-alpha/index.md",
						sessionId: "session-parent-private",
					})
				).numberedText,
			).toContain("synthetic opening");
			await expect(
				harness.memory.vfs.read({
					path: "/projects/goal-alpha/index.md",
					sessionId: "session-parent-private",
				}),
			).rejects.toThrow("Access denied");
		} finally {
			await dispose(harness);
		}
	});
	test("enforces quotas, revision bodies, log ordering, concurrent appends and todo hygiene", async () => {
		const harness = await setupHarness();
		try {
			const quotaGoal = createGoal(harness.repo, "quota");
			for (let index = 1; index <= 200; index += 1) {
				await patchStatus(
					harness,
					quotaGoal.sessionId,
					`/projects/goal-quota/bulk/f${String(index).padStart(3, "0")}.md`,
					"create",
					{ content: `# Synthetic file ${index}\n\n- synthetic body` },
				);
			}
			await expect(
				patch(harness, quotaGoal.sessionId, "/projects/goal-quota/bulk/f201.md", "create", {
					content: "# Synthetic overflow",
				}),
			).rejects.toThrow("Notebook is full");
			await patchStatus(
				harness,
				quotaGoal.sessionId,
				"/projects/goal-quota/bulk/f001.md",
				"overwrite",
				{
					content: "# Synthetic file 1\n\n- rewritten",
				},
			);
			await patchStatus(
				harness,
				quotaGoal.sessionId,
				"/projects/goal-quota/bulk/f001.md",
				"append",
				{
					content: "- appended after quota",
				},
			);
			const revisionGoal = createGoal(harness.repo, "revisions");
			const revisionPath = "/projects/goal-revisions/rev.md";
			await patchStatus(harness, revisionGoal.sessionId, revisionPath, "create", {
				content: "# Synthetic revisions\n\n- edit 1",
			});
			for (let index = 2; index <= 25; index += 1) {
				await patchStatus(harness, revisionGoal.sessionId, revisionPath, "append", {
					content: `- edit ${index}`,
				});
			}
			const [revisionNode] = await harness.db
				.select()
				.from(memoryVfsNodes)
				.where(eq(memoryVfsNodes.vfsPath, "rev.md"));
			const revisions = await harness.db
				.select()
				.from(memoryVfsRevisions)
				.where(eq(memoryVfsRevisions.nodeId, revisionNode?.id ?? ""))
				.orderBy(asc(memoryVfsRevisions.revision));
			expect(revisions).toHaveLength(25);
			expect(revisions[0]?.previousBody).toBeNull();
			expect(revisions.slice(1, 5).every((revision) => revision.previousBody === null)).toBe(true);
			expect(revisions.slice(5).every((revision) => revision.previousBody !== null)).toBe(true);
			expect(
				revisions.slice(1, 5).every((revision) => revision.diffPreview && revision.summary),
			).toBe(true);
			const logGoal = createGoal(harness.repo, "logs");
			for (const path of [
				"/projects/goal-logs/pitfalls.md",
				"/projects/goal-logs/strategy/a.md",
				"/projects/goal-logs/ui/b.md",
			]) {
				await patchStatus(harness, logGoal.sessionId, path, "create", {
					content: `# ${path.split("/").at(-1)}\n\n- synthetic playbook`,
				});
			}
			const codenames = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
			for (let index = 1; index <= 6; index += 1) {
				harness.advance(1_000);
				await patchStatus(
					harness,
					logGoal.sessionId,
					`/projects/goal-logs/log/${index}.md`,
					"create",
					{
						content: `# Synthetic log ${codenames[index - 1]}\n\n- ${codenames[index - 1]}`,
					},
				);
			}
			const paths = await treePaths(harness, logGoal.sessionId);
			const logs = paths.filter((path) => path.startsWith("/projects/goal-logs/log/"));
			expect(logs).toHaveLength(5);
			expect(logs).not.toContain("/projects/goal-logs/log/1.md");
			for (const path of [
				"/projects/goal-logs/pitfalls.md",
				"/projects/goal-logs/strategy/a.md",
				"/projects/goal-logs/ui/b.md",
			]) {
				expect(paths).toContain(path);
			}
			expect(
				(await treePaths(harness, logGoal.sessionId, "/projects/goal-logs/log")).toSorted(),
			).toEqual([1, 2, 3, 4, 5, 6].map((index) => `/projects/goal-logs/log/${index}.md`));
			const sharedA = createGoal(harness.repo, "shared");
			const sharedB = createGoal(harness.repo, "shared");
			const sharedPath = "/projects/goal-shared/shared.md";
			await patchStatus(harness, sharedA.sessionId, sharedPath, "create", {
				content: "# Shared notebook\n\n- start",
			});
			const [first, second] = await Promise.all([
				patch(harness, sharedA.sessionId, sharedPath, "append", { content: "- from goal A" }),
				patch(harness, sharedB.sessionId, sharedPath, "append", { content: "- from goal B" }),
			]);
			expect(first.status).toBe("active");
			expect(second.status).toBe("active");
			const [sharedNode] = await harness.db
				.select()
				.from(memoryVfsNodes)
				.where(eq(memoryVfsNodes.vfsPath, "shared.md"));
			expect(sharedNode?.markdownBody).toContain("from goal A");
			expect(sharedNode?.markdownBody).toContain("from goal B");
			const sharedRevisions = await harness.db
				.select()
				.from(memoryVfsRevisions)
				.where(eq(memoryVfsRevisions.nodeId, sharedNode?.id ?? ""))
				.orderBy(asc(memoryVfsRevisions.revision));
			expect(sharedRevisions.map((revision) => revision.revision)).toEqual([1, 2, 3]);
			expect(
				sharedRevisions
					.slice(1)
					.map((revision) => revision.actorId)
					.toSorted(),
			).toEqual([sharedA.id, sharedB.id].toSorted());
			const hygieneGoal = createGoal(harness.repo, "hygiene");
			await patchStatus(
				harness,
				hygieneGoal.sessionId,
				"/projects/goal-hygiene/todo/x.md",
				"create",
				{
					content: "# Synthetic todo\n\n- verify pad state",
				},
			);
			const stale = await harness.memory.create({
				content: "Synthetic stale conversation todo",
				conversationId: hygieneGoal.sessionId,
				kind: "todo",
				scope: "conversation",
				summary: "Synthetic stale conversation todo",
			});
			harness.advance(31 * 24 * 60 * 60 * 1_000);
			expect(await harness.memory.expireStalePendingAndTodos()).toBe(1);
			const [todoNode] = await harness.db
				.select()
				.from(memoryVfsNodes)
				.where(
					and(eq(memoryVfsNodes.ownerId, "goal-hygiene"), eq(memoryVfsNodes.vfsPath, "todo/x.md")),
				);
			expect(todoNode).toMatchObject({ kind: "fact", status: "active" });
			const [todoMemory] = await harness.db
				.select()
				.from(memories)
				.where(eq(memories.id, todoNode?.legacyMemoryId ?? ""));
			expect(todoMemory?.status).toBe("active");
			expect((await harness.memory.get(stale.memory.id))?.status).toBe("expired");
		} finally {
			await dispose(harness);
		}
	});
});
