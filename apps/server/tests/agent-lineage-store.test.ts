import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRootAuthChain, serializeAuthChainJson } from "@tsukaima/core";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
} from "@tsukaima/db";
import { AgentLineageStore } from "../src/services/agent-lineage-store.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true });
	}
});

describe("AgentLineageStore", () => {
	test("persists agent_links and agent_steers across lifecycle transitions", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tsukaima-agent-lineage-"));
		tempDirs.push(dir);
		const db = await openDomainDatabase(join(dir, "domain.sqlite"));
		try {
			migrateDomainDatabase(db);
			const nowMs = Date.now();
			const nowIso = new Date(nowMs).toISOString();

			await db.insert(chatObjects).values([
				{
					id: "chat_obj_parent",
					kind: "webui",
					title: "Parent Chat",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
				{
					id: "chat_obj_child",
					kind: "workspace",
					title: "Child Workspace",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
			]);

			await db.insert(conversations).values([
				{
					id: "sess_parent_1",
					chatObjectId: "chat_obj_parent",
					durableConversationId: "durable_parent_1",
					kind: "webui",
					title: "Parent Chat",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
				{
					id: "sess_child_1",
					chatObjectId: "chat_obj_child",
					durableConversationId: "durable_child_1",
					kind: "workspace",
					title: "Child Workspace",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
			]);

			const chain = createRootAuthChain({
				rootConversationId: "durable_parent_1",
				agentId: "agent_ws_001",
				profileId: "workspace-coding",
				surface: "coding",
				principal: { kind: "web", id: "admin-1", isAdmin: true, chatKind: "webui" },
				requestedCapabilities: [
					"workspace.read",
					"workspace.write",
					"workspace.exec",
					"admin.host",
				],
			});

			const store = new AgentLineageStore(db);
			const created = await store.createLink({
				agentId: "agent_ws_001",
				traceId: "trace_001",
				chainId: chain.chainId,
				parentAgentId: "agent_chat_root",
				parentSessionId: "sess_parent_1",
				childSessionId: "sess_child_1",
				surface: "workspace",
				workspaceKind: "mcp_task",
				runId: "run_001",
				authChainSnapshotJson: serializeAuthChainJson(chain),
				nowMs,
			});

			expect(created.agentId).toBe("agent_ws_001");
			expect(created.status).toBe("active");
			expect(created.workspaceKind).toBe("mcp_task");

			const activeChildren = await store.listActiveChildren("sess_parent_1");
			expect(activeChildren).toHaveLength(1);
			expect(activeChildren[0]?.childSessionId).toBe("sess_child_1");

			const questionSteer = await store.enqueueSteer({
				id: "steer_q_1",
				traceId: "trace_001",
				chainId: chain.chainId,
				fromAgentId: "agent_ws_001",
				toAgentId: "agent_chat_root",
				direction: "up",
				kind: "question",
				senderPrincipalId: "admin-1",
				senderIsAdmin: true,
				payloadJson: JSON.stringify({ message: "Which branch should I target?" }),
				awaitReply: true,
				nowMs: nowMs + 100,
			});
			expect(questionSteer.deliveryState).toBe("queued");
			expect(questionSteer.awaitReply).toBe(true);

			await store.updateLinkStatus({
				agentId: "agent_ws_001",
				status: "waiting_for_parent",
				pendingQuestionSteerId: questionSteer.id,
				nowMs: nowMs + 200,
			});

			const waiting = await store.getLinkByAgentId("agent_ws_001");
			expect(waiting?.status).toBe("waiting_for_parent");
			expect(waiting?.pendingQuestionSteerId).toBe("steer_q_1");

			const pending = await store.listPendingSteers("agent_chat_root");
			expect(pending).toHaveLength(1);
			expect(pending[0]?.id).toBe("steer_q_1");

			await store.updateSteerState("steer_q_1", "answered", nowMs + 300);
			const answered = await store.getSteerById("steer_q_1");
			expect(answered?.deliveryState).toBe("answered");
			expect(answered?.answeredAtMs).toBe(nowMs + 300);

			await store.updateLinkStatus({
				agentId: "agent_ws_001",
				status: "completed",
				pendingQuestionSteerId: null,
				nowMs: nowMs + 400,
			});

			const afterComplete = await store.listActiveChildren("sess_parent_1");
			expect(afterComplete).toHaveLength(0);
			const finalLink = await store.getLinkByChildSessionId("sess_child_1");
			expect(finalLink?.status).toBe("completed");
			expect(finalLink?.closedAtMs).toBe(nowMs + 400);
		} finally {
			db.$client.close();
		}
	});
});
