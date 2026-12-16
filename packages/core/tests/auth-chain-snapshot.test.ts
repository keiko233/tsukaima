import { describe, expect, test } from "bun:test";
import {
	AuthChainViolationError,
	createRootAuthChain,
	deriveChildAuthChain,
	parseAuthChainSnapshot,
	rehydrateAuthChain,
	serializeAuthChain,
	serializeAuthChainJson,
	taintAuthChain,
	type AuthPreToolHook,
} from "../src/agent/index.ts";

describe("auth-chain-snapshot", () => {
	const testHook: AuthPreToolHook = {
		id: "policy:deny-secrets",
		evaluate: () => ({ decision: "allow" }),
	};

	test("round-trips admin AuthChain including lineage, platformConversationId, and hooks", () => {
		const root = createRootAuthChain({
			rootConversationId: "conv_root_1",
			agentId: "agent_chat_root",
			profileId: "chat-default",
			surface: "chat",
			principal: {
				kind: "im",
				id: "qq:10001",
				isAdmin: true,
				channelId: "onebot-napcat",
				chatKind: "private",
				platformConversationId: "10001",
				sessionId: "sess_root_1",
			},
			requestedCapabilities: [
				"chat.reply",
				"memory.read",
				"workspace.read",
				"workspace.write",
				"workspace.exec",
				"admin.host",
				"plugin.invoke",
			],
			deniedTools: ["dangerous_tool"],
			hooks: [testHook],
			expiresAtMs: 2_000_000_000_000,
			nowMs: 1_700_000_000_000,
		});

		const child = deriveChildAuthChain(root, {
			agentId: "agent_ws_1",
			profileId: "workspace-coding",
			surface: "coding",
			requestedCapabilities: ["workspace.read", "workspace.write", "workspace.exec", "admin.host"],
			retainAdmin: true,
			denyCapabilities: ["plugin.invoke"],
			nowMs: 1_700_000_001_000,
		});

		const raw = serializeAuthChainJson(child);
		const parsed = parseAuthChainSnapshot(raw);
		expect(parsed).toBeDefined();
		expect(parsed?.inheritedHookIds).toEqual(["policy:deny-secrets"]);
		expect(parsed?.principal.platformConversationId).toBe("10001");

		const rehydrated = rehydrateAuthChain(parsed!, {
			hookRegistry: new Map([[testHook.id, testHook]]),
		});

		expect(rehydrated.chainId).toBe(child.chainId);
		expect(rehydrated.rootConversationId).toBe("conv_root_1");
		expect(rehydrated.principal.isAdmin).toBe(true);
		expect(rehydrated.principal.id).toBe("qq:10001");
		expect(rehydrated.principal.platformConversationId).toBe("10001");
		expect(rehydrated.effectiveCapabilities.has("admin.host")).toBe(true);
		expect(rehydrated.effectiveCapabilities.has("workspace.exec")).toBe(true);
		expect(rehydrated.deniedCapabilities.has("plugin.invoke")).toBe(true);
		expect(rehydrated.deniedTools.has("dangerous_tool")).toBe(true);
		expect(rehydrated.inheritedHooks).toHaveLength(1);
		expect(rehydrated.inheritedHooks[0]?.id).toBe("policy:deny-secrets");
		expect(rehydrated.lineage).toHaveLength(2);
		expect(rehydrated.lineage[1]?.agentId).toBe("agent_ws_1");
	});

	test("fails closed when an inherited PreToolUse hook ID is missing from registry", () => {
		const root = createRootAuthChain({
			rootConversationId: "conv_root_2",
			profileId: "chat-default",
			surface: "chat",
			principal: { kind: "web", id: "user_1", isAdmin: true, chatKind: "webui" },
			requestedCapabilities: ["chat.reply", "admin.host"],
			hooks: [testHook],
		});
		const snapshot = serializeAuthChain(root);

		expect(() => rehydrateAuthChain(snapshot, { hookRegistry: new Map() })).toThrow(
			AuthChainViolationError,
		);
		try {
			rehydrateAuthChain(snapshot, { hookRegistry: new Map() });
		} catch (error) {
			expect(error).toBeInstanceOf(AuthChainViolationError);
			expect((error as AuthChainViolationError).code).toBe("missing_inherited_hook");
		}
	});

	test("enforces fail-closed invariants on tampered tainted or non-admin snapshots", () => {
		const root = createRootAuthChain({
			rootConversationId: "conv_root_3",
			profileId: "chat-default",
			surface: "chat",
			principal: { kind: "im", id: "qq:20002", isAdmin: true, chatKind: "group" },
			requestedCapabilities: ["chat.reply", "memory.read", "admin.host", "plugin.invoke"],
		});
		const tainted = taintAuthChain(root, "mixed_steer");
		const tamperedTaintedSnapshot = {
			...serializeAuthChain(tainted),
			principal: { ...serializeAuthChain(tainted).principal, isAdmin: true, id: "qq:20002" },
			effectiveCapabilities: ["chat.reply", "memory.read", "admin.host", "plugin.invoke"],
		};

		const rehydratedTainted = rehydrateAuthChain(tamperedTaintedSnapshot);
		expect(rehydratedTainted.tainted).toBe(true);
		expect(rehydratedTainted.principal.isAdmin).toBe(false);
		expect(rehydratedTainted.principal.id).toBeNull();
		expect(rehydratedTainted.effectiveCapabilities.has("admin.host")).toBe(false);
		expect(rehydratedTainted.effectiveCapabilities.has("plugin.invoke")).toBe(false);
		expect(rehydratedTainted.effectiveCapabilities.has("chat.reply")).toBe(true);

		const tamperedNonAdminSnapshot = {
			...serializeAuthChain(root),
			principal: { ...serializeAuthChain(root).principal, isAdmin: false },
			effectiveCapabilities: ["chat.reply", "admin.host", "admin.config", "workspace.exec"],
		};
		const rehydratedNonAdmin = rehydrateAuthChain(tamperedNonAdminSnapshot);
		expect(rehydratedNonAdmin.principal.isAdmin).toBe(false);
		expect(rehydratedNonAdmin.effectiveCapabilities.has("admin.host")).toBe(false);
		expect(rehydratedNonAdmin.effectiveCapabilities.has("admin.config")).toBe(false);
		expect(rehydratedNonAdmin.effectiveCapabilities.has("workspace.exec")).toBe(true);
	});
});
