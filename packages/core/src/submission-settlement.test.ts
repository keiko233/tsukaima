import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeText } from "@tanstack/ai/testing";
import type { ModelMessage } from "@tanstack/ai";
import { memoryPersistence } from "@tanstack/ai-persistence";
import type { MessageEnvelope } from "@tsukaima/contracts";
import { migrateDomainDatabase, openDomainDatabase } from "@tsukaima/db";
import { TanStackConversationHost, type AdmittedTurn } from "./harness/index.ts";
import { createFakeModel, createSlowStreamingModel } from "./model.ts";
import { createDrizzleHarnessPersistence } from "./persistence/index.ts";

const envelope = (id: string, text: string, senderId = "10001"): MessageEnvelope => ({
	channelId: "test",
	channelKind: "webui",
	conversationKey: { kind: "webui" },
	id,
	mentions: [],
	parts: [{ text, type: "text" }],
	sender: { displayName: "Synthetic speaker", id: senderId, platformId: senderId },
	source: { messageId: id, receivedAtMs: Date.now(), timestampMs: Date.now() },
});

async function waitFor(read: () => boolean, timeoutMs = 6_000): Promise<void> {
	const startedAt = Date.now();
	while (!read()) {
		if (Date.now() - startedAt > timeoutMs) throw new Error("condition timed out");
		await Bun.sleep(20);
	}
}

describe("admitted submission settlement", () => {
	test("keeps ambient IM messages in the native history of the next turn", async () => {
		const adapter = fakeText({ model: "fake-im-history" });
		let modelMessages: readonly ModelMessage[] = [];
		adapter.setResponses([
			({ request }) => {
				modelMessages = request.messages;
				return { text: "I have the context" };
			},
		]);
		const answers: string[] = [];
		const host = new TanStackConversationHost({
			adapter,
			onAnswer: (answer) => {
				answers.push(answer.text);
			},
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await host.createConversation();
			const first = await host.append({
				classification: "ambient",
				conversationId,
				envelope: envelope("ambient-1", "synthetic unavailable game"),
				submittedAtMs: Date.now(),
			});
			await host.append({
				classification: "ambient",
				conversationId,
				envelope: envelope("ambient-2", "synthetic mention of another participant"),
				submittedAtMs: Date.now(),
			});
			expect(first.status).toBe("observed");
			await host.append({
				conversationId,
				envelope: envelope("direct-1", "synthetic follow-up question"),
				forceSubmit: true,
				submittedAtMs: Date.now(),
			});
			await waitFor(() => answers.length === 1);
			const requestText = JSON.stringify(modelMessages);
			expect(requestText.match(/synthetic unavailable game/gu)).toHaveLength(1);
			expect(requestText.match(/synthetic mention of another participant/gu)).toHaveLength(1);
			expect(requestText.match(/synthetic follow-up question/gu)).toHaveLength(1);
		} finally {
			await host.close();
		}
	});

	test("a mixed-sender batch is admitted without a triggering sender", async () => {
		const admitted: AdmittedTurn[] = [];
		const host = new TanStackConversationHost({
			model: createFakeModel({ responses: ["ok"] }),
			onTurnAdmitted: (turn) => {
				admitted.push(turn);
			},
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await host.createConversation();
			const now = Date.now();
			await host.append({
				conversationId,
				envelope: envelope("batch-1", "synthetic first part", "10001"),
				submittedAtMs: now,
			});
			await host.append({
				conversationId,
				envelope: envelope("batch-2", "synthetic second part", "10002"),
				forceSubmit: true,
				submittedAtMs: now + 1,
			});
			expect(admitted).toHaveLength(1);
			expect(admitted[0]?.senderExternalId).toBeUndefined();
		} finally {
			await host.close();
		}
	});

	test("a same-sender batch keeps its triggering sender", async () => {
		const admitted: AdmittedTurn[] = [];
		const host = new TanStackConversationHost({
			model: createFakeModel({ responses: ["ok"] }),
			onTurnAdmitted: (turn) => {
				admitted.push(turn);
			},
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await host.createConversation();
			const now = Date.now();
			await host.append({
				conversationId,
				envelope: envelope("batch-1", "synthetic first part", "10001"),
				submittedAtMs: now,
			});
			await host.append({
				conversationId,
				envelope: envelope("batch-2", "synthetic second part", "10001"),
				forceSubmit: true,
				submittedAtMs: now + 1,
			});
			expect(admitted).toHaveLength(1);
			expect(admitted[0]?.senderExternalId).toBe("10001");
		} finally {
			await host.close();
		}
	});

	test("an empty final answer still settles the admitted submission", async () => {
		const admitted: AdmittedTurn[] = [];
		const answers: string[] = [];
		const settled: Array<{ conversationId: string; submissionRequestId: string }> = [];
		const host = new TanStackConversationHost({
			model: createFakeModel({ responses: [""] }),
			onAnswer: (answer) => {
				answers.push(answer.text);
			},
			onSubmissionSettled: (event) => {
				settled.push(event);
			},
			onTurnAdmitted: (turn) => {
				admitted.push(turn);
			},
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await host.createConversation();
			await host.append({
				conversationId,
				envelope: envelope("empty-answer", "synthetic empty final"),
				forceSubmit: true,
				submittedAtMs: Date.now(),
			});
			await waitFor(() => settled.length === 1);
			expect(answers).toHaveLength(0);
			expect(settled[0]).toEqual({
				conversationId,
				submissionRequestId: admitted[0]!.submissionRequestId,
			});
		} finally {
			await host.close();
		}
	});

	test("an interrupted run still settles the admitted submission", async () => {
		const admitted: AdmittedTurn[] = [];
		const settled: Array<{ conversationId: string; submissionRequestId: string }> = [];
		const host = new TanStackConversationHost({
			model: createSlowStreamingModel(["slow ", "synthetic ", "answer ", "chunks"], {
				delayMs: 40,
			}),
			onSubmissionSettled: (event) => {
				settled.push(event);
			},
			onTurnAdmitted: (turn) => {
				admitted.push(turn);
			},
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await host.createConversation();
			await host.append({
				conversationId,
				envelope: envelope("interrupted", "synthetic interrupted turn"),
				forceSubmit: true,
				submittedAtMs: Date.now(),
			});
			await waitFor(() => admitted.length === 1);
			await host.abortConversation(conversationId);
			await waitFor(() => settled.length === 1);
			expect(settled[0]).toEqual({
				conversationId,
				submissionRequestId: admitted[0]!.submissionRequestId,
			});
		} finally {
			await host.close();
		}
	});

	test("a refused admission rolls its submission back", async () => {
		const admitted: AdmittedTurn[] = [];
		const settled: Array<{ conversationId: string; submissionRequestId: string }> = [];
		const host = new TanStackConversationHost({
			model: createFakeModel({ responses: ["never delivered"] }),
			onSubmissionSettled: (event) => {
				settled.push(event);
			},
			onTurnAdmitted: (turn) => {
				admitted.push(turn);
				throw new Error("synthetic refused submit");
			},
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await host.createConversation();
			await expect(
				host.append({
					conversationId,
					envelope: envelope("refused", "synthetic refused turn"),
					forceSubmit: true,
					submittedAtMs: Date.now(),
				}),
			).rejects.toThrow("synthetic refused submit");
			expect(admitted.length).toBeGreaterThan(0);
			const submissionRequestId = admitted.at(-1)!.submissionRequestId;
			expect(settled).toContainEqual({ conversationId, submissionRequestId });
			expect(await host.resolveSubmissionAnswer(conversationId, submissionRequestId!)).toEqual({
				status: "missing",
			});
		} finally {
			await host.close();
		}
	});

	test("a steer admitted into a working run is marked mid-run", async () => {
		const admitted: AdmittedTurn[] = [];
		const answers: string[] = [];
		const settled: Array<{
			readonly conversationId: string;
			readonly joined?: boolean;
			readonly preserveReplyState?: boolean;
			readonly submissionRequestId: string;
		}> = [];
		const host = new TanStackConversationHost({
			model: createSlowStreamingModel(["slow ", "synthetic ", "answer ", "chunks"], {
				delayMs: 60,
			}),
			onAnswer: (answer) => {
				answers.push(answer.text);
			},
			onSubmissionSettled: (event) => {
				settled.push(event);
			},
			onTurnAdmitted: (turn) => {
				admitted.push(turn);
			},
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await host.createConversation();
			const now = Date.now();
			await host.append({
				conversationId,
				envelope: envelope("steer-owner", "synthetic running turn", "10001"),
				forceSubmit: true,
				submittedAtMs: now,
			});
			await waitFor(() => admitted.length === 1);
			await host.append({
				conversationId,
				envelope: envelope("steer-joiner", "synthetic steer", "10002"),
				forceSubmit: true,
				submittedAtMs: now + 1,
				whenBusy: "steer",
			});
			await waitFor(() => settled.length === 2 && answers.length === 1);
			expect(admitted).toHaveLength(2);
			expect(admitted[1]).toMatchObject({
				midRun: true,
				senderExternalId: "10002",
				whenBusy: "steer",
			});
			expect(answers).toHaveLength(1);
			expect(settled).toContainEqual({
				conversationId,
				joined: true,
				preserveReplyState: true,
				submissionRequestId: admitted[1]!.submissionRequestId,
			});
			expect(settled).toContainEqual({
				conversationId,
				preserveReplyState: true,
				submissionRequestId: admitted[0]!.submissionRequestId,
			});
		} finally {
			await host.close();
		}
	});

	test("a background turn settles its fail-closed binding", async () => {
		const admitted: AdmittedTurn[] = [];
		const settled: Array<{ conversationId: string; submissionRequestId: string }> = [];
		const host = new TanStackConversationHost({
			model: createFakeModel({ responses: ["background answer"] }),
			onBackgroundTurnAdmitted: (turn) => {
				admitted.push(turn);
			},
			onSubmissionSettled: (event) => {
				settled.push(event);
			},
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await host.createConversation();
			const result = await host.submitBackgroundTurn({
				conversationId,
				kind: "scheduled",
				prompt: "synthetic scheduled prompt",
			});
			expect(admitted).toHaveLength(1);
			expect(admitted[0]?.senderExternalId).toBeUndefined();
			expect(settled).toEqual([
				{ conversationId, submissionRequestId: result.submissionRequestId },
			]);
		} finally {
			await host.close();
		}
	});

	test("releases sender binding before a slow onAnswer finishes so a follow-up sees its own sender", async () => {
		const senders = new Map<string, string | null>();
		let releaseFirstAnswer!: () => void;
		const firstAnswerGate = new Promise<void>((resolve) => {
			releaseFirstAnswer = resolve;
		});
		let firstAnswerEntered = false;
		let headSenderWhileFirstAnswerHeld: string | null | undefined;
		const host = new TanStackConversationHost({
			model: createFakeModel({ responses: ["first answer", "second answer"] }),
			onTurnAdmitted: (turn) => {
				senders.set(turn.submissionRequestId, turn.senderExternalId ?? null);
			},
			onSubmissionSettled: (event) => {
				senders.delete(event.submissionRequestId);
			},
			onAnswer: async (answer) => {
				if (answer.text === "first answer") {
					firstAnswerEntered = true;
					await firstAnswerGate;
				}
			},
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await host.createConversation();
			const now = Date.now();
			await host.append({
				conversationId,
				envelope: envelope("admin-1", "synthetic admin turn", "10001"),
				forceSubmit: true,
				submittedAtMs: now,
			});
			await waitFor(() => firstAnswerEntered);
			await host.append({
				conversationId,
				envelope: envelope("user-2", "synthetic user follow-up", "20002"),
				forceSubmit: true,
				submittedAtMs: now + 1,
				whenBusy: "follow-up",
			});
			for (const sender of senders.values()) {
				headSenderWhileFirstAnswerHeld = sender;
				break;
			}
			expect(headSenderWhileFirstAnswerHeld).toBe("20002");
			releaseFirstAnswer();
			await waitFor(() => senders.size === 0);
		} finally {
			await host.close();
		}
	});

	test("append with resolveImage does not deadlock when session is cold across reopen", async () => {
		const directory = await mkdtemp(join(tmpdir(), "tsukaima-cold-session-"));
		const dbPath = join(directory, "domain.sqlite");
		let conversationId = "";
		try {
			const db1 = await openDomainDatabase(dbPath);
			try {
				migrateDomainDatabase(db1);
				const warmAnswers: string[] = [];
				const host1 = new TanStackConversationHost({
					model: createFakeModel({ responses: ["warm answer"] }),
					onAnswer: (answer) => {
						warmAnswers.push(answer.text);
					},
					persistence: createDrizzleHarnessPersistence(db1).persistence,
					resolveImage: async () => undefined,
				});
				try {
					conversationId = await host1.createConversation();
					await host1.append({
						conversationId,
						envelope: envelope("warm-1", "synthetic warm turn", "10001"),
						forceSubmit: true,
						submittedAtMs: Date.now(),
					});
					await waitFor(() => warmAnswers.length === 1);
				} finally {
					await host1.close();
				}
			} finally {
				db1.$client.close();
			}

			const db2 = await openDomainDatabase(dbPath);
			try {
				const answers: string[] = [];
				const host2 = new TanStackConversationHost({
					model: createFakeModel({ responses: ["cold answer"] }),
					onAnswer: (answer) => {
						answers.push(answer.text);
					},
					persistence: createDrizzleHarnessPersistence(db2).persistence,
					resolveImage: async () => undefined,
				});
				try {
					await host2.append({
						conversationId,
						envelope: envelope("cold-1", "synthetic cold turn", "10001"),
						forceSubmit: true,
						submittedAtMs: Date.now() + 1,
					});
					await waitFor(() => answers.length === 1);
					expect(answers).toEqual(["cold answer"]);
				} finally {
					await host2.close();
				}
			} finally {
				db2.$client.close();
			}
		} finally {
			await rm(directory, { force: true, recursive: true });
		}
	});
});
