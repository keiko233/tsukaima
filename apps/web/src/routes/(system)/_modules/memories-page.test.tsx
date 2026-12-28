import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { MemoryRow } from "@tsukaima/contracts";
import { UnsavedChangesProvider } from "@tsukaima/ui";

const listInputs: unknown[] = [];

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, property) => {
				if (typeof property !== "string") return undefined;
				if (property === "memories_filter_project") return () => "Project";
				if (property === "memories_filter_project_clear") return () => "Clear project filter";
				if (property === "memories_scope") return ({ scope }: { readonly scope: string }) => scope;
				if (property === "library_memories_scope_conversation") return () => "Chats";
				if (property === "library_memories_scope_project") return () => "Projects";
				if (property === "library_memories_confidence")
					return ({ percent }: { readonly percent: number }) => `${percent}% sure`;
				if (property === "library_memories_created_by_user") return () => "Added by you";
				return () => property;
			},
		},
	),
}));

mock.module("@/lib/use-event-stream", () => ({
	useConnection: () => ({
		connected: true,
		disconnected: false,
		lastEventAt: null,
		retry: () => {},
	}),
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
	const chatProcedure = {
		key: () => ["admin", "chats"],
		queryOptions: () => ({
			enabled: false,
			queryFn: async () => [],
			queryKey: ["admin", "chats", "list"],
		}),
	};
	const usersProcedure = {
		key: () => ["admin", "users"],
		queryOptions: () => ({
			enabled: false,
			queryFn: async () => [],
			queryKey: ["admin", "users", "list"],
		}),
	};
	return {
		client: {},
		orpc: {
			admin: {
				chats: {
					key: () => ["admin", "chats"],
					list: chatProcedure,
				},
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
				users: {
					key: () => ["admin", "users"],
					list: usersProcedure,
				},
			},
		},
	};
});

const { MemoryRows } = await import("./memory-rows");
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
		<QueryClientProvider client={new QueryClient()}>
			<UnsavedChangesProvider>{component}</UnsavedChangesProvider>
		</QueryClientProvider>,
	);
}

describe("memories WebUI", () => {
	test("renders scoped memory rows with summary, content, and scope tag", () => {
		const html = renderToStaticMarkup(<MemoryRows memories={[memory]} />);
		expect(html).toContain("Project is called Aurora");
		expect(html).toContain("The project is called Aurora.");
		expect(html).toContain("Chats");
		expect(html).toContain('data-memory-id="memory-1"');
	});

	test("shows low confidence only when under 60% and Added by you for user memories", () => {
		const high = renderToStaticMarkup(<MemoryRows memories={[memory]} />);
		expect(high).not.toContain("% sure");

		const low = renderToStaticMarkup(
			<MemoryRows memories={[{ ...memory, confidence: 0.45, createdBy: "user" }]} />,
		);
		expect(low).toContain("45% sure");
		expect(low).toContain("Added by you");
	});

	test("renders the empty state", () => {
		expect(renderToStaticMarkup(<MemoryRows memories={[]} />)).toContain("No memories match");
	});

	test("renders the project id in project-scoped row metadata", () => {
		const html = renderToStaticMarkup(
			<MemoryRows memories={[{ ...memory, projectId: "goal-aurora", scope: "project" }]} />,
		);
		expect(html).toContain("Projects");
		expect(html).toContain("goal-aurora");
	});

	test("renders the project filter chip, sends projectId to the list query, and clears only that param", () => {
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
		expect(listInputs[0]).toEqual({
			limit: 100,
			projectId: "goal-aurora",
			scope: "project",
		});
		expect(
			clearProjectIdParam({
				projectId: "goal-aurora",
				scope: "project",
				status: "pending",
			}),
		).toEqual({ scope: "project", status: "pending" });
	});

	test("resolves user display name via admin.users.list instead of raw user id (L3)", () => {
		const queryClient = new QueryClient();
		queryClient.setQueryData(
			["admin", "memory", "list", { limit: 100 }],
			[
				{
					...memory,
					conversationId: null,
					id: "mem-user-1",
					pinned: false,
					scope: "user",
					sourceConversationId: null,
					status: "active",
					subjectUserId: "usr-syn-9",
				},
			],
		);
		queryClient.setQueryData(
			["admin", "users", "list"],
			[
				{
					displayName: "Cedar Fox",
					id: "usr-syn-9",
					identities: [],
					kind: "human",
					notes: null,
					preferredName: "Cedar",
					trustLevel: "normal",
				},
			],
		);
		const html = renderToStaticMarkup(
			<QueryClientProvider client={queryClient}>
				<UnsavedChangesProvider>
					<MemoriesPage />
				</UnsavedChangesProvider>
			</QueryClientProvider>,
		);
		expect(html).toContain("Cedar");
		expect(html).not.toContain("usr-syn-9");
	});
});
