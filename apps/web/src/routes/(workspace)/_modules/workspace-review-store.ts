import type { WorkspaceDetail, WorkspaceProposalSummary } from "@tsukaima/contracts";
import { isNonCodingWorkspace } from "./workspace-header";

export interface ReviewComment {
	readonly id: string;
	readonly path: string;
	readonly line: number;
	readonly side: "old" | "new";
	readonly lineText: string;
	readonly body: string;
	readonly createdAt: string;
}

export function reviewCommentsKey(sessionId: string): string {
	return `tsukaima.webui.review-comments.${sessionId}`;
}

export function reviewReadKey(sessionId: string): string {
	return `tsukaima.webui.review-read.${sessionId}`;
}

export function loadReviewComments(sessionId: string): ReviewComment[] {
	if (typeof window === "undefined") return [];
	try {
		const raw = window.localStorage.getItem(reviewCommentsKey(sessionId));
		if (!raw) return [];
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(item): item is ReviewComment =>
				typeof item === "object" &&
				item !== null &&
				typeof (item as ReviewComment).id === "string" &&
				typeof (item as ReviewComment).path === "string" &&
				typeof (item as ReviewComment).line === "number" &&
				typeof (item as ReviewComment).body === "string",
		);
	} catch {
		return [];
	}
}

export function saveReviewComments(sessionId: string, comments: readonly ReviewComment[]): void {
	if (typeof window === "undefined") return;
	try {
		if (comments.length === 0) window.localStorage.removeItem(reviewCommentsKey(sessionId));
		else window.localStorage.setItem(reviewCommentsKey(sessionId), JSON.stringify(comments));
	} catch {
		// Ignore storage errors.
	}
}

export function loadReadChecksums(sessionId: string): Record<string, string> {
	if (typeof window === "undefined") return {};
	try {
		const raw = window.localStorage.getItem(reviewReadKey(sessionId));
		if (!raw) return {};
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		return parsed as Record<string, string>;
	} catch {
		return {};
	}
}

export function saveReadChecksums(sessionId: string, map: Readonly<Record<string, string>>): void {
	if (typeof window === "undefined") return;
	try {
		if (Object.keys(map).length === 0) window.localStorage.removeItem(reviewReadKey(sessionId));
		else window.localStorage.setItem(reviewReadKey(sessionId), JSON.stringify(map));
	} catch {
		// Ignore storage errors.
	}
}

export function formatReviewCommentsMessage(comments: readonly ReviewComment[]): string {
	return comments
		.map((comment) => {
			const snippet = comment.lineText.trim();
			return [
				`File: ${comment.path}:${comment.line}`,
				...(snippet.length > 0 ? [`Line: ${snippet}`] : []),
				`Comment: ${comment.body.trim()}`,
			].join("\n");
		})
		.join("\n\n");
}

export function canSubmitWorkspaceProposal({
	workspaceDetail,
	isRunning,
	changedFileCount,
}: {
	readonly workspaceDetail: WorkspaceDetail | null | undefined;
	readonly isRunning: boolean;
	readonly changedFileCount: number;
}): boolean {
	if (!workspaceDetail) return false;
	const ws = workspaceDetail.workspace;
	if (isNonCodingWorkspace(ws) || ws.workspaceKind !== "coding") return false;
	if (!ws.taskId || isRunning || changedFileCount <= 0) return false;
	const newest = workspaceDetail.proposals[0];
	if (
		newest &&
		(newest.status === "pending_approval" ||
			newest.status === "approved" ||
			newest.status === "deploying")
	) {
		return false;
	}
	return true;
}

export function findActionableProposal(
	proposals: readonly WorkspaceProposalSummary[] | undefined,
): WorkspaceProposalSummary | undefined {
	if (!proposals) return undefined;
	return proposals.find(
		(proposal) => proposal.status === "pending_approval" || proposal.status === "approved",
	);
}

export function extractProposalReasonCode(error: unknown): string | null {
	if (typeof error !== "object" || error === null) return null;
	const data = Reflect.get(error, "data") as unknown;
	if (typeof data !== "object" || data === null) return null;
	const code = Reflect.get(data, "reasonCode") as unknown;
	return typeof code === "string" && code.length > 0 ? code : null;
}
