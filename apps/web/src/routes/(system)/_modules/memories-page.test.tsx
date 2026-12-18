import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { MemoryRow } from "@tsukaima/contracts";
import { MemoryRows } from "./memory-rows";

const listInputs: unknown[] = [];

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, property) => {
				if (typeof property !== "string") return undefined;
				if (property === "memories_filter_project") return () => "Project";
				if (property === "memories_filter_project_clear") return () => "Clear project filter";
				return () => property;
			},
		},
	),
}));

mock.module("@/lib/toast", () => ({
	errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
	useToast: () => ({
		dismiss: () => {},
		error: () => "",
		info: () => "",
		loading: () => "",
		show: () => "",
		success: () => "",
		update: () => {},
	}),
}));

mock.module("@/lib/api", () => {
	const procedure = {
		key: () => ["admin", "memory"],
		mutationOptions: () => ({
			mutationFn: async () => undefined,
			mutationKey: ["admin", "memory"],
		}),
		queryOptions: (options?: { readonly input?: unknown }) => {
			listInputs.push(options?.input);
			return {
				enabled: false,
				queryFn: async () => [],
				queryKey: ["admin", "memory", "list", options?.input],
			};
		},
	};
	return {
		client: {},
		orpc: {
			admin: {
				memory: {
					approve: procedure,
					compact: procedure,
					expire: procedure,
					key: () => ["admin", "memory"],
					list: procedure,
					pin: procedure,
					reject: procedure,
					revoke: procedure,
					update: procedure,
				},
			},
		},
	};
});

const { MemoriesPage } = await import("./memories-page");
const { clearProjectIdParam } = await import("./memories-project-filter");

const memory: MemoryRow = {
	confidence: 0.9,
	content: "The project is called Aurora.",
	conversationId: "session-1",
	createdAt: "2026-11-13T10:00:00.000Z",
	createdBy: "agent",
	dedupeKey: "dedupe-1",
	embeddingModel: null,
	evidenceJson: null,
	expiresAt: null,
	extractionModel: "deterministic",
	extractionPromptVersion: "memory-extract-v1",
	id: "memory-1",
	importance: 0.8,
	kind: "fact",
	pinned: true,
	projectId: null,
	revokedAt: null,
	scope: "conversation",
	sourceActivityId: null,
	sourceConversationId: "session-1",
	sourceEntryId: null,
	sourceMessageId: "message-1",
	status: "pending",
	subjectUserId: null,
	summary: "Project is called Aurora",
	updatedAt: "2026-11-13T10:00:00.000Z",
	visibility: "private",
};

function renderWithQuery(component: ReactNode) {
	return renderToStaticMarkup(
		<QueryClientProvider client={new QueryClient()}>{component}</QueryClientProvider>,
	);
}

describe("memories WebUI", () => {
	test("renders scoped memory rows with status and pin metadata", () => {
		const html = renderToStaticMarkup(<MemoryRows memories={[memory]} />);
		expect(html).toContain("Project is called Aurora");
		expect(html).toContain("The project is called Aurora.");
		expect(html).toContain("0.90");
		expect(html).toContain("conversation/fact");
		expect(html).toContain("memory-1");
	});

	test("renders the empty state", () => {
		expect(renderToStaticMarkup(<MemoryRows memories={[]} />)).toContain("No memories match");
	});

	test("renders the project id in project-scoped row metadata", () => {
		const html = renderToStaticMarkup(
			<MemoryRows
				memories={[{ ...memory, projectId: "goal-aurora", scope: "project" }]}
			/>,
		);
		expect(html).toContain("project/fact");
		expect(html).toContain("goal-aurora");
	});

	test("renders the project filter pill, sends projectId to the list query, and clears only that param", () => {
		listInputs.length = 0;
		const html = renderWithQuery(
			<MemoriesPage
				initialScope="project"
				projectFilter={{ onClear: () => {}, projectId: "goal-aurora" }}
			/>,
		);
		expect(html).toContain("Project");
		expect(html).toContain("goal-aurora");
		expect(html).toContain('aria-label="Clear project filter"');
		expect(listInputs).toEqual([
			{
				limit: 200,
				projectId: "goal-aurora",
				scope: "project",
			},
		]);
		expect(
			clearProjectIdParam({
				projectId: "goal-aurora",
				scope: "project",
				status: "pending",
			}),
		).toEqual({ scope: "project", status: "pending" });
	});
});
