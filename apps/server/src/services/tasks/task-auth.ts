import type { AgentTaskSummary } from "@tsukaima/contracts";
import { parseAuthChainSnapshot, type AuthChain } from "@tsukaima/core";
import type { AgentTaskRow } from "./agent-task-store.ts";

export class AgentTaskError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = "AgentTaskError";
		this.code = code;
	}
}

function isTaskAdminScoped(task: AgentTaskRow): boolean {
	const snapshot = parseAuthChainSnapshot(task.authChainSnapshotJson);
	return snapshot !== undefined && !snapshot.tainted && snapshot.principal.isAdmin;
}

/**
 * Verify read-only visibility (`task_list`, `task_get`, `task_wait`).
 * Allows:
 * - Untainted admin principals within the same root or owner session
 * - Untainted matching identified principals within the owning session
 * - Untainted same-session system wakeup observers (`principal.id === null`), excluding
 *   admin-scoped tasks inside multi-party group chats (mirroring `isParentSessionObserver`).
 */
export function canReadTask(
	callerChain: AuthChain,
	callerSessionId: string,
	task: AgentTaskRow,
): boolean {
	if (callerChain.tainted) return false;
	const sameScope =
		task.ownerSessionId === callerSessionId || task.rootConversationId === callerSessionId;
	if (!sameScope) return false;
	if (callerChain.principal.isAdmin) return true;
	if (
		callerChain.principal.id !== null &&
		task.ownerPrincipalId !== null &&
		callerChain.principal.id === task.ownerPrincipalId
	) {
		return true;
	}
	// Read-only observer access for non-privileged same-session wakeup turns
	if (callerChain.principal.id === null && task.ownerSessionId === callerSessionId) {
		if (callerChain.principal.chatKind === "group" && isTaskAdminScoped(task)) {
			return false;
		}
		return true;
	}
	return false;
}

export function assertCanReadTask(
	callerChain: AuthChain,
	callerSessionId: string,
	task: AgentTaskRow,
): void {
	if (!canReadTask(callerChain, callerSessionId, task)) {
		throw new AgentTaskError(
			"principal_mismatch_denied",
			`Caller is not authorized to inspect task "${task.id}"`,
		);
	}
}

/**
 * Verify mutating control (`task_cancel`, `task_input`).
 * Strictly requires an untainted admin OR an untainted identified principal matching the
 * task owner; unauthenticated system wakeup turns (`principal.id === null`) are always denied.
 */
export function assertCanControlTask(
	callerChain: AuthChain,
	callerSessionId: string,
	task: AgentTaskRow,
): void {
	if (callerChain.tainted) {
		throw new AgentTaskError(
			"principal_mismatch_denied",
			`Tainted principal cannot control task "${task.id}"`,
		);
	}
	if (
		callerChain.principal.isAdmin &&
		(task.ownerSessionId === callerSessionId ||
			task.rootConversationId === callerSessionId ||
			callerChain.principal.kind === "web")
	) {
		return;
	}
	if (
		callerChain.principal.id !== null &&
		task.ownerPrincipalId !== null &&
		callerChain.principal.id === task.ownerPrincipalId &&
		task.ownerSessionId === callerSessionId
	) {
		return;
	}
	throw new AgentTaskError(
		"principal_mismatch_denied",
		`Caller is not authorized to control task "${task.id}"`,
	);
}

/**
 * Format compact `<active-tasks>` ephemeral turn-context XML (<= 600 chars, max 8 items).
 */
export function renderActiveTasksContextXml(
	tasks: readonly AgentTaskSummary[],
	nowMs = Date.now(),
): string | undefined {
	if (tasks.length === 0) return undefined;
	const lines: string[] = [
		`<active-tasks count="${tasks.length}" note="Tasks with wakeup=auto_wake notify automatically upon completion; do not spin-poll task_get in a loop.">`,
	];
	let totalChars = lines[0]!.length;
	for (const task of tasks.slice(0, 8)) {
		const elapsedSec = Math.max(0, Math.round((nowMs - task.createdAtMs) / 1_000));
		const progressAttr =
			task.progress?.current !== undefined &&
			task.progress.current !== null &&
			task.progress.total !== undefined &&
			task.progress.total !== null
				? ` progress="${task.progress.current}/${task.progress.total}"`
				: task.progress?.message
					? ` progress="${escapeXmlAttr(task.progress.message.slice(0, 60))}"`
					: "";
		const inputAttr =
			task.status === "waiting_input" && task.inputRequest !== null
				? ` prompt="${escapeXmlAttr(task.inputRequest.prompt.slice(0, 80))}"`
				: "";
		const line = `  <task id="${task.id}" tool="${escapeXmlAttr(task.toolName)}" status="${task.status}" elapsed="${elapsedSec}s" wakeup="${task.wakeupPolicy}"${progressAttr}${inputAttr} />`;
		if (totalChars + line.length + 20 > 600) break;
		lines.push(line);
		totalChars += line.length + 1;
	}
	lines.push("</active-tasks>");
	return lines.join("\n");
}

export function escapeXmlAttr(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}
