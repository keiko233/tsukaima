import { describe, expect, mock, test } from "bun:test";
import { renderToString } from "react-dom/server";

mock.module("@/paraglide/messages", () => ({
	m: {
		run_card_earlier: ({ n }: { n: number }) => `Show ${n} earlier steps`,
		run_card_step: ({ n }: { n: number }) => `Step ${n}`,
		run_card_steps: ({ n }: { n: number }) => `${n} steps`,
		run_steps_summary: () => "Steps",
	},
}));

const { TurnRunLedger } = await import("./run-step-items");

const rows = ["alpha", "beta", "gamma"].map((name) => ({
	key: name,
	node: <span>{name}</span>,
}));

const render = (mode: "expanded" | "current" | "collapsed", working = true) =>
	renderToString(
		<TurnRunLedger
			currentTool="gamma"
			elapsedSeconds={14}
			mode={mode}
			rows={rows}
			stepCount={3}
			working={working}
		/>,
	);

describe("TurnRunLedger default modes", () => {
	test("expanded shows every step and no trimming affordance", () => {
		const html = render("expanded");
		for (const name of ["alpha", "beta", "gamma"]) expect(html).toContain(name);
		expect(html).toContain('aria-expanded="true"');
		expect(html).not.toContain("earlier steps");
	});

	test("current shows only the last step with a show-earlier affordance", () => {
		const html = render("current");
		expect(html).toContain("gamma");
		expect(html).not.toContain("alpha");
		expect(html).not.toContain("beta");
		expect(html).toContain("Show 2 earlier steps");
	});

	test("collapsed renders the header only, with the current tool name", () => {
		const html = render("collapsed");
		expect(html).toContain('aria-expanded="false"');
		expect(html).toContain("Step 3");
		expect(html).toContain("gamma");
		expect(html).toContain("14s");
		expect(html).not.toContain("<ol");
		expect(html).not.toContain("alpha");
	});

	test("uses v2 RunLedger tokens without legacy colour classes", () => {
		const html = render("expanded", false);
		expect(html).toContain("bg-sunk");
		expect(html).toContain("3 steps");
		expect(html).not.toContain("text-sage");
		expect(html).not.toContain("text-terra");
	});
});
