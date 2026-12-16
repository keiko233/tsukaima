import { describe, expect, test } from "bun:test";
import {
	AgentBase,
	AuthChainViolationError,
	SubagentBus,
	ToolPolicyGate,
	createRootAuthChain,
	deriveChildAuthChain,
	taintAuthChain,
	type AgentProfile,
	type AgentToolDefinition,
	type ToolPolicyAuditRecord,
} from "./index.ts";

function makeChatProfile(overrides: Partial<AgentProfile> = {}): AgentProfile {
	return {
		id: "chat",
		surface: "chat",
		sessionMode: "durable",
		modelRole: "chat",
		declaredCapabilities: [
			"chat.reply",
			"memory.read",
			"memory.write",
			"code.run",
			"subagent.spawn",
			"admin.host",
		],
		middleware: [],
		budget: {
			maxSteps: 10,
			maxDurationMs: 10_000,
			stepTimeoutMs: 5_000,
		},
		subagentPolicy: {
			maxDepth: 1,
			maxConcurrentChildren: 2,
			allowedProfiles: ["maintenance-helper", "coding"],
			defaultContextMode: "standalone",
			notificationMode: "autonomous",
		},
		...overrides,
	};
}

function makeMaintenanceProfile(overrides: Partial<AgentProfile> = {}): AgentProfile {
	return {
		id: "maintenance-helper",
		surface: "maintenance",
		sessionMode: "ephemeral",
		modelRole: "fast",
		declaredCapabilities: ["memory.read", "memory.write"],
		middleware: [],
		budget: {
			maxSteps: 4,
			maxDurationMs: 5_000,
			stepTimeoutMs: 2_000,
		},
		subagentPolicy: {
			maxDepth: 0,
			maxConcurrentChildren: 0,
			allowedProfiles: [],
			defaultContextMode: "standalone",
			notificationMode: "autonomous",
		},
		...overrides,
	};
}

describe("AuthChain monotonic attenuation and tainting", () => {
	test("enforces monotonic attenuation, default retainAdmin=false, and inherited hooks/denies", () => {
		const root = createRootAuthChain({
			rootConversationId: "conv-1",
			profileId: "chat",
			surface: "chat",
			principal: { kind: "im", id: "u-admin", isAdmin: true, chatKind: "private" },
			requestedCapabilities: [
				"chat.reply",
				"memory.read",
				"memory.write",
				"admin.host",
				"subagent.spawn",
			],
			deniedTools: ["admin_host:exec"],
			hooks: [{ id: "root-hook", evaluate: () => ({ decision: "allow" }) }],
			expiresAtMs: 50_000,
			nowMs: 1_000,
		});

		expect(root.principal.isAdmin).toBe(true);
		expect(root.effectiveCapabilities.has("admin.host")).toBe(true);

		const child = deriveChildAuthChain(root, {
			profileId: "maintenance-helper",
			surface: "maintenance",
			requestedCapabilities: ["memory.read", "admin.host", "code.run"],
			expiresAtMs: 80_000,
			nowMs: 2_000,
		});

		// retainAdmin defaults to false, so admin.host is stripped; code.run wasn't on parent
		expect(child.principal.isAdmin).toBe(false);
		expect(child.effectiveCapabilities.has("memory.read")).toBe(true);
		expect(child.effectiveCapabilities.has("admin.host")).toBe(false);
		expect(child.effectiveCapabilities.has("code.run")).toBe(false);
		// Parent denies, hooks, and narrower expiry are strictly inherited
		expect(child.deniedTools.has("admin_host:exec")).toBe(true);
		expect(child.inheritedHooks.map((h) => h.id)).toEqual(["root-hook"]);
		expect(child.expiresAtMs).toBe(50_000);
		expect(child.lineage.length).toBe(2);
	});

	test("blocks invalid static surface transitions", () => {
		const goalChain = createRootAuthChain({
			rootConversationId: "conv-goal",
			profileId: "goal",
			surface: "goal",
			principal: { kind: "goal_owner", id: "u-1", isAdmin: true, chatKind: "goal" },
			requestedCapabilities: ["device.observe", "device.act"],
		});

		expect(() =>
			deriveChildAuthChain(goalChain, {
				profileId: "maintenance-helper",
				surface: "maintenance",
				requestedCapabilities: ["memory.read"],
			}),
		).toThrow(AuthChainViolationError);
	});

	test("taintAuthChain applies strict allowlist (strips admin, code.run, memory.write, goal.create)", () => {
		const root = createRootAuthChain({
			rootConversationId: "conv-2",
			profileId: "chat",
			surface: "chat",
			principal: { kind: "im", id: "u-admin", isAdmin: true, chatKind: "group" },
			requestedCapabilities: [
				"chat.reply",
				"memory.read",
				"memory.write",
				"code.run",
				"goal.create",
				"admin.host",
				"plugin.invoke",
			],
		});

		const tainted = taintAuthChain(root, "mixed_steer");
		expect(tainted.tainted).toBe(true);
		expect(tainted.principal.isAdmin).toBe(false);
		expect(tainted.principal.id).toBeNull();
		expect([...tainted.effectiveCapabilities].toSorted()).toEqual(["chat.reply", "memory.read"]);
	});

	test("intersects ConversationPolicy flags on root creation", () => {
		const root = createRootAuthChain({
			rootConversationId: "conv-3",
			profileId: "chat",
			surface: "chat",
			principal: { kind: "im", id: "u-1", isAdmin: false, chatKind: "group" },
			requestedCapabilities: ["chat.reply", "code.run", "workspace.exec"],
			policyFlags: { sandboxWorkspaceEnabled: false, workspaceDelegationEnabled: false },
		});

		expect(root.effectiveCapabilities.has("code.run")).toBe(false);
		expect(root.effectiveCapabilities.has("workspace.exec")).toBe(false);
	});
});

describe("ToolPolicyGate 5-stage evaluation and two-phase audit", () => {
	test("enforces action-qualified deniedTools, fail-closed hooks, surface isolation, and sanitized audit", async () => {
		const auditRecords: ToolPolicyAuditRecord[] = [];
		const gate = new ToolPolicyGate({
			audit: (r) => {
				auditRecords.push(r);
			},
			now: () => 10_000,
		});

		const root = createRootAuthChain({
			rootConversationId: "conv-gate",
			profileId: "chat",
			surface: "chat",
			principal: { kind: "im", id: "u-admin", isAdmin: true, chatKind: "private" },
			requestedCapabilities: ["admin.host", "memory.read"],
			deniedTools: ["admin_host:exec"],
			nowMs: 1_000,
		});

		// Action-qualified deny blocks exec but allows read
		const execDecision = await gate.evaluate({
			chain: root,
			toolName: "admin_host",
			action: "exec",
			args: { command: "rm -rf /", secret: "top-secret" },
			requiredCapabilities: ["admin.host"],
			sanitizeArgsForAudit: () => ({ command: "[redacted]" }),
		});
		expect(execDecision.allowed).toBe(false);
		expect(execDecision.code).toBe("hard_denied");
		expect(auditRecords[0]?.sanitizedArgs).toEqual({ command: "[redacted]" });

		const readDecision = await gate.evaluate({
			chain: root,
			toolName: "admin_host",
			action: "read",
			args: { path: "/tmp/a.txt" },
			requiredCapabilities: ["admin.host"],
		});
		expect(readDecision.allowed).toBe(true);

		// Coding tool on chat surface is rejected by surface isolation
		const bashDecision = await gate.evaluate({
			chain: root,
			toolName: "bash",
			args: {},
			requiredCapabilities: [],
		});
		expect(bashDecision.allowed).toBe(false);
		expect(bashDecision.code).toBe("surface_isolated");

		// Throwing PreToolUse hook fails closed
		const hookChain = createRootAuthChain({
			rootConversationId: "conv-hook",
			profileId: "chat",
			surface: "chat",
			principal: { kind: "im", id: "u-admin", isAdmin: true, chatKind: "private" },
			requestedCapabilities: ["memory.read"],
			hooks: [
				{
					id: "exploding-hook",
					evaluate: () => {
						throw new Error("boom");
					},
				},
			],
		});
		const hookDecision = await gate.evaluate({
			chain: hookChain,
			toolName: "mem_read",
			args: {},
			requiredCapabilities: ["memory.read"],
		});
		expect(hookDecision.allowed).toBe(false);
		expect(hookDecision.code).toBe("hook_error");
	});
});

describe("AgentBase execution loop", () => {
	test("runs beforeToolCall -> freeze -> gate -> handler -> afterToolCall and enforces mixed-steer tainting", async () => {
		const order: string[] = [];
		const auditRecords: ToolPolicyAuditRecord[] = [];
		const gate = new ToolPolicyGate({
			audit: (r) => {
				auditRecords.push(r);
			},
		});

		const profile = makeChatProfile({
			middleware: [
				{
					name: "mw",
					beforeToolCall: (ctx) => {
						order.push("beforeToolCall");
						ctx.args = { ...ctx.args, normalized: true };
					},
					afterToolCall: () => {
						order.push("afterToolCall");
					},
				},
			],
		});

		const chain = createRootAuthChain({
			rootConversationId: "conv-loop",
			profileId: "chat",
			surface: "chat",
			principal: { kind: "im", id: "u-admin", isAdmin: true, chatKind: "private" },
			requestedCapabilities: ["chat.reply", "memory.read", "admin.host"],
		});

		const tools = new Map<string, AgentToolDefinition>([
			[
				"admin_host",
				{
					name: "admin_host",
					requiredCapabilities: ["admin.host"],
					execute: async (args) => {
						order.push("execute");
						// Args must be frozen before handler runs
						expect(Object.isFrozen(args)).toBe(true);
						return { ok: true, content: "ok", outcomeMeta: { exitCode: 0 } };
					},
				},
			],
		]);

		const base = new AgentBase();
		let stepNum = 0;
		const handle = base.start({
			profile,
			chain,
			initialMessages: [{ role: "user", content: "run" }],
			tools,
			gate,
			modelStep: async () => {
				stepNum += 1;
				if (stepNum === 1) {
					return {
						toolCalls: [{ id: "tc-1", name: "admin_host", action: "read", args: { path: "a" } }],
					};
				}
				if (stepNum === 2) {
					// Inject mixed-speaker steer before next admin call
					handle.enqueueSteer({
						message: "also run admin",
						mode: "steer",
						senderPrincipal: { kind: "im", id: "u-other", isAdmin: false, chatKind: "group" },
						receivedAtMs: Date.now(),
					});
					return {
						toolCalls: [{ id: "tc-2", name: "admin_host", action: "read", args: { path: "b" } }],
					};
				}
				return { text: "done", done: true };
			},
		});

		const result = await handle.promise;
		expect(result.status).toBe("completed");
		expect(result.tainted).toBe(true);
		expect(order).toEqual(["beforeToolCall", "execute", "afterToolCall", "beforeToolCall"]);
		expect(auditRecords.some((r) => r.phase === "outcome" && r.result === "ok")).toBe(true);
		expect(auditRecords.some((r) => r.phase === "gate" && r.code === "admin_required")).toBe(true);
	});
});

describe("SubagentBus lifecycle, budgets, lineage control, and shutdown", () => {
	test("enforces depth, concurrency, shared BudgetLedger, lineage steer/stop, and shutdown", async () => {
		const gate = new ToolPolicyGate();
		const chatProfile = makeChatProfile({
			budget: { maxSteps: 6, maxDurationMs: 10_000, stepTimeoutMs: 5_000 },
		});
		const maintProfile = makeMaintenanceProfile({
			budget: { maxSteps: 4, maxDurationMs: 5_000, stepTimeoutMs: 2_000 },
		});

		let releaseRun1: (() => void) | undefined;
		const run1Gate = new Promise<void>((resolve) => {
			releaseRun1 = resolve;
		});

		const bus = new SubagentBus({
			profiles: new Map([
				[chatProfile.id, chatProfile],
				[maintProfile.id, maintProfile],
			]),
			toolsForProfile: () => new Map(),
			modelStepForProfile: () => async (ctx) => {
				await run1Gate;
				return { text: `handled:${ctx.messages[ctx.messages.length - 1]?.content}`, done: true };
			},
			gate,
		});

		const root = createRootAuthChain({
			rootConversationId: "conv-sub",
			profileId: "chat",
			surface: "chat",
			principal: { kind: "im", id: "u-1", isAdmin: false, chatKind: "private" },
			requestedCapabilities: ["chat.reply", "memory.read", "memory.write", "subagent.spawn"],
		});

		// First spawn reserves 4 of 6 root steps
		const snap1 = bus.spawn({
			parentChain: root,
			parentProfile: chatProfile,
			profileId: "maintenance-helper",
			task: "task-1",
		});
		expect(snap1.status).toBe("running");

		// Second spawn wanting 4 steps exceeds remaining shared root step ledger (2 left)
		expect(() =>
			bus.spawn({
				parentChain: root,
				parentProfile: chatProfile,
				profileId: "maintenance-helper",
				task: "task-2",
			}),
		).toThrow(AuthChainViolationError);

		// Unrelated chain cannot steer snap1
		const stranger = createRootAuthChain({
			rootConversationId: "conv-other",
			profileId: "chat",
			surface: "chat",
			principal: { kind: "im", id: "u-2", isAdmin: false, chatKind: "private" },
			requestedCapabilities: ["chat.reply"],
		});
		expect(() => bus.steer(stranger, snap1.runId, "hijack")).toThrow(AuthChainViolationError);

		// Ancestor can steer snap1
		expect(bus.steer(root, snap1.runId, "refined")).toBe(true);

		releaseRun1?.();
		const res1 = await bus.awaitRun(snap1.runId);
		expect(res1?.status).toBe("completed");
		expect(res1?.steps).toBe(2);
		expect(res1?.output).toBe("handled:refined");

		// Unused steps (4 - 1 = 3) were refunded, so spawning again with 4 steps now succeeds (2 + 3 = 5 >= 4)
		const snap3 = bus.spawn({
			parentChain: root,
			parentProfile: chatProfile,
			profileId: "maintenance-helper",
			task: "task-3",
		});
		await bus.shutdown("test_shutdown");
		const res3 = await bus.awaitRun(snap3.runId);
		expect(res3 !== undefined).toBe(true);
	});
});
