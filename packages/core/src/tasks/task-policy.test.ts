import { describe, expect, test } from "bun:test";
import type { AnyTool } from "@tanstack/ai";
import {
	REALTIME_DENIED_CAPABILITIES,
	RESERVED_TASK_TOOL_NAMES,
	SurfaceIsolationError,
	ToolPolicyGate,
	assertSurfaceToolIsolation,
	createRootAuthChain,
	rehydrateAuthChain,
	serializeAuthChain,
	taintAuthChain,
	type TsukaimaToolRegistration,
} from "../index.ts";
import {
	ALLOWED_TASK_TRANSITIONS,
	SURFACE_INLINE_GRACE_BOUNDS,
	buildRedactedArgsSummary,
	canTransitionTaskStatus,
	clampInlineGraceMs,
	deriveTaskIdempotencyKey,
	formatSymbolicFutureHandle,
	isActiveTaskStatus,
	isTerminalTaskStatus,
	scrubSensitiveValue,
} from "./index.ts";

function fakeReg(
	name: string,
	surface: TsukaimaToolRegistration["surface"],
): TsukaimaToolRegistration {
	return {
		name,
		surface,
		tool: { description: name, name } as unknown as AnyTool,
	};
}

describe("agent task state machine and policy helpers", () => {
	test("enforces valid and invalid transitions and terminal immutability", () => {
		expect(canTransitionTaskStatus("queued", "running")).toBe(true);
		expect(canTransitionTaskStatus("queued", "completed")).toBe(false);
		expect(canTransitionTaskStatus("running", "waiting_input")).toBe(true);
		expect(canTransitionTaskStatus("running", "uncertain")).toBe(true);
		expect(canTransitionTaskStatus("waiting_input", "running")).toBe(true);
		expect(canTransitionTaskStatus("waiting_input", "uncertain")).toBe(true);
		expect(canTransitionTaskStatus("waiting_input", "completed")).toBe(false);
		expect(canTransitionTaskStatus("uncertain", "completed")).toBe(true);
		expect(canTransitionTaskStatus("uncertain", "failed")).toBe(true);
		expect(canTransitionTaskStatus("uncertain", "cancelled")).toBe(true);
		expect(canTransitionTaskStatus("uncertain", "running")).toBe(false);

		for (const terminal of ["completed", "failed", "cancelled", "timed_out"] as const) {
			expect(isTerminalTaskStatus(terminal)).toBe(true);
			expect(isActiveTaskStatus(terminal)).toBe(false);
			expect(ALLOWED_TASK_TRANSITIONS[terminal].size).toBe(0);
		}
		for (const active of ["queued", "running", "waiting_input"] as const) {
			expect(isActiveTaskStatus(active)).toBe(true);
			expect(isTerminalTaskStatus(active)).toBe(false);
		}
		expect(isActiveTaskStatus("uncertain")).toBe(false);
		expect(isTerminalTaskStatus("uncertain")).toBe(false);
	});

	test("clamps inlineGraceMs per surface and zeroes always_async", () => {
		expect(clampInlineGraceMs("chat", "auto_detach")).toBe(
			SURFACE_INLINE_GRACE_BOUNDS.chat.defaultMs,
		);
		expect(clampInlineGraceMs("chat", "auto_detach", 50_000)).toBe(15_000);
		expect(clampInlineGraceMs("chat", "auto_detach", 10)).toBe(200);
		expect(clampInlineGraceMs("workspace", "auto_detach")).toBe(15_000);
		expect(clampInlineGraceMs("workspace", "auto_detach", 90_000)).toBe(30_000);
		expect(clampInlineGraceMs("goal", "auto_detach")).toBe(10_000);
		expect(clampInlineGraceMs("goal", "auto_detach", 25_000)).toBe(20_000);
		expect(clampInlineGraceMs("maintenance", "auto_detach")).toBe(15_000);
		expect(clampInlineGraceMs("maintenance", "auto_detach", 60_000)).toBe(30_000);
		expect(clampInlineGraceMs("chat", "always_async", 10_000)).toBe(0);
		expect(clampInlineGraceMs("workspace", "always_async")).toBe(0);
	});

	test("derives deterministic keys only for explicitKey or non-empty originToolCallId", () => {
		const explicitA = deriveTaskIdempotencyKey({
			canonicalName: "mcp.tool",
			explicitKey: "order-42",
			ownerSessionId: "sess-1",
		});
		const explicitB = deriveTaskIdempotencyKey({
			canonicalName: "mcp.tool",
			explicitKey: "order-42",
			ownerSessionId: "sess-1",
		});
		expect(explicitA).toBe(explicitB);

		const callA = deriveTaskIdempotencyKey({
			canonicalName: "mcp.tool",
			originRunId: "run-1",
			originToolCallId: "tc_abc",
			ownerSessionId: "sess-1",
		});
		const callB = deriveTaskIdempotencyKey({
			canonicalName: "mcp.tool",
			originRunId: "run-1",
			originToolCallId: "tc_abc",
			ownerSessionId: "sess-1",
		});
		expect(callA).toBe(callB);

		// Empty / whitespace / omitted tool call IDs must never collide.
		const empty1 = deriveTaskIdempotencyKey({
			canonicalName: "mcp.tool",
			originRunId: "run-1",
			originToolCallId: "",
			ownerSessionId: "sess-1",
		});
		const empty2 = deriveTaskIdempotencyKey({
			canonicalName: "mcp.tool",
			originRunId: "run-1",
			originToolCallId: "   ",
			ownerSessionId: "sess-1",
		});
		const omitted = deriveTaskIdempotencyKey({
			canonicalName: "mcp.tool",
			originRunId: "run-1",
			ownerSessionId: "sess-1",
		});
		expect(new Set([empty1, empty2, omitted]).size).toBe(3);
	});

	test("redacts sensitive keys, tokens, circular values, and oversized args summaries", () => {
		const syntheticBearer = ["Bearer", "synthetic.token.value"].join(" ");
		const syntheticKey = ["sk", "1234567890abcdefghijklmnop"].join("-");
		const circular: Record<string, unknown> = { ok: true };
		circular.self = circular;
		const scrubbed = scrubSensitiveValue({
			apiKey: "super-secret",
			authorization: ["Bearer", "abcdefghijklmnop"].join(" "),
			circular,
			nested: {
				header: syntheticBearer,
				key: syntheticKey,
				password: "pw",
			},
			okField: "hello",
		}) as Record<string, unknown>;

		expect(scrubbed.apiKey).toBe("[REDACTED]");
		expect(scrubbed.authorization).toBe("[REDACTED]");
		expect(scrubbed.okField).toBe("hello");
		expect((scrubbed.circular as Record<string, unknown>).self).toBe("[Circular]");
		expect(scrubbed.nested).toEqual({
			header: "[REDACTED]",
			key: "[REDACTED]",
			password: "[REDACTED]",
		});

		const huge = buildRedactedArgsSummary({ payload: "a".repeat(5_000) }, 200);
		expect(huge.truncated).toBe(true);
		expect(huge.keys).toEqual(["payload"]);
	});

	test("formats symbolic future handles for running and waiting_input", () => {
		const running = formatSymbolicFutureHandle({
			blockingMode: "auto_detach",
			inlineGraceMs: 5_000,
			maxDurationMs: 60_000,
			sideEffect: "read_only",
			status: "running",
			taskId: "tsk_0123456789ab",
			toolName: "mcp_slow",
		});
		expect(running.async).toBe(true);
		expect(running.status).toBe("running");
		expect(running.taskId).toBe("tsk_0123456789ab");

		const syntheticSchemaKey = ["sk", "12345678901234567890"].join("-");
		const waiting = formatSymbolicFutureHandle({
			blockingMode: "always_async",
			inlineGraceMs: 0,
			inputRequest: {
				kind: "elicitation",
				prompt: "Enter token",
				schema: { token: syntheticSchemaKey },
			},
			maxDurationMs: 60_000,
			sideEffect: "mutating",
			status: "waiting_input",
			taskId: "tsk_abcdef012345",
			toolName: "mcp_deploy",
		});
		expect(waiting.status).toBe("waiting_input");
		expect((waiting.inputRequest as { schema: { token: string } }).schema.token).toBe("[REDACTED]");
	});
});

describe("ToolPolicyGate sidechat fail-closed, task.manage rehydration, and task tool isolation", () => {
	test("sidechat fails closed on all tools including task tools and benign lookups", async () => {
		const gate = new ToolPolicyGate();
		const sidechat = createRootAuthChain({
			principal: { chatKind: "webui", id: "u-1", isAdmin: true, kind: "web" },
			profileId: "sidechat",
			requestedCapabilities: ["chat.reply", "memory.read", "task.manage"],
			rootConversationId: "conv-side",
			surface: "sidechat",
		});
		for (const toolName of ["memory_read", "chat_reply", ...RESERVED_TASK_TOOL_NAMES]) {
			const decision = await gate.evaluate({
				args: {},
				chain: sidechat,
				requiredCapabilities: [],
				toolName,
			});
			expect(decision.allowed).toBe(false);
			expect(decision.code).toBe("surface_isolated");
			expect(decision.reason).toContain('"sidechat"');
		}
	});

	test("RESERVED_TASK_TOOL_NAMES are forbidden on realtime and sidechat and permitted on other surfaces", async () => {
		const gate = new ToolPolicyGate();
		const principal = {
			chatKind: "webui" as const,
			id: "u-1",
			isAdmin: true,
			kind: "web" as const,
		};
		for (const surface of ["chat", "workspace", "coding", "goal", "maintenance"] as const) {
			const chain = createRootAuthChain({
				principal,
				profileId: surface,
				requestedCapabilities: ["task.manage"],
				rootConversationId: `conv-${surface}`,
				surface,
			});
			for (const toolName of RESERVED_TASK_TOOL_NAMES) {
				const decision = await gate.evaluate({
					args: {},
					chain,
					requiredCapabilities: ["task.manage"],
					toolName,
				});
				expect(decision.allowed).toBe(true);
				expect(() =>
					assertSurfaceToolIsolation(surface, [fakeReg(toolName, "both")]),
				).not.toThrow();
			}
		}

		for (const blockedSurface of ["realtime", "sidechat"] as const) {
			for (const toolName of RESERVED_TASK_TOOL_NAMES) {
				expect(() =>
					assertSurfaceToolIsolation(blockedSurface, [fakeReg(toolName, "both")]),
				).toThrow(SurfaceIsolationError);
			}
		}
	});

	test("task.manage rehydrates on normal chains, is stripped when tainted, and is denied on realtime", () => {
		expect(REALTIME_DENIED_CAPABILITIES).toContain("task.manage");

		const chat = createRootAuthChain({
			principal: { chatKind: "webui", id: "u-1", isAdmin: false, kind: "web" },
			profileId: "chat",
			requestedCapabilities: ["chat.reply", "task.manage"],
			rootConversationId: "conv-chat",
			surface: "chat",
		});
		const rehydrated = rehydrateAuthChain(serializeAuthChain(chat));
		expect(rehydrated.effectiveCapabilities.has("task.manage")).toBe(true);

		const tainted = taintAuthChain(chat, "mixed_steer");
		expect(tainted.effectiveCapabilities.has("task.manage")).toBe(false);
		expect(
			rehydrateAuthChain(serializeAuthChain(tainted)).effectiveCapabilities.has("task.manage"),
		).toBe(false);

		const realtime = createRootAuthChain({
			principal: { chatKind: "webui", id: "u-1", isAdmin: true, kind: "web" },
			profileId: "realtime",
			requestedCapabilities: ["chat.reply", "task.manage"],
			rootConversationId: "conv-rt",
			surface: "realtime",
		});
		expect(realtime.deniedCapabilities.has("task.manage")).toBe(true);
		expect(realtime.effectiveCapabilities.has("task.manage")).toBe(false);
		expect(
			rehydrateAuthChain(serializeAuthChain(realtime)).effectiveCapabilities.has("task.manage"),
		).toBe(false);
	});
});
