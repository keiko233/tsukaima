import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("@/paraglide/messages", () => ({
	m: {
		goals_adapter_device: () => "Device",
		goals_adapter_workflow: () => "Workflow",
		goals_create_heading: () => "Start a new Goal",
		goals_create_notebook_hint: () =>
			"Leave empty to use the automatic notebook for this device; the same key shares notes across Goals.",
		goals_create_notebook_invalid: () =>
			"Use 1–48 lowercase letters, numbers, or hyphens, and start and end with a letter or number.",
		goals_create_notebook_label: () => "Notebook (optional)",
		goals_field_adapter: () => "Adapter",
		goals_field_max_turns: () => "Max model turns",
		goals_field_mode: () => "Stop policy",
		goals_field_objective: () => "Objective",
		goals_field_target: () => "Target ID (optional)",
		goals_field_title: () => "Title (optional)",
		goals_mode_bounded: () => "Complete when objective is achieved",
		goals_mode_open_ended: () => "Open-ended",
		goals_objective_placeholder: () => "Describe the objective",
		goals_start_button: () => "Start Goal",
		goals_title_placeholder: () => "Goal title",
		tasks_v2_goal_create_cancel: () => "Cancel",
		tasks_v2_goal_max_turns_unit: () => "turns",
	},
}));

const { buildGoalCreateInput, DEFAULT_GOAL_CREATE_DRAFT, GoalCreateForm } =
	await import("./goal-create-form");

function makeDraft(overrides: Partial<typeof DEFAULT_GOAL_CREATE_DRAFT> = {}) {
	return {
		...DEFAULT_GOAL_CREATE_DRAFT,
		objective: "Monitor the synthetic deployment.",
		...overrides,
	};
}

describe("Goals create form", () => {
	test("disables submit and shows an inline error for an invalid notebook key", () => {
		const html = renderToStaticMarkup(
			<GoalCreateForm
				draft={makeDraft({ notebook: "Shared-Notes" })}
				errorText={null}
				isPending={false}
				onChange={() => {}}
				onSubmit={() => {}}
			/>,
		);
		expect(html).toContain('placeholder="Leave empty to use the automatic notebook');
		expect(html).toContain('aria-invalid="true"');
		expect(html).toContain('data-slot="field-error"');
		expect(html).toContain("Use 1–48 lowercase letters, numbers, or hyphens");
		const submitButton = html.match(/<button[^>]*type="submit"[^>]*>/)?.[0] ?? "";
		expect(submitButton).toContain('type="submit"');
		expect(submitButton).toContain('disabled=""');
	});

	test("accepts a valid trimmed notebook key and sends it in the mutation input", () => {
		const draft = makeDraft({ notebook: "  shared-notes  " });
		const html = renderToStaticMarkup(
			<GoalCreateForm
				draft={draft}
				errorText={null}
				isPending={false}
				onChange={() => {}}
				onSubmit={() => {}}
			/>,
		);
		expect(html).not.toContain('aria-invalid="true"');
		expect(html).not.toContain('data-slot="field-error"');
		const submitButton = html.match(/<button[^>]*type="submit"[^>]*>/)?.[0] ?? "";
		expect(submitButton).not.toContain('disabled=""');
		expect(buildGoalCreateInput(draft).notebook).toBe("shared-notes");
	});

	test("omits the notebook property when the key is empty", () => {
		for (const notebook of ["", "   "]) {
			const input = buildGoalCreateInput(makeDraft({ notebook }));
			expect("notebook" in input).toBe(false);
		}
	});
});
