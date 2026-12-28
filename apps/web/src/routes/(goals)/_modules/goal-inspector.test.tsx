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
			goals_recovery_next_retry: () => "Next retry",
			goals_recovery_not_scheduled: () => "Not scheduled",
			goals_recovery_reason: () => "Last reason",
			goals_recovery_retry_at: ({ time }: { time: string }) => `Scheduled for ${time}`,
			tasks_v2_goal_fact_recovery: () => "Auto-recovery",
			tasks_v2_goal_fact_recovery_attempts_only: ({ attempts }: { attempts: string }) =>
				`Used ${attempts}`,
			tasks_v2_goal_fact_recovery_value: ({
				attempts,
				max,
			}: {
				attempts: string;
				max: string;
			}) => `Used ${attempts} of ${max}`,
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

function goal(
	notebookKey: GoalRecord["notebookKey"],
	overrides?: {
		checkpoint?: Partial<GoalRecord["checkpoint"]>;
		stopPolicy?: Partial<GoalRecord["stopPolicy"]>;
	},
): GoalRecord {
	return goalRecordSchema.parse({
		activeExecutionId: null,
		activeJobId: null,
		adapterKind: "workflow",
		allowedCapabilities: [],
		budget: {},
		checklist: [],
		checkpoint: overrides?.checkpoint ?? {},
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
		stopPolicy: overrides?.stopPolicy ?? {},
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

describe("GoalInspector auto-recovery facts (P-TK-21)", () => {
	test("hides auto-recovery when disabled and no recovery record exists", () => {
		const client = new QueryClient();
		const html = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<GoalInspector goal={goal(null)} />
			</QueryClientProvider>,
		);

		expect(html).not.toContain("Auto-recovery");
		expect(html).not.toContain("Next retry");
		expect(html).not.toContain("Last reason");
	});

	test("renders auto-recovery once with real max when enabled", () => {
		const client = new QueryClient();
		const html = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<GoalInspector
					goal={goal(null, {
						stopPolicy: {
							autoRecover: {
								backoffBaseMs: 5_000,
								backoffMaxMs: 60_000,
								enabled: true,
								maxAttempts: 3,
								windowMs: 600_000,
							},
						},
					})}
				/>
			</QueryClientProvider>,
		);

		expect(html.split("Auto-recovery").length - 1).toBe(1);
		expect(html).toContain("Used 0 of 3");
		expect(html).not.toContain("Next retry");
	});

	test("renders attempts, next retry, and last reason without a fabricated max when only a record exists", () => {
		const client = new QueryClient();
		const html = renderToStaticMarkup(
			<QueryClientProvider client={client}>
				<GoalInspector
					goal={goal(null, {
						checkpoint: {
							recovery: {
								attempts: 2,
								lastReason: "Temporary timeout",
								nextResumeAtMs: Date.parse("2026-12-28T03:00:00.000Z"),
								pending: true,
							},
						},
					})}
				/>
			</QueryClientProvider>,
		);

		expect(html.split("Auto-recovery").length - 1).toBe(1);
		expect(html).toContain("Used 2");
		expect(html).not.toContain("of 5");
		expect(html).toContain("Next retry");
		expect(html).toContain("Scheduled for");
		expect(html).toContain("Last reason");
		expect(html).toContain("Temporary timeout");
	});
});
