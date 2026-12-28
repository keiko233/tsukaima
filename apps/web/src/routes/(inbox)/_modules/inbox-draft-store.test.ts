import { describe, expect, test } from "bun:test";
import {
	clearTaskDraft,
	clearTextDraft,
	getTaskDraft,
	getTextDraft,
	resetInboxDraftsForTest,
	setTaskDraft,
	setTextDraft,
} from "./inbox-draft-store";

describe("inbox draft store (P-IN-21, B12)", () => {
	test("keeps task and text drafts scoped by item id across switches and clears on demand", () => {
		resetInboxDraftsForTest();
		setTaskDraft("task:1", { rawText: '{"a":1}', values: { name: "Alpha" } });
		setTaskDraft("task:2", { rawText: "", values: { name: "Beta" } });
		setTextDraft("request-reason:r1", "Welcome aboard");
		setTextDraft("goal-guidance:g1", "Check step 2");

		expect(getTaskDraft("task:1")).toEqual({ rawText: '{"a":1}', values: { name: "Alpha" } });
		expect(getTaskDraft("task:2")).toEqual({ rawText: "", values: { name: "Beta" } });
		expect(getTextDraft("request-reason:r1")).toBe("Welcome aboard");
		expect(getTextDraft("goal-guidance:g1")).toBe("Check step 2");

		clearTaskDraft("task:1");
		expect(getTaskDraft("task:1")).toBeUndefined();
		expect(getTaskDraft("task:2")?.values.name).toBe("Beta");

		clearTextDraft("request-reason:r1");
		expect(getTextDraft("request-reason:r1")).toBe("");
		expect(getTextDraft("goal-guidance:g1")).toBe("Check step 2");

		// Empty string deletes the draft entry.
		setTextDraft("goal-guidance:g1", "");
		expect(getTextDraft("goal-guidance:g1")).toBe("");
	});
});
