import { describe, expect, mock, test } from "bun:test";
import type { InboxItem, InboxTaskItem } from "@tsukaima/contracts";

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, prop) => (params?: Record<string, unknown>) => {
				if (!params) return String(prop);
				return `${String(prop)}(${JSON.stringify(params)})`;
			},
		},
	),
}));

const {
	afterAnswerItemId,
	compareInboxItemsInGroup,
	countInboxKinds,
	extractCommandString,
	filterInboxItems,
	formatArgsBlock,
	formatInboxDuration,
	formatInboxTime,
	goalEventLabel,
	isCompactCardEligible,
	isEditableTarget,
	memoryKindLabel,
	nextOpenItemId,
	parseInboxKindSearch,
	partitionInboxItems,
	resolveGoalLead,
	splitLeadParagraphs,
} = await import("./inbox-helpers");

function makeTask(overrides: Partial<InboxTaskItem> = {}): InboxTaskItem {
	return {
		argsSummary: { command: "bun run generate" },
		blocking: true,
		context: {
			chatTitle: "Settings check",
			sessionId: "sess-1",
			sessionTitle: "Fix validation",
			surface: "workspace",
		},
		expiresAt: null,
		id: "task:tsk_111111111111",
		inputRequest: { kind: "approval", prompt: "Generate migration file." },
		kind: "approval",
		originRunId: "run-1",
		ownerSessionId: "sess-1",
		resumable: true,
		sideEffect: "idempotent_write",
		since: "2026-12-28T06:00:00.000Z",
		source: "task",
		taskId: "tsk_111111111111",
		toolName: "shell_exec",
		...overrides,
	};
}

function makeMemory(id = "memory:pending"): InboxItem {
	return {
		blocking: false,
		context: { chatTitle: null, sessionId: null, sessionTitle: null, surface: null },
		expiresAt: null,
		id,
		kind: "review",
		memories: [],
		since: "2026-12-28T05:00:00.000Z",
		source: "memory",
		total: 3,
	};
}

function makeRequest(id = "request:r-1"): InboxItem {
	return {
		blocking: false,
		channelConnected: true,
		context: { chatTitle: null, sessionId: null, sessionTitle: null, surface: null },
		expiresAt: null,
		id,
		kind: "request",
		request: {
			accountId: "acc-1",
			channelId: "onebot",
			comment: "Met in group",
			createdAt: "2026-12-28T05:30:00.000Z",
			errorMessage: null,
			flag: "flag-1",
			groupExternalId: null,
			id: "r-1",
			kind: "friend",
			rawJson: null,
			requesterDisplayName: "Mountain",
			requesterExternalId: "user-ext-1",
			resolutionAction: null,
			resolutionReason: null,
			resolvedAt: null,
			status: "pending",
			subType: null,
			updatedAt: "2026-12-28T05:30:00.000Z",
		},
		since: "2026-12-28T05:30:00.000Z",
		source: "request",
	};
}

function makeShortcutTarget(tagName: string, role?: string, contentEditable = false) {
	return {
		closest: (selector: string) =>
			selector === "[role]" && role ? { getAttribute: () => role } : null,
		getAttribute: (name: string) => (name === "role" ? (role ?? null) : null),
		isContentEditable: contentEditable,
		tagName,
	};
}

describe("inbox helpers", () => {
	test("validates kind search param to approval, request, or all", () => {
		expect(parseInboxKindSearch("approval")).toBe("approval");
		expect(parseInboxKindSearch("request")).toBe("request");
		expect(parseInboxKindSearch("review")).toBe("all");
		expect(parseInboxKindSearch(undefined)).toBe("all");
		expect(parseInboxKindSearch("")).toBe("all");
	});

	test("counts kinds and shows memory reviews under all only (P-IN-03)", () => {
		const items: InboxItem[] = [makeTask(), makeRequest(), makeMemory()];
		expect(countInboxKinds(items)).toEqual({ all: 3, approval: 1, request: 1 });
		expect(filterInboxItems(items, "all").map((item) => item.id)).toEqual([
			"task:tsk_111111111111",
			"request:r-1",
			"memory:pending",
		]);
		expect(filterInboxItems(items, "approval").map((item) => item.id)).toEqual([
			"task:tsk_111111111111",
		]);
		expect(filterInboxItems(items, "request").map((item) => item.id)).toEqual(["request:r-1"]);
	});

	test("orders expiring items first, then oldest since first (P-IN-04)", () => {
		const older = makeTask({ id: "task:tsk_aaaaaaaaaaaa", since: "2026-12-28T04:00:00.000Z" });
		const newer = makeTask({ id: "task:tsk_bbbbbbbbbbbb", since: "2026-12-28T06:00:00.000Z" });
		const expiring = makeTask({
			expiresAt: "2026-12-28T07:00:00.000Z",
			id: "task:tsk_cccccccccccc",
			since: "2026-12-28T06:30:00.000Z",
		});
		const expiringSoon = makeTask({
			expiresAt: "2026-12-28T06:40:00.000Z",
			id: "task:tsk_dddddddddddd",
			since: "2026-12-28T06:35:00.000Z",
		});
		expect(
			[newer, older, expiring, expiringSoon].toSorted(compareInboxItemsInGroup).map((i) => i.id),
		).toEqual([
			"task:tsk_dddddddddddd",
			"task:tsk_cccccccccccc",
			"task:tsk_aaaaaaaaaaaa",
			"task:tsk_bbbbbbbbbbbb",
		]);
	});

	test("partitions blocking and later groups and checks compact card eligibility (P-IN-06)", () => {
		const taskApproval = makeTask({ kind: "approval" });
		const taskRequest = makeTask({
			id: "task:tsk_222222222222",
			inputRequest: { kind: "input", prompt: "Pick one" },
			kind: "request",
		});
		const request = makeRequest();
		const { blocking, later } = partitionInboxItems([request, taskRequest, taskApproval]);
		expect(blocking.length).toBe(2);
		expect(later.length).toBe(1);
		expect(isCompactCardEligible(taskApproval)).toBe(true);
		expect(isCompactCardEligible(taskRequest)).toBe(false);
		expect(isCompactCardEligible(request)).toBe(false);
	});

	test("J stops at the last item (B13) while afterAnswer selects next then previous (B8)", () => {
		const a = makeTask({ id: "task:tsk_aaaaaaaaaaaa" });
		const b = makeTask({ id: "task:tsk_bbbbbbbbbbbb" });
		const c = makeTask({ id: "task:tsk_cccccccccccc" });
		expect(nextOpenItemId([a, b, c], a.id)).toBe(b.id);
		expect(nextOpenItemId([a, b, c], b.id)).toBe(c.id);
		expect(nextOpenItemId([a, b, c], c.id)).toBeNull();
		expect(nextOpenItemId([a], a.id)).toBeNull();
		expect(nextOpenItemId([], a.id)).toBeNull();

		expect(afterAnswerItemId([a, b, c], a.id)).toBe(b.id);
		expect(afterAnswerItemId([a, b, c], b.id)).toBe(c.id);
		expect(afterAnswerItemId([a, b, c], c.id)).toBe(b.id);
		expect(afterAnswerItemId([a], a.id)).toBeNull();
	});

	test("blocks shortcuts inside form control roles as well as inputs (B2)", () => {
		expect(isEditableTarget(makeShortcutTarget("INPUT") as unknown as EventTarget)).toBe(true);
		expect(isEditableTarget(makeShortcutTarget("TEXTAREA") as unknown as EventTarget)).toBe(true);
		expect(isEditableTarget(makeShortcutTarget("SELECT") as unknown as EventTarget)).toBe(true);
		expect(isEditableTarget(makeShortcutTarget("BUTTON", "radio") as unknown as EventTarget)).toBe(
			true,
		);
		expect(
			isEditableTarget(makeShortcutTarget("BUTTON", "checkbox") as unknown as EventTarget),
		).toBe(true);
		expect(
			isEditableTarget(makeShortcutTarget("BUTTON", "combobox") as unknown as EventTarget),
		).toBe(true);
		expect(isEditableTarget(makeShortcutTarget("BUTTON", "switch") as unknown as EventTarget)).toBe(
			true,
		);
		expect(isEditableTarget(makeShortcutTarget("DIV", "listbox") as unknown as EventTarget)).toBe(
			true,
		);
		expect(
			isEditableTarget(makeShortcutTarget("DIV", undefined, true) as unknown as EventTarget),
		).toBe(true);
		expect(isEditableTarget(makeShortcutTarget("BUTTON") as unknown as EventTarget)).toBe(false);
	});

	test("skips blank goal reasons (B3) and localizes goal events and memory kinds (B4)", () => {
		const baseGoal = {
			checkpoint: { lastReason: "   ", sideEffectPending: false },
			failureReason: "",
		} as Parameters<typeof resolveGoalLead>[0];
		expect(resolveGoalLead(baseGoal)).toBe("inbox_goal_default_lead");
		expect(
			resolveGoalLead({
				...baseGoal,
				checkpoint: { lastReason: "Waiting on user", sideEffectPending: false },
			}),
		).toBe("Waiting on user");
		expect(resolveGoalLead({ ...baseGoal, failureReason: "Step timed out" })).toBe(
			"Step timed out",
		);
		expect(goalEventLabel("human_intervened")).toBe("inbox_goal_event_human_intervened");
		expect(goalEventLabel("budget_exhausted")).toBe("inbox_goal_event_budget_exhausted");
		expect(memoryKindLabel("preference")).toBe("inbox_memory_kind_preference");
		expect(memoryKindLabel("custom_kind")).toBe("custom_kind");
	});

	test("formats durations in seconds, whole minutes, and hours+minutes (B15, P-IN-20)", () => {
		expect(formatInboxDuration(18_000)).toBe('inbox_duration_seconds({"seconds":18})');
		expect(formatInboxDuration(180_000)).toBe('inbox_duration_minutes({"minutes":3})');
		expect(formatInboxDuration(562_000)).toBe('inbox_duration_minutes({"minutes":9})');
		expect(formatInboxDuration(3_720_000)).toBe(
			'inbox_duration_hours_minutes({"hours":1,"minutes":2})',
		);
		const now = Date.parse("2026-12-28T15:00:00");
		expect(formatInboxTime(new Date(now - 60_000).toISOString(), now, "en")).toMatch(
			/\d{2}:\d{2}/u,
		);
		expect(formatInboxTime(new Date(now - 24 * 3600_000).toISOString(), now, "en")).toBe(
			"inbox_time_yesterday",
		);
		expect(extractCommandString({ command: "bun test" })).toBe("bun test");
		expect(extractCommandString({ foo: "bar" })).toBeNull();
		expect(formatArgsBlock({})).toBeNull();
		expect(formatArgsBlock({ a: 1 })).toEqual({ code: '{\n  "a": 1\n}', isCommand: false });
		expect(splitLeadParagraphs("Lead line\n\nBody paragraph 1\n\nBody paragraph 2")).toEqual({
			lead: "Lead line",
			rest: ["Body paragraph 1", "Body paragraph 2"],
		});
	});
});
