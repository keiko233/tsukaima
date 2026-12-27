import { describe, expect, test } from "bun:test";
import { createPluginToolsExtension } from "./tool-extension-bridge.ts";
import { resolveToolPolicy } from "./policy.ts";
import type {
	PluginToolTaskExecutionRequest,
	PluginToolTaskExecutorPort,
} from "./task-policy-types.ts";
import type { PluginTool, ToolInvocationContext } from "./types.ts";

function makeTool(overrides: Partial<PluginTool> = {}): PluginTool {
	return {
		description: "test tool",
		execute: async () => ({ content: [{ text: "ok", type: "text" }] }),
		name: "demo.slow",
		parameters: { properties: {}, type: "object" },
		requiredPermissions: [],
		...overrides,
	};
}

describe("createPluginToolsExtension task opt-in bridge", () => {
	test("resolveToolPolicy leaves task absent when omitted and fills defaults when present", () => {
		const plain = resolveToolPolicy(makeTool());
		expect(plain.task).toBeUndefined();

		const opted = resolveToolPolicy(
			makeTool({
				policy: { task: {} },
			}),
		);
		expect(opted.task).toEqual({
			blockingMode: "sync_only",
			cancelOnParentInterrupt: false,
			sideEffect: "mutating",
			wakeupPolicy: "auto_wake",
		});
	});

	test("sync_only default and explicit sync_only never delegate to taskExecutor and forward callId", async () => {
		const delegated: PluginToolTaskExecutionRequest[] = [];
		const seenContexts: ToolInvocationContext[] = [];
		const taskExecutor: PluginToolTaskExecutorPort = {
			async runManagedTool(request) {
				delegated.push(request);
				return { output: [{ text: "managed", type: "text" }] };
			},
		};
		const defaultTool = makeTool({ name: "demo.default_sync" });
		const explicitSyncTool = makeTool({
			name: "demo.explicit_sync",
			policy: { task: { blockingMode: "sync_only" } },
		});
		const ext = createPluginToolsExtension(
			() => [defaultTool, explicitSyncTool],
			async (_name, _input, ctx) => {
				if (ctx !== undefined) seenContexts.push(ctx);
				return { ok: true, result: { content: [{ text: "sync-ok", type: "text" }] } };
			},
			{ taskExecutor },
		);

		const tools = ext.tools;
		const res1 = await tools[0]!.execute({}, { callId: "call_1", conversationId: "conv-1" }, {});
		const res2 = await tools[1]!.execute({}, { callId: "call_2", conversationId: "conv-1" }, {});

		expect(delegated).toHaveLength(0);
		expect(res1.isError).toBeUndefined();
		expect(res2.isError).toBeUndefined();
		expect(res1.output).toEqual([{ text: "sync-ok", type: "text" }]);
		expect(seenContexts.map((ctx) => ctx.callId)).toEqual(["call_1", "call_2"]);
	});

	test("auto_detach delegates with callId and holds ToolSemaphore until releaseSemaphore runs", async () => {
		const requests: PluginToolTaskExecutionRequest[] = [];
		const taskExecutor: PluginToolTaskExecutorPort = {
			async runManagedTool(request) {
				requests.push(request);
				// Return detached handle immediately without releasing semaphore.
				return { output: [{ text: `detached:${request.callId}`, type: "text" }] };
			},
		};
		const tool = makeTool({
			name: "demo.auto_detach",
			policy: {
				maxConcurrent: 1,
				task: {
					blockingMode: "auto_detach",
					inlineGraceMs: 40,
					maxTaskDurationMs: 10_000,
					sideEffect: "read_only",
					wakeupPolicy: "auto_wake",
				},
			},
		});
		const ext = createPluginToolsExtension(
			() => [tool],
			async (_name, _input, ctx) => ({
				ok: true,
				result: { content: [{ text: `ran:${ctx?.callId}:${ctx?.task?.taskId}`, type: "text" }] },
			}),
			{ taskExecutor },
		);
		const reg = ext.tools[0]!;

		const first = await reg.execute({ x: 1 }, { callId: "call_a", conversationId: "conv-1" }, {});
		expect(first.isError).toBeUndefined();
		expect(first.output).toEqual([{ text: "detached:call_a", type: "text" }]);
		expect(requests).toHaveLength(1);
		expect(requests[0]!.callId).toBe("call_a");
		expect(requests[0]!.invocationContext.callId).toBe("call_a");
		expect(requests[0]!.taskPolicy).toEqual({
			blockingMode: "auto_detach",
			cancelOnParentInterrupt: false,
			inlineGraceMs: 40,
			maxTaskDurationMs: 10_000,
			sideEffect: "read_only",
			wakeupPolicy: "auto_wake",
		});

		// Second call must NOT acquire the slot while the detached task still owns it.
		const blocked = await reg.execute({ x: 2 }, { callId: "call_b", conversationId: "conv-1" }, {});
		expect(blocked.isError).toBe(true);
		expect(requests).toHaveLength(1);

		// Verify executeTool forwards signal and task reporter to invoke.
		const invoked = await requests[0]!.executeTool(new AbortController().signal, {
			bindExternalTask: async () => {},
			heartbeat: () => {},
			reportProgress: () => {},
			requestInput: async () => ({ approved: true }),
			taskId: "tsk_0123456789ab",
		});
		expect(invoked).toEqual({
			ok: true,
			result: { content: [{ text: "ran:call_a:tsk_0123456789ab", type: "text" }] },
		});

		// Releasing semaphore lets subsequent calls proceed immediately.
		requests[0]!.releaseSemaphore();
		const afterRelease = await reg.execute(
			{ x: 3 },
			{ callId: "call_c", conversationId: "conv-1" },
			{},
		);
		expect(afterRelease.isError).toBeUndefined();
		expect(afterRelease.output).toEqual([{ text: "detached:call_c", type: "text" }]);
		requests[1]!.releaseSemaphore();
	});

	test("always_async delegates and releases semaphore if runManagedTool throws", async () => {
		let shouldThrow = true;
		const captured: PluginToolTaskExecutionRequest[] = [];
		const taskExecutor: PluginToolTaskExecutorPort = {
			async runManagedTool(request) {
				if (shouldThrow) throw new Error("launch failed");
				captured.push(request);
				return { output: [{ text: "queued", type: "text" }] };
			},
		};
		const tool = makeTool({
			name: "demo.always_async",
			policy: {
				maxConcurrent: 1,
				task: {
					blockingMode: "always_async",
					inlineGraceMs: 0,
					sideEffect: "idempotent_write",
				},
			},
		});
		const ext = createPluginToolsExtension(
			() => [tool],
			async () => ({ ok: true, result: { content: [{ text: "done", type: "text" }] } }),
			{ taskExecutor },
		);
		const reg = ext.tools[0]!;

		const failed = await reg.execute({}, { callId: "call_fail", conversationId: "conv-1" }, {});
		expect(failed.isError).toBe(true);

		shouldThrow = false;
		const recovered = await reg.execute({}, { callId: "call_ok", conversationId: "conv-1" }, {});
		expect(recovered.isError).toBeUndefined();
		expect(recovered.output).toEqual([{ text: "queued", type: "text" }]);
		expect(captured[0]!.taskPolicy.blockingMode).toBe("always_async");
		expect(captured[0]!.callId).toBe("call_ok");

		// inlineGraceMs === 0 fails fast when slot is still held.
		const saturated = await reg.execute({}, { callId: "call_busy", conversationId: "conv-1" }, {});
		expect(saturated.isError).toBe(true);

		captured[0]!.releaseSemaphore();
	});
});
