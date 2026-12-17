import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	GOAL_NOTEBOOK_KEY_PATTERN,
	goalCreateInputSchema,
	goalNotebookKeySchema,
	type GoalBudget,
	type GoalStopPolicy,
} from "@tsukaima/contracts";
import {
	goals,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { eq } from "drizzle-orm";
import {
	authorizeGoalCreate,
	type FrozenGoalOwnership,
	type GoalCallerIdentity,
} from "../src/services/goals/goal-authorization.ts";
import {
	notebookProjectOwnerId,
	resolveGoalNotebookKey,
	toAsciiNotebookSlug,
	type GoalNotebookKeyInput,
} from "../src/services/goals/goal-notebook-key.ts";
import { GoalRepository, type CreateGoalRowInput } from "../src/services/goals/goal-repository.ts";

const tempDirs: string[] = [];
const maxLengthKey = `${"a".repeat(46)}b9`;

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true });
	}
});

async function createTestDatabase(): Promise<TsukaimaDatabase> {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goal-notebook-"));
	tempDirs.push(dir);
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	migrateDomainDatabase(db);
	return db;
}

const budget: GoalBudget = {
	maxActions: 10,
	maxConsecutiveFailures: 3,
	maxIdleMs: 60_000,
	maxModelTurns: 10,
	maxWallTimeMs: 60_000,
};

const stopPolicy: GoalStopPolicy = {
	mode: "complete_when_done",
	onBudgetExhausted: "pause",
	pauseOnHumanTakeover: true,
};

const ownership: FrozenGoalOwnership = {
	originChatKind: "private",
	ownerDisplayName: "Test Admin",
	ownerIsAdmin: true,
	ownerPlatformId: "10001",
	ownerUserId: null,
};

function goalInput(overrides: Partial<CreateGoalRowInput> = {}): CreateGoalRowInput {
	return {
		adapterKind: "device",
		allowedCapabilities: [],
		budget,
		checklist: [],
		constraints: [],
		objective: "Exercise synthetic notebook key behavior",
		ownership,
		parentChatObjectId: null,
		parentSessionId: null,
		stage: "operating",
		stopPolicy,
		targetId: "android:synthetic-pad",
		title: "Synthetic notebook key",
		...overrides,
	};
}

function keyInput(overrides: Partial<GoalNotebookKeyInput> = {}): GoalNotebookKeyInput {
	return {
		adapterKind: "device",
		goalId: "goal_synthetic1",
		notebookKey: null,
		originChatKind: "private",
		ownerPlatformId: "10001",
		ownerUserId: null,
		parentChatObjectId: null,
		targetId: "android:synthetic-pad",
		...overrides,
	};
}

describe("toAsciiNotebookSlug", () => {
	test("folds NFKC, lowercases, collapses separators, and trims", () => {
		expect(toAsciiNotebookSlug("ＦｕｌｌＷｉｄｔｈ　ＡＢＣ　１２３", "fallback")).toBe(
			"fullwidth-abc-123",
		);
		expect(toAsciiNotebookSlug("  Mixed__CASE -- value  ", "fallback")).toBe("mixed-case-value");
	});

	test("honors maxLength and does not leave a trailing separator", () => {
		expect(toAsciiNotebookSlug("abcdefghij", "fallback", 5)).toBe("abcde");
		expect(toAsciiNotebookSlug("abcde---fghij", "fallback", 6)).toBe("abcde");
		expect(toAsciiNotebookSlug("abcdefghijklmnopqrstuvwxyz", "fallback")).toBe(
			"abcdefghijklmnopqrst",
		);
	});

	test("falls back rather than returning an empty slug", () => {
		expect(toAsciiNotebookSlug("???", "Fallback Name")).toBe("fallback-name");
		expect(toAsciiNotebookSlug(null, "Fallback Name")).toBe("fallback-name");
		expect(toAsciiNotebookSlug("---", "***")).toBe("goal");
		expect(toAsciiNotebookSlug(undefined, "")).toBe("goal");
	});
});

describe("Goal notebook key contracts", () => {
	test("accepts canonical keys up to 48 characters", () => {
		expect(maxLengthKey).toHaveLength(48);
		for (const key of ["a", "device-synthetic-pad", maxLengthKey]) {
			expect(GOAL_NOTEBOOK_KEY_PATTERN.test(key)).toBe(true);
			expect(goalNotebookKeySchema.safeParse(key).success).toBe(true);
		}
	});

	test("rejects non-canonical keys", () => {
		// The first invalid key uses Cyrillic small a, not ASCII.
		const invalid = [
			"Device-Synthetic-Pad",
			"device.synthetic.pad",
			"device_synthetic_pad",
			"-device",
			"device-",
			"",
			"a".repeat(49),
			"device-а-synthetic-pad",
			"..",
			"/",
		];
		for (const key of invalid) {
			expect(GOAL_NOTEBOOK_KEY_PATTERN.test(key)).toBe(false);
			expect(goalNotebookKeySchema.safeParse(key).success).toBe(false);
		}
	});
});

describe("resolveGoalNotebookKey", () => {
	test("returns an explicit valid key unchanged", () => {
		const explicit = keyInput({ notebookKey: maxLengthKey, targetId: "???" });
		expect(resolveGoalNotebookKey(explicit)).toBe(maxLengthKey);
	});

	test("ignores an invalid explicit key and derives one", () => {
		expect(resolveGoalNotebookKey(keyInput({ notebookKey: "shared_key" }))).toBe(
			"device-android-synthetic-pa",
		);
	});

	test("derives distinct private and group-origin device keys", () => {
		const privateKey = resolveGoalNotebookKey(keyInput({ parentChatObjectId: "group-30001" }));
		const groupKey = resolveGoalNotebookKey(
			keyInput({ originChatKind: "group", parentChatObjectId: "group-30001" }),
		);
		expect(privateKey).toBe("device-android-synthetic-pa");
		expect(groupKey).toBe("device-android-synthetic-pa-g-group-30001");
		expect(groupKey).not.toBe(privateKey);
	});

	test("derives workflow keys by owner precedence", () => {
		const cases: Array<[Partial<GoalNotebookKeyInput>, string]> = [
			[{ ownerUserId: "user-synthetic-1" }, "workflow-user-synthetic-1"],
			[{ ownerUserId: null }, "workflow-10001"],
			[
				{ ownerUserId: null, ownerPlatformId: null, parentChatObjectId: "group-30001" },
				"workflow-group-30001",
			],
			[
				{ ownerUserId: null, ownerPlatformId: null, parentChatObjectId: null },
				"workflow-goal-synthetic1",
			],
		];
		for (const [overrides, expected] of cases) {
			const key = resolveGoalNotebookKey(keyInput({ adapterKind: "workflow", ...overrides }));
			expect(key).toBe(expected);
		}
	});

	test("always returns a valid key for degenerate inputs", () => {
		const inputs = [
			keyInput({ targetId: "???" }),
			keyInput({ targetId: "🚀".repeat(100) }),
			keyInput({
				adapterKind: "workflow",
				originChatKind: "group",
				ownerUserId: `user-${"x".repeat(200)}`,
				parentChatObjectId: "group-30001",
			}),
			keyInput({
				adapterKind: "workflow",
				goalId: `goal_${"😀".repeat(100)}`,
				ownerPlatformId: null,
				parentChatObjectId: null,
				targetId: null,
			}),
			keyInput({
				notebookKey: "..",
				originChatKind: "group",
				parentChatObjectId: "???",
				targetId: "???",
			}),
		];
		expect(resolveGoalNotebookKey(inputs[0]!)).toBe("device-none");
		for (const input of inputs) {
			const key = resolveGoalNotebookKey(input);
			expect(GOAL_NOTEBOOK_KEY_PATTERN.test(key)).toBe(true);
			expect(key.length).toBeLessThanOrEqual(48);
		}
	});

	test("prefixes VFS project owner ids", () => {
		expect(notebookProjectOwnerId("x")).toBe("goal-x");
	});
});

describe("GoalRepository notebook keys", () => {
	test("persists derived and explicit keys and replays idempotently", async () => {
		const db = await createTestDatabase();
		try {
			const repo = new GoalRepository(() => db);
			const derived = repo.create(goalInput({ idempotencyKey: "synthetic-key-1" }));
			expect(derived.created).toBe(true);
			expect(derived.goal.notebookKey).toBe("device-android-synthetic-pa");

			const replay = repo.create(goalInput({ idempotencyKey: "synthetic-key-1" }));
			expect(replay.created).toBe(false);
			expect(replay.goal.id).toBe(derived.goal.id);
			expect(replay.goal.notebookKey).toBe(derived.goal.notebookKey);

			const explicit = repo.create(
				goalInput({ idempotencyKey: "synthetic-key-2", notebook: "synthetic-explicit-key" }),
			);
			expect(explicit.created).toBe(true);
			expect(explicit.goal.notebookKey).toBe("synthetic-explicit-key");
			expect(repo.get(explicit.goal.id)?.notebookKey).toBe("synthetic-explicit-key");
		} finally {
			db.$client.close();
		}
	});

	test("lazily backfills a legacy key without bumping version or updated_at", async () => {
		const db = await createTestDatabase();
		try {
			const repo = new GoalRepository(() => db);
			const created = repo.create(goalInput()).goal;
			db.update(goals).set({ notebookKey: null }).where(eq(goals.id, created.id)).run();

			const legacy = repo.get(created.id);
			expect(legacy).not.toBeNull();
			if (legacy === null) throw new Error("synthetic_legacy_goal_missing");
			expect(legacy.notebookKey).toBeNull();
			const version = legacy.version;
			const updatedAt = legacy.updatedAt;

			expect(repo.ensureNotebookKey(legacy)).toBe("device-android-synthetic-pa");
			const persisted = repo.get(created.id);
			expect(persisted).not.toBeNull();
			if (persisted === null) throw new Error("synthetic_goal_missing");
			expect(persisted.notebookKey).toBe("device-android-synthetic-pa");
			expect(persisted.version).toBe(version);
			expect(persisted.updatedAt).toBe(updatedAt);
		} finally {
			db.$client.close();
		}
	});
});

describe("authorizeGoalCreate notebook access", () => {
	const nonAdmin: GoalCallerIdentity = { chatKind: "private", platformId: "10001" };
	const admin: GoalCallerIdentity = { chatKind: "webui", isAdmin: true, platformId: "10001" };
	const explicitInput = goalCreateInputSchema.parse({
		adapterKind: "workflow",
		notebook: "shared-synthetic-key",
		objective: "Synthetic explicit notebook",
	});

	test("denies an explicit notebook for non-admin callers", () => {
		expect(authorizeGoalCreate(nonAdmin, explicitInput).decision).toEqual({
			allowed: false,
			reason: "admin_required_for_explicit_notebook",
		});
	});

	test("allows an explicit notebook for admin callers", () => {
		expect(authorizeGoalCreate(admin, explicitInput).decision).toEqual({ allowed: true });
	});

	test("leaves non-admin creation without an explicit notebook unchanged", () => {
		const input = goalCreateInputSchema.parse({
			adapterKind: "workflow",
			objective: "Synthetic derived notebook",
		});
		expect(authorizeGoalCreate(nonAdmin, input).decision).toEqual({ allowed: true });
	});
});
