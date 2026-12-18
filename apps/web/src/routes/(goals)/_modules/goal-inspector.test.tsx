import { describe, expect, mock, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { goalRecordSchema, type GoalRecord } from "@tsukaima/contracts";

// Spread the real module: bun applies mock.module process-wide, so a partial mock would break
// sibling test files that import other router exports.
const actualRouter = await import("@tanstack/react-router");
mock.module("@tanstack/react-router", () => ({
	...actualRouter,
	Link: ({
		children,
		search,
		to,
	}: {
		children: React.ReactNode;
		search?: Record<string, string>;
		to?: string;
	}) => {
		const query = new URLSearchParams(search).toString();
		return createElement("a", { href: `${to ?? ""}?${query}` }, children);
	},
}));

mock.module("@/lib/api", () => ({ client: {}, orpc: {} }));

mock.module("@/paraglide/messages", () => ({
	m: {
		goals_budget_heading: () => "Budget & Usage",
		goals_events_empty: () => "No events recorded yet.",
		goals_events_heading: () => "Event Timeline",
		goals_field_objective: () => "Objective",
		goals_notebook_label: () => "Notebook",
		goals_notebook_open: () => "Open memories",
		goals_tab_overview: () => "Overview",
		goals_usage_fast_path_steps: () => "fast-path steps",
		goals_usage_fast_path_turns: () => "fast-path turns",
		goals_usage_tool_calls: () => "tool calls",
		inspector_close: () => "Close inspector",
	},
}));

const { GoalInspector } = await import("./goal-inspector");

function goal(notebookKey: GoalRecord["notebookKey"]): GoalRecord {
	return goalRecordSchema.parse({
		activeExecutionId: null,
		activeJobId: null,
		adapterKind: "workflow",
		allowedCapabilities: [],
		budget: {},
		checklist: [],
		checkpoint: {},
		constraints: [],
		createdAt: "2026-01-01T00:00:00.000Z",
		durableConversationId: "conversation-1",
		failureReason: null,
		id: "goal-1",
		lastHeartbeatAt: null,
		nextRunAt: null,
		notebookKey,
		notificationState: {},
		objective: "Synthetic objective",
		originChatKind: null,
		ownerDisplayName: null,
		ownerIsAdmin: false,
		ownerPlatformId: null,
		ownerUserId: null,
		parentChatObjectId: null,
		parentSessionId: null,
		sessionId: "session-1",
		stage: "running",
		status: "running",
		stopPolicy: {},
		summary: null,
		targetId: null,
		title: "Synthetic goal",
		updatedAt: "2026-01-01T00:00:00.000Z",
		usage: {},
		version: 1,
	});
}

describe("GoalInspector notebook row", () => {
	test("links the goal notebook to its project memories", () => {
		const html = renderToStaticMarkup(
			<GoalInspector goal={goal("release-watch")} onClose={() => {}} />,
		);

		expect(html).toContain("Notebook");
		expect(html).toContain("release-watch");
		expect(html).toContain("Open memories");
		expect(html).toContain('href="/memories?scope=project&amp;projectId=goal-release-watch"');
	});

	test("omits the notebook row for legacy goals without a key", () => {
		const html = renderToStaticMarkup(<GoalInspector goal={goal(null)} onClose={() => {}} />);

		expect(html).not.toContain("Notebook");
		expect(html).not.toContain("Open memories");
		expect(html).not.toContain("/memories");
	});
});
