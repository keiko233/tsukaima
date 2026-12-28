import { describe, expect, mock, test } from "bun:test";

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{
			inbox_goal_event_completed: () => "Completed",
			inbox_goal_event_created: () => "Created",
			inbox_goal_event_started: () => "Started",
			tasks_v2_goal_event_unknown: () => "Event",
		},
		{
			get: (target, prop) => {
				if (prop in target) return target[prop as keyof typeof target];
				return () => String(prop);
			},
		},
	),
}));

const { goalEventLabel } = await import("./goal-display");

describe("goalEventLabel (P-TK-22)", () => {
	test("maps known goal event types to localized words", () => {
		expect(goalEventLabel("created")).toBe("Created");
		expect(goalEventLabel("started")).toBe("Started");
		expect(goalEventLabel("completed")).toBe("Completed");
	});

	test("falls back to a neutral word for unknown event types instead of raw codes", () => {
		expect(goalEventLabel("internal_debug_event")).toBe("Event");
		expect(goalEventLabel("unknown_future_type")).toBe("Event");
	});
});
