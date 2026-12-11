import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("@/paraglide/messages", () => ({
	m: {
		run_card_earlier: ({ n }: { n: number }) => `Show ${n} earlier steps`,
		run_card_step: ({ n }: { n: number }) => `Step ${n}`,
		run_card_steps: ({ n }: { n: number }) => `${n} steps`,
		run_steps_summary: () => "Steps",
	},
}));

const { RunCard, resolveRunCardView } = await import("./run-card");

const rows = ["alpha", "beta", "gamma"].map((name) => ({
	key: name,
	node: <span>{name}</span>,
}));

const render = (mode: "expanded" | "current" | "collapsed", working = true) =>
	renderToStaticMarkup(
		<RunCard
			currentTool="gamma"
			elapsedSeconds={14}
			mode={mode}
			rows={rows}
			stepCount={3}
			working={working}
		/>,
	);

describe("RunCard default modes", () => {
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

	test("header is a tall touch target and the card has no success colouring", () => {
		const html = render("expanded", false);
		expect(html).toContain("min-h-11");
		expect(html).toContain("3 steps");
		expect(html).not.toContain("text-sage");
		expect(html).not.toContain("text-terra");
	});

	test("operator toggle wins over the default and revealing earlier steps is per card", () => {
		expect(resolveRunCardView({ mode: "collapsed", rowCount: 3, showAll: false, userOpen: true })).toEqual({
			hidden: 0,
			open: true,
		});
		expect(resolveRunCardView({ mode: "expanded", rowCount: 3, showAll: false, userOpen: false })).toEqual({
			hidden: 0,
			open: false,
		});
		expect(resolveRunCardView({ mode: "current", rowCount: 3, showAll: false, userOpen: undefined })).toEqual({
			hidden: 2,
			open: true,
		});
		expect(resolveRunCardView({ mode: "current", rowCount: 3, showAll: true, userOpen: undefined })).toEqual({
			hidden: 0,
			open: true,
		});
	});
});
