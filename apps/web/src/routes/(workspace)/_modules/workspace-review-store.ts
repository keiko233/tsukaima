import type { WorkspaceDetail, WorkspaceProposalSummary } from "@tsukaima/contracts";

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

export interface WorkspaceSubmitState {
	readonly show: boolean;
	readonly disabled: boolean;
	readonly reason: "running" | null;
}

export interface ProposalMergeRequest {
	readonly proposal: WorkspaceProposalSummary;
	readonly expectedDiffChecksum?: string | undefined;
	readonly expectedSourceRevision?: string | undefined;
	readonly targetBranch?: string | null | undefined;
}

/**
 * Reads the optional `baseMoved` flag that the server adds for GAP-26 on both `workspaceDetail`
 * and pending/approved proposal summaries.
 * Remove the property casts once `packages/contracts` exports `baseMoved`.
 */
export function isProposalBaseMoved(
	proposal: WorkspaceProposalSummary | undefined,
	workspaceDetail?: WorkspaceDetail | null | undefined,
): boolean {
	if (workspaceDetail && Reflect.get(workspaceDetail, "baseMoved") === true) return true;
	if (!proposal) return false;
	return Reflect.get(proposal, "baseMoved") === true;
}

function sameFileSet(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	const sortedA = [...a].toSorted();
	const sortedB = [...b].toSorted();
	return sortedA.every((value, index) => value === sortedB[index]);
}

export function getWorkspaceSubmitState({
	workspaceDetail,
	isRunning,
	changedFileCount,
	currentDiffChecksum,
	currentFiles,
}: {
	readonly workspaceDetail: WorkspaceDetail | null | undefined;
	readonly isRunning: boolean;
	readonly changedFileCount: number;
	readonly currentDiffChecksum?: string | undefined;
	readonly currentFiles?: readonly string[] | undefined;
}): WorkspaceSubmitState {
	if (!workspaceDetail) return { disabled: false, reason: null, show: false };
	const ws = workspaceDetail.workspace;
	if (ws.workspaceKind !== "coding") return { disabled: false, reason: null, show: false };
	if (!ws.taskId || changedFileCount <= 0) return { disabled: false, reason: null, show: false };
	const newest = workspaceDetail.proposals[0];
	if (newest && !isProposalBaseMoved(newest, workspaceDetail)) {
		if (
			newest.status === "pending_approval" ||
			newest.status === "approved" ||
			newest.status === "deploying"
		) {
			return { disabled: false, reason: null, show: false };
		}
		if (newest.status === "deployed") {
			const unchangedByChecksum =
				currentDiffChecksum !== undefined &&
				newest.diffChecksum !== undefined &&
				currentDiffChecksum === newest.diffChecksum;
			const unchangedByFiles =
				currentFiles !== undefined && sameFileSet(currentFiles, newest.changedFiles);
			if (
				unchangedByChecksum ||
				unchangedByFiles ||
				(currentDiffChecksum === undefined && currentFiles === undefined)
			) {
				return { disabled: false, reason: null, show: false };
			}
		}
	}
	if (isRunning) {
		return { disabled: true, reason: "running", show: true };
	}
	return { disabled: false, reason: null, show: true };
}

export function canSubmitWorkspaceProposal(input: {
	readonly workspaceDetail: WorkspaceDetail | null | undefined;
	readonly isRunning: boolean;
	readonly changedFileCount: number;
}): boolean {
	const state = getWorkspaceSubmitState(input);
	return state.show && !state.disabled;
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

export function extractProposalConflictFiles(error: unknown): string[] {
	if (typeof error !== "object" || error === null) return [];
	const data = Reflect.get(error, "data") as unknown;
	if (typeof data !== "object" || data === null) return [];
	const files = Reflect.get(data, "files") as unknown;
	if (!Array.isArray(files)) return [];
	return files.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

export function extractProposalTotalFiles(error: unknown): number | null {
	if (typeof error !== "object" || error === null) return null;
	const data = Reflect.get(error, "data") as unknown;
	if (typeof data !== "object" || data === null) return null;
	const total = Reflect.get(data, "totalFiles") as unknown;
	return typeof total === "number" && Number.isFinite(total) && total >= 0
		? Math.floor(total)
		: null;
}

const OVERLAY_ROLES = ["dialog", "alertdialog", "menu"] as const;
const OVERLAY_SLOTS = [
	"dialog-content",
	"alert-dialog-content",
	"menu-content",
	"popover-content",
] as const;

export function hasOpenTopOverlay(): boolean {
	if (typeof document === "undefined") return false;
	const selector = [
		...OVERLAY_ROLES.map((role) => `[role="${role}"]`),
		...OVERLAY_SLOTS.map((slot) => `[data-slot="${slot}"]`),
	].join(", ");
	const nodes = document.querySelectorAll(selector);
	for (const node of nodes) {
		if (!(node instanceof HTMLElement)) continue;
		if (node.dataset.closed !== undefined || node.getAttribute("data-state") === "closed") {
			continue;
		}
		if (node.hasAttribute("hidden") || node.getAttribute("aria-hidden") === "true") continue;
		return true;
	}
	return false;
}
