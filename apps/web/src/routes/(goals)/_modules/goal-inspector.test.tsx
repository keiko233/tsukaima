import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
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

mock.module("@/lib/api", () => ({
	client: {},
	orpc: {
		admin: {
			goals: {
				events: {
					queryOptions: () => ({
						queryFn: async () => [],
						queryKey: ["goals", "events"],
					}),
				},
			},
			memory: {
				list: {
					queryOptions: () => ({
						queryFn: async () => [],
						queryKey: ["memory", "list"],
					}),
				},
			},
			modelRouting: {
				get: {
					queryOptions: () => ({
						queryFn: async () => ({ roles: [] }),
						queryKey: ["modelRouting", "get"],
					}),
				},
			},
		},
	},
}));

mock.module("@/paraglide/runtime", () => ({
	getLocale: () => "en",
}));

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{
			goals_notebook_open: () => "Open memories",
			tasks_v2_goal_section_notes: () => "Notes learned",
		},
		{
			get: (target, prop) => {
				if (prop in target) return target[prop as keyof typeof target];
				return () => String(prop);
			},
		},
	),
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
	test("links the goal notebook to its project memories at /library/memories (P-TK-10)", () => {
		const client = new QueryClient();
		const html = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<GoalInspector goal={goal("release-watch")} />
			</QueryClientProvider>,
		);

		expect(html).toContain("Notes learned");
		expect(html).toContain("release-watch");
		expect(html).toContain("Open memories");
		expect(html).toContain('href="/library/memories?scope=project&amp;projectId=goal-release-watch"');
	});

	test("omits the notebook row for legacy goals without a key", () => {
		const client = new QueryClient();
		const html = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<GoalInspector goal={goal(null)} />
			</QueryClientProvider>,
		);

		expect(html).not.toContain("Notes learned");
		expect(html).not.toContain("Open memories");
		expect(html).not.toContain("/library/memories");
	});
});
