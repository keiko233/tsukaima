import { describe, expect, test } from "bun:test";
import type { ScheduleDetail } from "@tsukaima/contracts";
import { clearSentGoalText } from "../../(goals)/_modules/goal-steer-helpers";
import {
	SESSIONS_SEARCH_MAX_LIMIT,
	buildInitialScheduleDraft,
	buildScheduleUpdateInput,
} from "./schedule-form-helpers";

function makeIntervalSchedule(): ScheduleDetail {
	return {
		actionKind: "agent_turn",
		cancelIfReplied: false,
		catchUp: "latest",
		createdAt: "2026-12-20T00:00:00.000Z",
		flexWindowMs: null,
		graceMs: 0,
		id: "sch-int",
		lastRunAt: null,
		maxAttempts: 3,
		maxRuns: null,
		nextRunAt: "2026-12-28T03:00:00.000Z",
		occurrences: [],
		ownerId: "admin",
		ownerKind: "user",
		ownerPluginId: null,
		prompt: "Ping status",
		recurrence: {
			anchorAt: "2026-12-20T03:00:00.000Z",
			everyMs: 3_600_000,
			kind: "interval",
			until: "2027-01-10T15:30:00.000Z",
		},
		respectQuietHours: false,
		revision: 1,
		runCount: 1,
		source: "webui",
		status: "active",
		targetChatObjectId: null,
		targetSessionId: "sess-1",
		targetSessionTitle: "Ops room",
		timeZone: "UTC",
		title: "Hourly ping",
		updatedAt: "2026-12-20T00:00:00.000Z",
	};
}

describe("tasks review regressions", () => {
	test("B6: sessions search limit respects the contract maximum of 25", () => {
		expect(SESSIONS_SEARCH_MAX_LIMIT).toBeLessThanOrEqual(25);
		expect(SESSIONS_SEARCH_MAX_LIMIT).toBeGreaterThanOrEqual(1);
	});

	test("T1: updating only the title on an interval schedule omits recurrence", () => {
		const source = makeIntervalSchedule();
		const initial = buildInitialScheduleDraft(source, undefined);
		const edited = { ...initial, title: "Renamed hourly ping" };
		const input = buildScheduleUpdateInput(source, edited, initial);
		expect(input).not.toBeNull();
		expect(input?.title).toBe("Renamed hourly ping");
		expect("recurrence" in (input ?? {})).toBe(false);
	});

	test("T1: updating interval minutes preserves original anchorAt and exact until time", () => {
		const source = makeIntervalSchedule();
		const initial = buildInitialScheduleDraft(source, undefined);
		const edited = { ...initial, everyMinutes: 120 };
		const input = buildScheduleUpdateInput(source, edited, initial);
		expect(input?.recurrence).toEqual({
			anchorAt: "2026-12-20T03:00:00.000Z",
			everyMs: 120 * 60_000,
			kind: "interval",
			until: "2027-01-10T15:30:00.000Z",
		});
	});

	test("T3: clearSentGoalText clears exact match and preserves text typed while sending", () => {
		expect(clearSentGoalText("hello", "hello")).toBe("");
		expect(clearSentGoalText("hello world", "hello")).toBe("world");
		expect(clearSentGoalText("different draft", "hello")).toBe("different draft");
	});
});
