import { logIdOf } from "@tanstack/ai-harness";
import type { MessageEnvelope } from "@tsukaima/contracts";
import {
	createFakeModel,
	createSlowStreamingModel,
	TanStackConversationHost,
	type ConversationAnswer,
} from "@tsukaima/core";
import { openChaoticPersistence, type ChaoticPersistenceOptions } from "./open-chaotic-storage.ts";

export interface RestartDrillResult {
	readonly committedBeforeRestart: boolean;
	readonly conversationId: string;
	readonly entryCountAfterRestart: number;
	readonly injectedFailures: number;
	readonly logEntriesAfterRestart: number;
	readonly observedAfterRestart: boolean;
	readonly resumedAnswerText: string | undefined;
}

const drillEnvelope = (id: string, text: string): MessageEnvelope => ({
	channelId: "chaos-drill",
	channelKind: "webui",
	conversationKey: { kind: "webui" },
	id,
	mentions: [],
	parts: [{ text, type: "text" }],
	sender: { displayName: "DrillUser", id: "drill-user", platformId: "drill-user" },
	source: { timestampMs: 1_000 },
});

async function waitFor<T>(
	read: () => Promise<T | undefined> | T | undefined,
	timeoutMs = 10_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await read();
		if (value !== undefined) return value;
		await Bun.sleep(20);
	}
	throw new Error("Timed out waiting for chaos restart drill condition");
}

/**
 * Run a real SQLite (`domain.sqlite`) fault-injection + recoverable restart drill using
 * {@link TanStackConversationHost} and {@link openChaoticPersistence}.
 *
 * Phase 1: injects transient failures on persistence operations while committing a conversation turn,
 * then starts a second slow-streaming turn and shuts down with `recoverable: true`.
 * Phase 2: reopens a fresh host on the same SQLite file, resumes pending work, and verifies that
 * both committed entries and the resumed turn's answer are durably observed.
 */
export async function runRestartDrill(
	path: string,
	options: ChaoticPersistenceOptions = {},
): Promise<RestartDrillResult> {
	let injectedFailures = 0;
	const first = await openChaoticPersistence(path, {
		...options,
		fail: (operation) => {
			if (options.fail?.(operation)) {
				injectedFailures += 1;
				return true;
			}
			if ((operation === "append" || operation === "set") && injectedFailures < 2) {
				injectedFailures += 1;
				return true;
			}
			return false;
		},
	});

	let conversationId: string;
	let firstAnswer: ConversationAnswer | undefined;
	let inFlightStarted = false;
	let firstRequestId: string | undefined;
	let secondRequestId: string | undefined;

	const firstHost = new TanStackConversationHost({
		model: createFakeModel({ responses: ["before-restart"] }),
		onAnswer: (answer) => {
			firstAnswer = answer;
		},
		onTurnAdmitted: (turn) => {
			if (firstRequestId === undefined) firstRequestId = turn.submissionRequestId;
			else secondRequestId = turn.submissionRequestId;
		},
		persistence: first.persistence,
	});
	try {
		conversationId = await firstHost.createConversation();
		await firstHost.append({
			conversationId,
			envelope: drillEnvelope("drill-env-1", "persist across restart"),
			forceSubmit: true,
			submittedAtMs: 1_000,
		});
		await waitFor(() => firstAnswer);

		// Start a second slow turn and perform a recoverable shutdown before it settles.
		firstHost.setModel(
			createSlowStreamingModel(["chunk-1", "chunk-2", "chunk-3"], { delayMs: 250 }),
		);
		await firstHost.append({
			conversationId,
			envelope: drillEnvelope("drill-env-2", "resume after restart"),
			forceSubmit: true,
			submittedAtMs: 2_000,
		});
		await waitFor(async () => {
			const live = await firstHost.conversationActivity(conversationId);
			if (live?.busy === true) {
				inFlightStarted = true;
				return true;
			}
			return undefined;
		});
		await firstHost.close({ recoverable: true });
	} finally {
		await first.close();
	}

	const committedBeforeRestart =
		firstAnswer?.text === "before-restart" &&
		inFlightStarted &&
		firstRequestId !== undefined &&
		secondRequestId !== undefined;

	const resumedAnswers: ConversationAnswer[] = [];
	const second = await openChaoticPersistence(path, options);
	const secondHost = new TanStackConversationHost({
		model: createSlowStreamingModel(["resumed-after-restart"], { delayMs: 5 }),
		onAnswer: (answer) => {
			resumedAnswers.push(answer);
		},
		persistence: second.persistence,
	});
	try {
		await secondHost.resumePending();
		await waitFor(() => resumedAnswers[0]);
		const entries = await secondHost.listEntries(conversationId);
		const logEntries = await second.chaotic.log.read({ logId: logIdOf({ logId: conversationId }) });
		const resolvedFirst =
			firstRequestId === undefined
				? { status: "missing" as const }
				: await secondHost.resolveSubmissionAnswer(conversationId, firstRequestId);
		const resumedAnswerText = resumedAnswers[0]?.text;
		const observedAfterRestart =
			entries.length >= 2 &&
			logEntries.length > 0 &&
			resolvedFirst.status === "answered" &&
			resolvedFirst.text === "before-restart" &&
			resumedAnswerText === "resumed-after-restart";
		return {
			committedBeforeRestart,
			conversationId,
			entryCountAfterRestart: entries.length,
			injectedFailures,
			logEntriesAfterRestart: logEntries.length,
			observedAfterRestart,
			resumedAnswerText,
		};
	} finally {
		await secondHost.close();
		await second.close();
	}
}
