import type { ChatRunKind } from "../run-hooks.ts";
import { extractLurkMarker } from "../trigger.ts";
import { sanitizeOutboundMetaLeaks } from "../humanize.ts";
import { delegatedWorkspaceId, RunWatchdog, spawnedWorkspaceId } from "../run-watchdog.ts";
import type { DurableConversationHostOptions, LiveRunSnapshot } from "./chat-host-types.ts";

const DEFAULT_WORKING_PROGRESS_MS = 45_000;
const DEFAULT_THINKING_PROGRESS_MS = 75_000;
const DEFAULT_TYPING_PROGRESS_MS = 6_000;

interface ProgressRun {
	readonly currentCallText: string;
	readonly kind: ChatRunKind;
	readonly runningRequest?: string;
	readonly tools: Map<string, LiveRunSnapshot["tools"][number]>;
}

export function createRunProgressObserver(input: {
	readonly activeRun: (conversationId: string) => ProgressRun | undefined;
	readonly options: DurableConversationHostOptions;
}) {
	const delegations = new Map<string, string>();
	const explicitDelayMs = input.options.progressNoticeMs;
	const delayMs = explicitDelayMs ?? DEFAULT_WORKING_PROGRESS_MS;
	const thinkingDelayMs = explicitDelayMs ?? DEFAULT_THINKING_PROGRESS_MS;
	const typingDelayMs =
		explicitDelayMs === undefined
			? DEFAULT_TYPING_PROGRESS_MS
			: Math.max(1, Math.floor(explicitDelayMs / 2));

	const isStillPending = (conversationId: string): boolean => {
		const run = input.activeRun(conversationId);
		if (run?.kind !== "chat") return false;
		const text = sanitizeOutboundMetaLeaks(run.currentCallText).text;
		if (extractLurkMarker(text).lurk) return false;
		if (text.trim().length > 0) return false;
		if (input.options.hasDirectSend?.(conversationId) === true) return false;
		return true;
	};

	const watchdog = new RunWatchdog({
		delayMs,
		thinkingDelayMs,
		typingDelayMs,
		notify: async (conversationId, requestId, toolNames, progress) => {
			if (input.options.onProgress === undefined) return false;
			const run = input.activeRun(conversationId);
			if (run?.kind !== "chat") return false;
			if (extractLurkMarker(sanitizeOutboundMetaLeaks(run.currentCallText).text).lurk) return false;
			if (
				(progress.kind === "working" || progress.kind === "typing") &&
				input.options.hasDirectSend?.(conversationId) === true
			) {
				watchdog.visible(conversationId);
				return false;
			}
			return input.options.onProgress({
				conversationId,
				isStillPending: () => isStillPending(conversationId),
				progress,
				...(run.runningRequest === undefined ? {} : { runningRequest: run.runningRequest }),
				submissionRequestId: requestId,
				toolNames,
			});
		},
	});

	return {
		async delegated(
			conversationId: string,
			kind: ChatRunKind,
			run: ProgressRun | undefined,
		): Promise<boolean> {
			if (kind !== "chat") return false;
			if (run === undefined) {
				return (await watchdog.flush(conversationId)) || delegations.has(conversationId);
			}
			const delegated = delegatedWorkspaceId([...run.tools.values()]);
			if (delegated !== undefined) {
				delegations.set(conversationId, delegated.sessionId);
				await watchdog.delegate(conversationId, delegated.toolName, delegated.sessionId);
			}
			return (await watchdog.flush(conversationId)) || delegations.has(conversationId);
		},
		async failure(
			conversationId: string,
			kind: ChatRunKind,
			run: ProgressRun | undefined,
		): Promise<boolean> {
			return kind === "chat" && this.delegated(conversationId, kind, run);
		},
		async result(
			conversationId: string,
			run: ProgressRun,
			toolName: string,
			result: unknown,
		): Promise<boolean> {
			if (run.kind !== "chat") return false;
			const output =
				typeof result === "object" && result !== null && "output" in result
					? result.output
					: undefined;
			const text = (Array.isArray(output) ? output : [])
				.map((part) =>
					typeof part === "object" &&
					part !== null &&
					"text" in part &&
					typeof part.text === "string"
						? part.text
						: "",
				)
				.join("\n");
			const sessionId = spawnedWorkspaceId({
				output: typeof result === "string" ? result : text,
				toolName,
			});
			if (sessionId === undefined) return false;
			delegations.set(conversationId, sessionId);
			await watchdog.delegate(conversationId, toolName, sessionId);
			return true;
		},
		start(conversationId: string, requestId: string, join: boolean): void {
			watchdog.start(conversationId, requestId, join);
		},
		stop(conversationId?: string): void {
			if (conversationId === undefined) {
				watchdog.stopAll();
				delegations.clear();
			} else {
				watchdog.stop(conversationId);
				delegations.delete(conversationId);
			}
		},
		tools(conversationId: string, run: ProgressRun): void {
			const visible = sanitizeOutboundMetaLeaks(run.currentCallText).text.trim().length > 0;
			watchdog.observe(conversationId, [...run.tools.values()], visible);
		},
		visible(conversationId: string): void {
			watchdog.visible(conversationId);
		},
		async unanswered(event: {
			readonly conversationId: string;
			readonly kind: ChatRunKind;
			readonly reason: string;
			readonly submissionRequestId: string;
		}): Promise<void> {
			if (event.kind !== "chat") return;
			if (
				event.reason === "Cancelled." ||
				/(?:^|\b)(?:abort|aborted)(?:\b|$)/iu.test(event.reason) ||
				event.reason.startsWith("delegated:")
			) {
				return;
			}
			if (await watchdog.flush(event.conversationId)) return;
			await input.options.onTurnUnanswered?.({ cancelled: false, ...event });
		},
	};
}
