import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "@tanstack/ai";
import type { MetadataStore } from "@tanstack/ai-persistence";
import { conversationPolicySchema } from "@tsukaima/contracts";
import { extractCompactionSummaryFromMessage } from "./chat-host-helpers.ts";
import { executeThreeTierCompaction } from "./chat-host-compaction.ts";
import { CompactionCircuitBreaker, microcompactToolPayloads } from "./microcompact.ts";
import {
	buildPersonaContractAnchor,
	shouldInjectPersonaAnchor,
	stripPersonaContractAnchor,
} from "./persona-anchor.ts";
import {
	analyzeToolSupersession,
	canonicalizeToolArgsJson,
	isArchivedToolOutputStub,
	isFailedToolPayload,
	shouldCommitSupersessionBatch,
} from "./tool-supersession.ts";

function makeMemoryMetadata(): MetadataStore {
	const map = new Map<string, unknown>();
	return {
		async delete(ns, key) {
			map.delete(`${ns}:${key}`);
		},
		async get(ns, key) {
			return (map.get(`${ns}:${key}`) ?? null) as never;
		},
		async set(ns, key, val) {
			map.set(`${ns}:${key}`, val);
		},
	};
}

const silentLogger = {
	debug() {},
	error() {},
	info() {},
	trace() {},
	warn() {},
};

function toolTurn(
	id: string,
	name: string,
	args: Record<string, unknown>,
	result: string,
): ModelMessage[] {
	return [
		{
			content: "",
			role: "assistant",
			toolCalls: [
				{
					function: { arguments: JSON.stringify(args), name },
					id,
					type: "function",
				},
			],
		},
		{ content: result, role: "tool", toolCallId: id },
	];
}

describe("tool supersession & KV-cache gating", () => {
	test("canonicalizeToolArgsJson sorts nested keys, blocks __proto__ mutation, and caps deep recursion", () => {
		const a = canonicalizeToolArgsJson({ z: 1, nested: { b: 2, a: 3 }, a: [1, { y: 2, x: 1 }] });
		const b = canonicalizeToolArgsJson('{"a":[1,{"x":1,"y":2}],"nested":{"a":3,"b":2},"z":1}');
		expect(a).toBe(b);
		expect(a).toBe('{"a":[1,{"x":1,"y":2}],"nested":{"a":3,"b":2},"z":1}');

		const circular: Record<string, unknown> = { ok: true };
		circular.self = circular;
		expect(canonicalizeToolArgsJson(circular)).toBe('{"ok":true,"self":"[Circular]"}');

		// Null-prototype map ensures `"__proto__"` is serialized safely without mutating Object.prototype
		const protoPayload = '{"__proto__":{"polluted":true},"b":1,"a":2}';
		expect(canonicalizeToolArgsJson(protoPayload)).toBe(
			'{"__proto__":{"polluted":true},"a":2,"b":1}',
		);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();

		// Deeply nested object hits MAX_CANONICAL_JSON_DEPTH without stack overflow
		let deep: Record<string, unknown> = { leaf: 1 };
		for (let i = 0; i < 40; i += 1) {
			deep = { child: deep };
		}
		expect(canonicalizeToolArgsJson(deep)).toContain('"[MaxDepth]"');
	});

	test("isFailedToolPayload catches structured errors and rejects spoofed archived-stub prefixes", () => {
		expect(isFailedToolPayload('{"error":"not found"}')).toBe(true);
		expect(isFailedToolPayload('{"ok":false,"reason":"denied"}')).toBe(true);
		expect(isFailedToolPayload('{"is_error":true}')).toBe(true);
		expect(isFailedToolPayload('{"exitCode":1,"stdout":""}')).toBe(true);
		expect(isFailedToolPayload('{"status":"failed"}')).toBe(true);
		expect(isFailedToolPayload("[ERROR] failed to connect")).toBe(true);
		expect(
			isFailedToolPayload('Traceback (most recent call last):\n  File "a.py", line 1, in <module>'),
		).toBe(true);
		expect(isFailedToolPayload("TypeError: Cannot read properties of undefined")).toBe(true);

		expect(isFailedToolPayload("We fixed the error handling prose in the documentation.")).toBe(
			false,
		);
		expect(isFailedToolPayload('{"ok":true,"error":null}')).toBe(false);
		expect(isFailedToolPayload('{"exitCode":0,"stdout":"zero error count"}')).toBe(false);

		const genuineStub =
			"[Archived tool output (mem_read, 500 chars, sha256:0123456789ab) -> episode:ep_1. Call episode_read or episode_search if exact raw lines are needed.]";
		expect(isArchivedToolOutputStub(genuineStub)).toBe(true);
		expect(isFailedToolPayload(genuineStub)).toBe(false);

		// Spoofed prefix followed by an error must NOT suppress Active-Error Protection!
		const spoofedStubWithError =
			"[Archived tool output (spoofed)\n[ERROR] permission denied while reading secret config";
		expect(isArchivedToolOutputStub(spoofedStubWithError)).toBe(false);
		expect(isFailedToolPayload(spoofedStubWithError)).toBe(true);
	});

	test("read/write supersession respects graceToolRounds and marks matured entries eligible", () => {
		const messages: ModelMessage[] = [
			{ content: "Start", role: "user" },
			...toolTurn("tc-1", "mem_read", { path: "/notes/a.md" }, "v1 ".repeat(150)),
			...toolTurn("tc-2", "mem_write", { path: "/notes/a.md", text: "v2" }, '{"ok":true}'),
			...toolTurn("tc-3", "mem_read", { path: "/notes/b.md" }, "other ".repeat(10)),
		];

		const withGrace2 = analyzeToolSupersession(messages, { graceToolRounds: 2 });
		expect(withGrace2.totalToolRounds).toBe(3);
		const firstEntry = withGrace2.byMessageIndex.get(2);
		expect(firstEntry?.supersededByIndex).toBe(4);
		expect(firstEntry?.toolRoundsAfter).toBe(2);
		expect(firstEntry?.withinGraceWindow).toBe(false);
		expect(withGrace2.eligibleSupersededIndices.has(2)).toBe(true);

		const withGrace3 = analyzeToolSupersession(messages, { graceToolRounds: 3 });
		expect(withGrace3.byMessageIndex.get(2)?.withinGraceWindow).toBe(true);
		expect(withGrace3.graceSupersededIndices.has(2)).toBe(true);
		expect(withGrace3.eligibleSupersededIndices.has(2)).toBe(false);
	});

	test("active-error protection prevents supersession until same tool/target passes", () => {
		const errorPayload = JSON.stringify({ error: "permission denied", path: "/cfg/app.json" });
		const unresolvedMessages: ModelMessage[] = [
			...toolTurn("tc-err", "mem_read", { path: "/cfg/app.json" }, errorPayload),
			...toolTurn("tc-other", "mem_read", { path: "/cfg/other.json" }, "ok"),
			...toolTurn("tc-unrelated-exec", "shell_exec", { cmd: "ls" }, "ok"),
		];
		const unresolved = analyzeToolSupersession(unresolvedMessages, { graceToolRounds: 0 });
		expect(unresolved.activeErrorIndices.has(1)).toBe(true);
		expect(unresolved.byMessageIndex.get(1)?.supersededByIndex).toBeNull();

		const resolvedMessages: ModelMessage[] = [
			...unresolvedMessages,
			...toolTurn("tc-pass", "mem_read", { path: "/cfg/app.json" }, "config content ok"),
		];
		const resolved = analyzeToolSupersession(resolvedMessages, { graceToolRounds: 0 });
		expect(resolved.activeErrorIndices.size).toBe(0);
		expect(resolved.byMessageIndex.get(1)?.supersededByIndex).toBe(7);
	});

	test("exec/query calls only supersede on identical canonicalArgs", () => {
		const messages: ModelMessage[] = [
			...toolTurn("e1", "shell_exec", { command: "git status", cwd: "/repo" }, "clean 1"),
			...toolTurn("e2", "shell_exec", { command: "git diff", cwd: "/repo" }, "diff"),
			...toolTurn("e3", "shell_exec", { cwd: "/repo", command: "git status" }, "clean 2"),
		];
		const analysis = analyzeToolSupersession(messages, { graceToolRounds: 0 });
		expect(analysis.byMessageIndex.get(1)?.supersededByIndex).toBe(5);
		expect(analysis.byMessageIndex.get(3)?.supersededByIndex).toBeNull();
	});

	test("shouldCommitSupersessionBatch gates mid-prefix edits for KV-cache preservation", () => {
		expect(
			shouldCommitSupersessionBatch({
				maturedSupersededChars: 0,
				idleElapsedMs: 600_000,
			}),
		).toEqual({ commit: false, reason: "defer_keep_prefix_cache" });

		expect(
			shouldCommitSupersessionBatch({
				currentEstimatedTokens: 9_000,
				maturedSupersededChars: 400,
				triggerTokens: 8_000,
			}),
		).toEqual({ commit: true, reason: "token_pressure" });

		expect(
			shouldCommitSupersessionBatch({
				cacheTtlMs: 300_000,
				idleElapsedMs: 300_000,
				maturedSupersededChars: 400,
			}),
		).toEqual({ commit: true, reason: "cold_cache_ttl" });

		expect(
			shouldCommitSupersessionBatch({
				maturedSupersededChars: 2_000,
				minBatchChars: 1_600,
			}),
		).toEqual({ commit: true, reason: "high_water_chars" });

		expect(
			shouldCommitSupersessionBatch({
				cacheTtlMs: 300_000,
				idleElapsedMs: 60_000,
				maturedSupersededChars: 500,
				minBatchChars: 1_600,
			}),
		).toEqual({ commit: false, reason: "defer_keep_prefix_cache" });
	});
});

describe("microcompactToolPayloads supersession & active-error protection", () => {
	test("protects bulky active error outputs (including spoofed stub prefixes) and collapses matured superseded outputs", () => {
		const bulkySpoofedError = `[Archived tool output (spoof)\n[ERROR] ENOENT ${"missing file ".repeat(120)}`;
		const mediumSuperseded = "OLD_READ_".repeat(60); // 540 chars (> 320, < 1200)
		const messages: ModelMessage[] = [
			{ content: "Begin", role: "user" },
			...toolTurn("tc-err", "mem_read", { path: "/missing.md" }, bulkySpoofedError),
			...toolTurn("tc-old-read", "mem_read", { path: "/draft.md" }, mediumSuperseded),
			...toolTurn("tc-new-read", "mem_read", { path: "/draft.md" }, "NEW_READ_OK"),
			...toolTurn("tc-pad-1", "mem_read", { path: "/p1.md" }, "ok1"),
			...toolTurn("tc-pad-2", "mem_read", { path: "/p2.md" }, "ok2"),
			{ content: "Tail", role: "assistant" },
		];

		const res = microcompactToolPayloads(messages, {
			graceToolRounds: 2,
			keepRecentMessages: 3,
			keepRecentToolTurns: 1,
			thresholdChars: 1_200,
		});

		expect(res.protectedErrorCount).toBe(1);
		expect(res.supersededCount).toBe(1);
		expect(res.compactedCount).toBe(1);
		expect(res.messages[2]?.content).toBe(bulkySpoofedError);
		expect(String(res.messages[4]?.content)).toContain("superseded by seq:7");
	});
});

describe("persona contract anchor & Stage B/C injection", () => {
	test("buildPersonaContractAnchor is deterministic, XML-escaped, and reversible via stripPersonaContractAnchor", () => {
		const first = buildPersonaContractAnchor({
			actionFirstToolsEnabled: true,
			personaName: 'Ada "Dev" <v1>',
			personaSummary: "Warm, concise, grounded.\nNever fabricate & always cite.",
		});
		const second = buildPersonaContractAnchor({
			actionFirstToolsEnabled: true,
			personaName: 'Ada "Dev" <v1>',
			personaSummary: "Warm, concise, grounded.\nNever fabricate & always cite.",
		});
		expect(first).toBe(second);
		expect(first).toContain('persona="Ada &quot;Dev&quot; &lt;v1&gt;"');
		expect(first).toContain("Never fabricate &amp; always cite.");
		expect(first).toContain("Action-First");
		expect(stripPersonaContractAnchor(`${first}\n\nHello`)).toBe("Hello");

		expect(
			buildPersonaContractAnchor({
				actionFirstToolsEnabled: false,
				personaName: "",
				personaSummary: "",
			}),
		).toBeUndefined();
	});

	test("shouldInjectPersonaAnchor triggers on compaction or interval", () => {
		expect(shouldInjectPersonaAnchor({ compactedThisTurn: true, turnsSinceLastAnchor: 0 })).toBe(
			true,
		);
		expect(shouldInjectPersonaAnchor({ compactedThisTurn: false, turnsSinceLastAnchor: 11 })).toBe(
			false,
		);
		expect(shouldInjectPersonaAnchor({ compactedThisTurn: false, turnsSinceLastAnchor: 12 })).toBe(
			true,
		);
	});

	test("executeThreeTierCompaction embeds persona anchor without consecutive user turns or Stage C re-summarization leakage", async () => {
		let storedTranscript: ModelMessage[] = [
			{ content: "Hello", role: "user" },
			...toolTurn("tc-1", "episode_read", { episodeId: "ep_1" }, "X".repeat(4_000)),
			{ content: "Turn 2", role: "user" },
			...toolTurn("tc-2", "mem_tree", { path: "/" }, "ok"),
			{ content: "Turn 3", role: "user" },
			...toolTurn("tc-3", "mem_tree", { path: "/projects" }, "ok"),
			{ content: "Done", role: "assistant" },
		];
		const anchor = buildPersonaContractAnchor({
			actionFirstToolsEnabled: true,
			personaName: "UnitBot",
			personaSummary: "Crisp and accurate.",
		})!;
		let capturedSummarizeInput: { previousSummary?: string; transcript: string } | undefined;
		const policy = conversationPolicySchema.parse({});
		const deps = {
			breaker: new CompactionCircuitBreaker(),
			contextProvider: {
				isChatConversation: async () => true,
				renderPersona: async () => "UnitBot",
				summarizeCompaction: async (input: { previousSummary?: string; transcript: string }) => {
					capturedSummarizeInput = input;
					return "Clean summary of user requests.";
				},
			},
			effectiveModelRefForThread: async () => ({ modelId: "m1", providerId: "p1" }),
			episodeStore: {
				archiveEntries: async ({ entries }: { entries: readonly { seq: number }[] }) =>
					entries.map((e) => ({ episodeId: `ep_${e.seq}`, seq: e.seq })),
			},
			logger: silentLogger,
			metadata: makeMemoryMetadata(),
			readPolicyState: async () => ({
				policy: {
					...policy,
					compaction: { ...policy.compaction, keepRecentTokens: 120, triggerTokens: 900 },
				},
				version: 1,
			}),
			resolveAdapterForThread: async () => {
				throw new Error("unused");
			},
			resolvePersonaAnchor: () => anchor,
			safeReadConversationKind: async () => "private",
		};
		const sessionApi = {
			replaceTranscript: async (next: ModelMessage[]) => {
				storedTranscript = next;
			},
			transcript: async () => storedTranscript,
		};

		// First pass: Stage B merges anchor into the leading user message (no consecutive user messages).
		const resB = await executeThreeTierCompaction(deps, "conv-anchor-b", sessionApi);
		expect(resB.compacted).toBe(true);
		expect(String(storedTranscript[0]?.content)).toContain("<persona-contract-anchor");
		expect(String(storedTranscript[0]?.content)).toContain("Hello");
		expect(storedTranscript[1]?.role).toBe("assistant");

		// Second pass: manual Stage C summarization must strip prior anchor from transcript and keep summary clean.
		const resC = await executeThreeTierCompaction(
			deps,
			"conv-anchor-b",
			sessionApi,
			"Summarize cleanly",
		);
		expect(resC.compacted).toBe(true);
		expect(capturedSummarizeInput?.transcript).not.toContain("<persona-contract-anchor");
		expect(String(storedTranscript[0]?.content)).toContain("<summary>");
		expect(String(storedTranscript[0]?.content)).toContain("<persona-contract-anchor");
		// extractCompactionSummaryFromMessage must return ONLY the clean summary without the trailing anchor!
		expect(extractCompactionSummaryFromMessage(storedTranscript[0]!)).toBe(
			"Clean summary of user requests.",
		);
	});
});
