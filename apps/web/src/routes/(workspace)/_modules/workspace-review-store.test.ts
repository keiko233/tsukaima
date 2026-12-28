import { describe, expect, test } from "bun:test";
import type { WorkspaceDetail } from "@tsukaima/contracts";
import {
	canSubmitWorkspaceProposal,
	extractProposalReasonCode,
	findActionableProposal,
	formatReviewCommentsMessage,
} from "./workspace-review-store";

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

	test("checks proposal submit eligibility (P-WS-19)", () => {
		expect(
			canSubmitWorkspaceProposal({
				changedFileCount: 2,
				isRunning: false,
				workspaceDetail: baseDetail(),
			}),
		).toBe(true);
		expect(
			canSubmitWorkspaceProposal({
				changedFileCount: 2,
				isRunning: true,
				workspaceDetail: baseDetail(),
			}),
		).toBe(false);
		expect(
			canSubmitWorkspaceProposal({
				changedFileCount: 0,
				isRunning: false,
				workspaceDetail: baseDetail(),
			}),
		).toBe(false);
		expect(
			canSubmitWorkspaceProposal({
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
			}),
		).toBe(false);
		expect(
			canSubmitWorkspaceProposal({
				changedFileCount: 2,
				isRunning: false,
				workspaceDetail: baseDetail({
					workspace: { ...baseDetail().workspace, workspaceKind: "sandbox" },
				}),
			}),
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

	test("extracts reasonCode from ORPC-shaped errors", () => {
		expect(
			extractProposalReasonCode({ data: { reasonCode: "base_moved" }, message: "moved" }),
		).toBe("base_moved");
		expect(extractProposalReasonCode(new Error("generic"))).toBeNull();
	});
});
