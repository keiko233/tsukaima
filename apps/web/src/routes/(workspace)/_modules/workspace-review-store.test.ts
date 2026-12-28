import { describe, expect, mock, test } from "bun:test";
import type { WorkspaceDetail } from "@tsukaima/contracts";

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, prop) => (params?: Record<string, unknown>) => {
				if (prop === "workspace_proposals_reason_code") return `Reason code: ${params?.code}`;
				if (prop === "workspace_reason_git_identity_missing") {
					return "Set git name and email in System settings.";
				}
				return String(prop);
			},
		},
	),
}));

mock.module("@/lib/api", () => ({
	orpc: {
		admin: {
			workspace: {
				key: () => ["workspace"],
				proposals: { submit: { mutationOptions: () => ({}) } },
			},
		},
	},
}));

mock.module("@/lib/toast", () => ({
	errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
	useToast: () => ({ error: () => "id", success: () => "id" }),
}));

const {
	canSubmitWorkspaceProposal,
	extractProposalReasonCode,
	findActionableProposal,
	formatReviewCommentsMessage,
	getWorkspaceSubmitState,
	hasOpenTopOverlay,
} = await import("./workspace-review-store");
const { formatProposalError } = await import("./workspace-proposal-errors");

function baseDetail(overrides?: Partial<WorkspaceDetail>): WorkspaceDetail {
	const now = new Date().toISOString();
	return {
		proposals: [],
		references: [],
		session: {
			channelId: null,
			chat: {
				id: "c-1",
				kind: "workspace",
				platformConversationId: null,
				status: "active",
				title: "WS",
			},
			createdAt: now,
			id: "ws-1",
			isReceiving: true,
			kind: "workspace",
			status: "active",
			title: "WS",
			updatedAt: now,
		},
		targetBranch: "main",
		todos: [],
		workspace: {
			baseRef: "main",
			chatObjectId: "c-1",
			createdAt: now,
			goal: "Goal",
			id: "ws-1",
			latestMessage: null,
			parentSessionId: null,
			repositoryRoot: "/repo",
			tags: [],
			taskId: "task-1",
			taskStatus: "in_progress",
			title: "WS",
			updatedAt: now,
			workspaceKind: "coding",
		},
		...overrides,
	};
}

describe("workspace-review-store", () => {
	test("formats multiple comments into one message naming files and lines (P-WS-15)", () => {
		const text = formatReviewCommentsMessage([
			{
				body: "Keep undefined instead of 0",
				createdAt: "2026-12-28T00:00:00Z",
				id: "1",
				line: 42,
				lineText: "const value = 0;",
				path: "src/form.tsx",
				side: "new",
			},
			{
				body: "Add edge case assertion",
				createdAt: "2026-12-28T00:01:00Z",
				id: "2",
				line: 15,
				lineText: "expect(res).toBeDefined();",
				path: "src/form.test.tsx",
				side: "new",
			},
		]);
		expect(text).toContain("File: src/form.tsx:42");
		expect(text).toContain("Line: const value = 0;");
		expect(text).toContain("Comment: Keep undefined instead of 0");
		expect(text).toContain("File: src/form.test.tsx:15");
		expect(text).toContain("Comment: Add edge case assertion");
	});

	test("B4: shows submit disabled with reason while running, enables when idle with changes", () => {
		expect(
			getWorkspaceSubmitState({
				changedFileCount: 2,
				isRunning: false,
				workspaceDetail: baseDetail(),
			}),
		).toEqual({ disabled: false, reason: null, show: true });
		expect(
			getWorkspaceSubmitState({
				changedFileCount: 2,
				isRunning: true,
				workspaceDetail: baseDetail(),
			}),
		).toEqual({ disabled: true, reason: "running", show: true });
		expect(
			canSubmitWorkspaceProposal({
				changedFileCount: 2,
				isRunning: true,
				workspaceDetail: baseDetail(),
			}),
		).toBe(false);
		expect(
			getWorkspaceSubmitState({
				changedFileCount: 0,
				isRunning: false,
				workspaceDetail: baseDetail(),
			}).show,
		).toBe(false);
		expect(
			getWorkspaceSubmitState({
				changedFileCount: 2,
				isRunning: false,
				workspaceDetail: baseDetail({
					proposals: [
						{
							changedFiles: ["a.ts"],
							id: "p-1",
							requiresRestart: false,
							status: "pending_approval",
							title: "P",
						},
					],
				}),
			}).show,
		).toBe(false);
		expect(
			getWorkspaceSubmitState({
				changedFileCount: 2,
				isRunning: false,
				workspaceDetail: baseDetail({
					workspace: { ...baseDetail().workspace, workspaceKind: "sandbox" },
				}),
			}).show,
		).toBe(false);
	});

	test("finds actionable proposal only for pending_approval or approved (P-WS-16)", () => {
		expect(
			findActionableProposal([
				{
					changedFiles: ["a.ts"],
					id: "p-draft",
					requiresRestart: false,
					status: "draft",
					title: "D",
				},
				{
					changedFiles: ["a.ts"],
					id: "p-done",
					requiresRestart: false,
					status: "deployed",
					title: "M",
				},
			]),
		).toBeUndefined();
		expect(
			findActionableProposal([
				{
					changedFiles: ["a.ts"],
					id: "p-pend",
					requiresRestart: true,
					status: "pending_approval",
					title: "P",
				},
			])?.id,
		).toBe("p-pend");
		expect(
			findActionableProposal([
				{
					changedFiles: ["a.ts"],
					id: "p-app",
					requiresRestart: false,
					status: "approved",
					title: "A",
				},
			])?.id,
		).toBe("p-app");
	});

	test("maps all new proposal reason codes with next-step copy and flags", () => {
		const codes = [
			"git_identity_missing",
			"proposal_checksum_mismatch",
			"proposal_stale",
			"proposal_commit_failed",
			"proposal_forbidden_file",
			"proposal_submodule_forbidden",
			"proposal_symlink_escape",
		] as const;
		for (const code of codes) {
			const formatted = formatProposalError({ data: { reasonCode: code }, message: "raw" });
			expect(formatted.reasonCode).toBe(code);
			expect(formatted.message).toContain(code);
			expect(formatted.identityMissing).toBe(code === "git_identity_missing");
			expect(formatted.identityMismatch).toBe(
				code === "proposal_checksum_mismatch" || code === "proposal_stale",
			);
		}
		expect(extractProposalReasonCode(new Error("generic"))).toBeNull();
	});

	test("W2: detects open top overlays cleanly", async () => {
		// @ts-expect-error jsdom ships no type declarations
		const { JSDOM } = (await import("jsdom")) as unknown as {
			JSDOM: new (html: string) => { window: Window & typeof globalThis };
		};
		const { window: win } = new JSDOM("<!doctype html><body></body>");
		const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
		const prevEl = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
		Object.defineProperty(globalThis, "document", { configurable: true, value: win.document });
		Object.defineProperty(globalThis, "HTMLElement", {
			configurable: true,
			value: win.HTMLElement,
		});
		try {
			expect(hasOpenTopOverlay()).toBe(false);
			const dlg = win.document.createElement("div");
			dlg.setAttribute("role", "alertdialog");
			win.document.body.appendChild(dlg);
			expect(hasOpenTopOverlay()).toBe(true);
			dlg.setAttribute("data-closed", "");
			expect(hasOpenTopOverlay()).toBe(false);
		} finally {
			if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc);
			else Reflect.deleteProperty(globalThis, "document");
			if (prevEl) Object.defineProperty(globalThis, "HTMLElement", prevEl);
			else Reflect.deleteProperty(globalThis, "HTMLElement");
			win.close();
		}
	});
});
