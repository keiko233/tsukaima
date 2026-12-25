import { describe, expect, test } from "bun:test";
import { AcePlaybookStore } from "./ace-playbook-and-selm.ts";

describe("ACE itemized playbook & Selm graveyard lifecycle", () => {
	test("retires persistently harmful bullets to graveyard and blocks re-insertion until API version changes", () => {
		const store = new AcePlaybookStore();
		const t0 = 1_000_000;

		expect(
			store.applyDelta(
				{
					category: "mcp-ops",
					content: "Pass raw unescaped SQL to query tool",
					id: "b1",
					kind: "add",
					scope: "project_demo",
				},
				{ apiVersionHash: "v1", nowMs: t0 },
			).applied,
		).toBe(true);

		// helpful starts at 1; 3 harmful ops -> net harmful 2 -> retired to graveyard
		store.applyDelta({ id: "b1", kind: "inc_harmful" }, { apiVersionHash: "v1", nowMs: t0 + 1 });
		store.applyDelta({ id: "b1", kind: "inc_harmful" }, { apiVersionHash: "v1", nowMs: t0 + 2 });
		const retired = store.applyDelta(
			{ id: "b1", kind: "inc_harmful" },
			{ apiVersionHash: "v1", nowMs: t0 + 3 },
		);
		expect(retired.reason).toBe("retired_to_graveyard");
		expect(store.graveyardSize()).toBe(1);

		// Re-adding the same dead pattern under v1 is blocked
		const blocked = store.applyDelta(
			{
				category: "mcp-ops",
				content: "  pass raw unescaped sql to query tool ",
				id: "b2",
				kind: "add",
				scope: "project_demo",
			},
			{ apiVersionHash: "v1", nowMs: t0 + 10 },
		);
		expect(blocked).toEqual({ applied: false, reason: "blocked_by_selm_graveyard" });

		// Once upstream API version changes to v2, re-discovery is allowed
		const allowedAfterUpgrade = store.applyDelta(
			{
				category: "mcp-ops",
				content: "Pass raw unescaped SQL to query tool",
				id: "b3",
				kind: "add",
				scope: "project_demo",
			},
			{ apiVersionHash: "v2", nowMs: t0 + 20 },
		);
		expect(allowedAfterUpgrade.applied).toBe(true);
	});

	test("renders top-utility bullets in deterministic insertion seq order for KV-cache stability", () => {
		const store = new AcePlaybookStore();
		store.applyDelta({ category: "im", content: "Rule A", id: "a", kind: "add", scope: "s1" });
		store.applyDelta({ category: "im", content: "Rule B", id: "b", kind: "add", scope: "s1" });
		store.applyDelta({ category: "im", content: "Rule C", id: "c", kind: "add", scope: "s1" });
		store.applyDelta({ id: "c", kind: "inc_helpful" });
		store.applyDelta({ id: "c", kind: "inc_helpful" });
		store.applyDelta({ id: "b", kind: "inc_harmful" });

		const selected = store.selectForCategory("s1", "im", 2);
		// Top-2 by utility are c and a; returned in deterministic seq order [a, c]
		expect(selected.map((b) => b.id)).toEqual(["a", "c"]);
	});
});
