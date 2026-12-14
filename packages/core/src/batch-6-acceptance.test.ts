import { describe, expect, test } from "bun:test";
import { memoryPersistence } from "@tanstack/ai-persistence";
import {
	conversationPolicySchema,
	defaultConversationPolicy,
	type ConversationPolicy,
	type MessageEnvelope,
} from "@tsukaima/contracts";
import {
	type ConversationGatePort,
	FailOpenConversationGate,
	createFakeModel,
	TanStackConversationHost,
	type TanStackConversationHostOptions,
} from "./index.ts";

const envelope = (id: string, text: string): MessageEnvelope => ({
	channelId: "test",
	channelKind: "webui",
	conversationKey: { kind: "webui" },
	id,
	mentions: [],
	parts: [{ text, type: "text" }],
	sender: { displayName: "Tester", id: "user-1", platformId: "user-1" },
	source: { messageId: id, receivedAtMs: Date.now(), timestampMs: Date.now() },
});

async function waitFor<T>(read: () => T | undefined, timeoutMs = 8_000): Promise<T> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		const value = read();
		if (value !== undefined) return value;
		await Bun.sleep(20);
	}
	throw new Error("Timed out waiting for condition");
}

async function withHost(
	run: (host: TanStackConversationHost) => Promise<void>,
	options: Omit<TanStackConversationHostOptions, "persistence"> = {},
): Promise<void> {
	const host = new TanStackConversationHost({
		persistence: memoryPersistence(),
		policy: { maxMessages: 20, windowMs: 20 },
		timeZone: "UTC",
		...options,
	});
	try {
		await run(host);
	} finally {
		await host.close();
	}
}

const policyWith = (
	overrides: {
		readonly gate?: Partial<ConversationPolicy["gate"]>;
		readonly humanization?: Partial<ConversationPolicy["humanization"]>;
		readonly pacing?: Partial<ConversationPolicy["pacing"]>;
		readonly sidechat?: Partial<ConversationPolicy["sidechat"]>;
	} = {},
): ConversationPolicy =>
	conversationPolicySchema.parse({
		...defaultConversationPolicy,
		...(overrides.gate === undefined
			? {}
			: { gate: { ...defaultConversationPolicy.gate, ...overrides.gate } }),
		...(overrides.humanization === undefined
			? {}
			: { humanization: { ...defaultConversationPolicy.humanization, ...overrides.humanization } }),
		...(overrides.pacing === undefined
			? {}
			: { pacing: { ...defaultConversationPolicy.pacing, ...overrides.pacing } }),
		...(overrides.sidechat === undefined
			? {}
			: { sidechat: { ...defaultConversationPolicy.sidechat, ...overrides.sidechat } }),
	});

function stubGate(
	decisions: {
		readonly burst?: (
			input: Parameters<ConversationGatePort["decideBurstCompletion"]>[0],
		) => "SEND" | "WAIT";
		readonly proactive?: "SHOULD" | "SKIP";
	},
	events: string[] = [],
): ConversationGatePort {
	return {
		decideBurstCompletion: async (input) => {
			events.push("burst");
			return { decision: decisions.burst?.(input) ?? "SEND", source: "gate" };
		},
		decideProactiveBubble: async () => ({
			decision: decisions.proactive ?? "SHOULD",
			source: "gate",
		}),
		decideUndirectedGroupReply: async () => ({ decision: "REPLY", source: "gate" }),
	};
}

describe("Batch 6 acceptance: burst-completion gate", () => {
	test("WAIT holds a soft burst until the burstMaxWaitMs ceiling, then submits", async () => {
		const events: string[] = [];
		const answers: string[] = [];
		const gate = stubGate(
			{
				burst: (input) => (input.elapsedMs < 180 ? "WAIT" : "SEND"),
			},
			events,
		);
		await withHost(
			async (host) => {
				const conversationId = await host.createConversation();
				await host.updatePolicy(
					conversationId,
					policyWith({
						gate: { enabled: true },
						pacing: { burstMaxWaitMs: 200, burstSettleMs: 40 },
					}),
				);
				const startedAt = Date.now();
				await host.append({
					classification: "soft",
					conversationId,
					envelope: envelope("soft-burst", "still thinking out loud"),
					submittedAtMs: startedAt,
				});
				await waitFor(() => (answers.length > 0 ? answers[0] : undefined));
				const elapsed = Date.now() - startedAt;
				expect(gate).toBeDefined();
				expect(events.length).toBeGreaterThanOrEqual(2);
				expect(elapsed).toBeGreaterThanOrEqual(150);
				expect(elapsed).toBeLessThan(800);
			},
			{
				conversationGate: gate,
				model: createFakeModel({ responses: ["gated answer"] }),
				onAnswer: (answer) => {
					answers.push(answer.text);
				},
			},
		);
	});

	test("SEND submits after the normal settle window without waiting for burstMaxWaitMs", async () => {
		const events: string[] = [];
		const answers: string[] = [];
		await withHost(
			async (host) => {
				const conversationId = await host.createConversation();
				await host.updatePolicy(
					conversationId,
					policyWith({
						gate: { enabled: true },
						pacing: { burstMaxWaitMs: 2_000, burstSettleMs: 60 },
					}),
				);
				const startedAt = Date.now();
				await host.append({
					classification: "soft",
					conversationId,
					envelope: envelope("soft-send", "finished thought"),
					submittedAtMs: startedAt,
				});
				await waitFor(() => (answers.length > 0 ? answers[0] : undefined));
				expect(Date.now() - startedAt).toBeLessThan(800);
			},
			{
				conversationGate: stubGate({ burst: () => "SEND" }, events),
				model: createFakeModel({ responses: ["send answer"] }),
				onAnswer: (answer) => {
					answers.push(answer.text);
				},
			},
		);
		expect(events).toHaveLength(1);
	});
});

describe("Batch 6 acceptance: fail-open gate", () => {
	test("a timed-out driver fails open and trips the breaker after three failures", async () => {
		let nowMs = 1_000;
		let calls = 0;
		let healthy = false;
		const breakerCalls: string[] = [];
		const gate = new FailOpenConversationGate({
			defaultTimeoutMs: 100,
			now: () => nowMs,
			onFallback: (event) => breakerCalls.push(`${event.kind}:${event.reason}`),
			driver: {
				decideBurstCompletion: async () => ({ decision: "SEND" }),
				decideProactiveBubble: async () => ({ decision: "SHOULD" }),
				decideUndirectedGroupReply: async (_input, signal) => {
					calls += 1;
					if (healthy) return { decision: "SKIP", reason: "chatter" };
					await new Promise<void>((_resolve, reject) => {
						signal.addEventListener("abort", () => reject(new Error("timeout")));
					});
					return undefined;
				},
			},
		});
		const policy = conversationPolicySchema.parse({
			...defaultConversationPolicy,
			gate: { ...defaultConversationPolicy.gate, enabled: true, timeoutMs: 100 },
		}).gate;
		for (let index = 0; index < 3; index += 1) {
			const decision = await gate.decideUndirectedGroupReply({
				conversationId: "conv-1",
				messageText: "synthetic chatter",
				policy,
				senderName: "Synthetic",
			});
			expect(decision).toMatchObject({ decision: "REPLY", reason: "timeout", source: "fallback" });
		}
		expect(calls).toBe(3);
		expect(gate.health().state).toBe("open");
		expect(breakerCalls.at(-1)).toBe("group:timeout");

		nowMs += 60_000;
		healthy = true;
		const recovered = await gate.decideUndirectedGroupReply({
			conversationId: "conv-1",
			messageText: "synthetic chatter",
			policy,
			senderName: "Synthetic",
		});
		expect(recovered).toMatchObject({ decision: "SKIP", source: "gate" });
		expect(gate.health().state).toBe("closed");
	});
});

describe("Batch 6 acceptance: bounded repetition rewrite", () => {
	test("rewrites exactly once when severe repetition is detected and the guard is enabled", async () => {
		const answers: string[] = [];
		let calls = 0;
		const model = createFakeModel({
			onMessage: () => {
				calls += 1;
			},
			responses: ["废话废话废话 repeated answer", "clean answer"],
		});
		await withHost(
			async (host) => {
				const conversationId = await host.createConversation();
				await host.updatePolicy(
					conversationId,
					policyWith({ humanization: { repetitionRewriteEnabled: true } }),
				);
				await host.append({
					classification: "direct",
					conversationId,
					envelope: envelope("rewrite", "please answer"),
					forceSubmit: true,
					submittedAtMs: Date.now(),
				});
				await waitFor(() => (answers.length > 0 ? answers[0] : undefined));
				expect(calls).toBe(2);
				expect(answers[0]).toBe("clean answer");
			},
			{
				// Even a check that keeps saying "rewrite" must stay bounded to a single retry.
				checkRepetitionRewrite: async () => ({ matched: ["废话"], rewrite: true }),
				model,
				onAnswer: (answer) => {
					answers.push(answer.text);
				},
			},
		);
	});

	test("does not rewrite when the guard is disabled even with repeated text", async () => {
		const answers: string[] = [];
		let calls = 0;
		await withHost(
			async (host) => {
				const conversationId = await host.createConversation();
				await host.updatePolicy(
					conversationId,
					policyWith({ humanization: { repetitionRewriteEnabled: false } }),
				);
				await host.append({
					classification: "direct",
					conversationId,
					envelope: envelope("no-rewrite", "please answer"),
					forceSubmit: true,
					submittedAtMs: Date.now(),
				});
				await waitFor(() => (answers.length > 0 ? answers[0] : undefined));
				expect(calls).toBe(1);
				expect(answers[0]).toBe("废话废话废话 repeated answer");
			},
			{
				checkRepetitionRewrite: async () => ({ matched: ["废话"], rewrite: true }),
				model: createFakeModel({
					onMessage: () => {
						calls += 1;
					},
					responses: ["废话废话废话 repeated answer"],
				}),
				onAnswer: (answer) => {
					answers.push(answer.text);
				},
			},
		);
	});

	test("rewrites exactly once for rigid template lock-in when rhythm variety is enabled", async () => {
		const answers: string[] = [];
		let calls = 0;
		await withHost(
			async (host) => {
				const conversationId = await host.createConversation();
				await host.updatePolicy(
					conversationId,
					policyWith({ humanization: { rhythmVarietyEnabled: true } }),
				);
				await host.append({
					classification: "direct",
					conversationId,
					envelope: envelope("rhythm-rewrite", "please answer"),
					forceSubmit: true,
					submittedAtMs: Date.now(),
				});
				await waitFor(() => (answers.length > 0 ? answers[0] : undefined));
				expect(calls).toBe(2);
				expect(answers[0]).toBe("clean answer");
			},
			{
				checkRepetitionRewrite: async () => ({
					matched: [],
					reason: "rhythm",
					rewrite: true,
				}),
				model: createFakeModel({
					onMessage: () => {
						calls += 1;
					},
					responses: ["first line\nsecond line", "clean answer"],
				}),
				onAnswer: (answer) => {
					answers.push(answer.text);
				},
			},
		);
	});
});
