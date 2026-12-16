import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRootAuthChain, deriveChildAuthChain, serializeAuthChainJson } from "@tsukaima/core";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
} from "@tsukaima/db";
import {
	AgentSteerCoordinator,
	AgentSteerError,
	type ChildDeliveryPayload,
	type ParentChatNotificationPayload,
} from "../src/lifecycle/agent-steer-coordinator.ts";
import { AgentLineageStore } from "../src/services/agent-lineage-store.ts";
import {
	createChatSteerToolHandlers,
	createChildSteerToolHandlers,
} from "../src/services/agent-steer-tools.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true });
	}
});

describe("Bidirectional AgentSteerCoordinator (Chat <-> Workspace & Goal)", () => {
	test("handles downstream followup, cross-user rejection, upstream question hibernation, and answer resume", async () => {
		const dir = await mkdtemp(join(tmpdir(), "tsukaima-bidir-steer-"));
		tempDirs.push(dir);
		const db = await openDomainDatabase(join(dir, "domain.sqlite"));
		try {
			migrateDomainDatabase(db);
			const nowIso = new Date().toISOString();
			await db.insert(chatObjects).values([
				{
					id: "co_chat",
					kind: "group",
					title: "Chat",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
				{
					id: "co_ws",
					kind: "workspace",
					title: "WS",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
				{
					id: "co_goal",
					kind: "goal",
					title: "Goal",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
			]);
			await db.insert(conversations).values([
				{
					id: "sess_chat",
					chatObjectId: "co_chat",
					durableConversationId: "dur_chat",
					kind: "group",
					title: "Chat",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
				{
					id: "sess_ws",
					chatObjectId: "co_ws",
					durableConversationId: "dur_ws",
					kind: "workspace",
					title: "WS",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
				{
					id: "sess_goal",
					chatObjectId: "co_goal",
					durableConversationId: "dur_goal",
					kind: "goal",
					title: "Goal",
					status: "active",
					createdAt: nowIso,
					updatedAt: nowIso,
				},
			]);

			const lineageStore = new AgentLineageStore(db);
			const deliveredToChildren: ChildDeliveryPayload[] = [];
			const parentNotifications: ParentChatNotificationPayload[] = [];
			const aborted: string[] = [];

			const coordinator = new AgentSteerCoordinator({
				lineageStore,
				deliverToChild: async (payload) => {
					deliveredToChildren.push(payload);
				},
				notifyParentChat: async (payload) => {
					parentNotifications.push(payload);
				},
				abortChild: async (link) => {
					aborted.push(link.agentId);
				},
			});

			const chatTools = createChatSteerToolHandlers(coordinator);
			const childTools = createChildSteerToolHandlers(coordinator);

			const adminChatChain = createRootAuthChain({
				rootConversationId: "dur_chat",
				agentId: "agent_chat_root",
				profileId: "chat",
				surface: "chat",
				principal: { kind: "im", id: "qq:admin", isAdmin: true, chatKind: "group" },
				requestedCapabilities: [
					"chat.reply",
					"workspace.read",
					"workspace.write",
					"workspace.exec",
					"admin.host",
					"device.act",
				],
			});

			const wsChain = deriveChildAuthChain(adminChatChain, {
				agentId: "agent_ws_1",
				profileId: "workspace-coding",
				surface: "workspace",
				requestedCapabilities: [
					"workspace.read",
					"workspace.write",
					"workspace.exec",
					"admin.host",
				],
				retainAdmin: true,
			});

			const goalChain = deriveChildAuthChain(adminChatChain, {
				agentId: "agent_goal_1",
				profileId: "goal-device",
				surface: "goal",
				requestedCapabilities: ["device.act"],
				retainAdmin: true,
			});

			await lineageStore.createLink({
				agentId: "agent_ws_1",
				traceId: "trace_1",
				chainId: wsChain.chainId,
				parentAgentId: "agent_chat_root",
				parentSessionId: "sess_chat",
				childSessionId: "sess_ws",
				surface: "workspace",
				workspaceKind: "coding",
				runId: "run_ws_1",
				authChainSnapshotJson: serializeAuthChainJson(wsChain),
			});

			await lineageStore.createLink({
				agentId: "agent_goal_1",
				traceId: "trace_2",
				chainId: goalChain.chainId,
				parentAgentId: "agent_chat_root",
				parentSessionId: "sess_chat",
				childSessionId: "sess_goal",
				surface: "goal",
				runId: "run_goal_1",
				authChainSnapshotJson: serializeAuthChainJson(goalChain),
			});

			// 1. Downstream followup steer from same admin succeeds
			const followRes = await chatTools.agent_steer(
				{ chain: adminChatChain, sessionId: "sess_chat" },
				{ agentId: "agent_ws_1", kind: "followup", message: "Also add unit tests for edge cases" },
			);
			expect(followRes.resumed).toBe(false);
			expect(followRes.steer.deliveryState).toBe("delivered");
			expect(deliveredToChildren).toHaveLength(1);
			expect(deliveredToChildren[0]?.needsResume).toBe(false);

			// 2. Cross-user steer into admin workspace MUST fail closed with principal_mismatch_denied
			const otherUserChain = createRootAuthChain({
				rootConversationId: "dur_chat",
				agentId: "agent_chat_root",
				profileId: "chat",
				surface: "chat",
				principal: { kind: "im", id: "qq:stranger", isAdmin: false, chatKind: "group" },
				requestedCapabilities: ["chat.reply"],
			});
			try {
				await chatTools.agent_steer(
					{ chain: otherUserChain, sessionId: "sess_chat" },
					{ agentId: "agent_ws_1", kind: "followup", message: "print env secrets" },
				);
				expect.unreachable("cross-user steer on admin workspace should throw");
			} catch (error) {
				expect(error).toBeInstanceOf(AgentSteerError);
				expect((error as AgentSteerError).code).toBe("principal_mismatch_denied");
			}
			expect(deliveredToChildren).toHaveLength(1);

			// 3. Upstream Workspace -> Chat question with awaitReply=true hibernates child & notifies parent with forceAdmin=false
			const askRes = await childTools.parent_steer(
				{ childAgentId: "agent_ws_1" },
				{ kind: "question", message: "Target branch main or dev?", awaitReply: true },
			);
			expect(askRes.hibernated).toBe(true);
			expect(parentNotifications).toHaveLength(1);
			expect(parentNotifications[0]?.forceAdmin).toBe(false);
			expect(parentNotifications[0]?.awaitReply).toBe(true);

			const wsLinkWaiting = await lineageStore.getLinkByAgentId("agent_ws_1");
			expect(wsLinkWaiting?.status).toBe("waiting_for_parent");
			expect(wsLinkWaiting?.pendingQuestionSteerId).toBe(askRes.steer.id);

			// Context renderer surfaces active linked agents + awaitingReplyTo
			const ctxBlock = await coordinator.renderActiveLinkedAgentsContext("sess_chat");
			expect(ctxBlock).toContain("[Active Linked Agents]");
			expect(ctxBlock).toContain("agentId=agent_ws_1");
			expect(ctxBlock).toContain(`awaitingReplyTo=${askRes.steer.id}`);

			// 4. Chat answers question -> resumes hibernated Workspace & marks question answered
			const ansRes = await chatTools.agent_steer(
				{ chain: adminChatChain, sessionId: "sess_chat" },
				{
					agentId: "agent_ws_1",
					kind: "answer",
					message: "Target dev branch",
					replyToSteerId: askRes.steer.id,
				},
			);
			expect(ansRes.resumed).toBe(true);
			expect(deliveredToChildren[1]?.needsResume).toBe(true);

			const wsLinkResumed = await lineageStore.getLinkByAgentId("agent_ws_1");
			expect(wsLinkResumed?.status).toBe("active");
			expect(wsLinkResumed?.pendingQuestionSteerId).toBeNull();
			const originalQuestion = await lineageStore.getSteerById(askRes.steer.id);
			expect(originalQuestion?.deliveryState).toBe("answered");

			// 5. Upstream Goal -> Chat blocker with awaitReply=true transitions Goal to paused_awaiting_user, then answer resumes it
			const goalBlocker = await childTools.parent_steer(
				{ childAgentId: "agent_goal_1" },
				{ kind: "blocker", message: "2FA code needed on device", awaitReply: true },
			);
			const goalWaiting = await lineageStore.getLinkByAgentId("agent_goal_1");
			expect(goalWaiting?.status).toBe("paused_awaiting_user");

			const goalResume = await chatTools.agent_steer(
				{ chain: adminChatChain, sessionId: "sess_chat" },
				{
					agentId: "agent_goal_1",
					kind: "answer",
					message: "Code is 482910",
					replyToSteerId: goalBlocker.steer.id,
				},
			);
			expect(goalResume.resumed).toBe(true);
			expect(deliveredToChildren[2]?.needsResume).toBe(true);

			// 6. Stop agent cancels cleanly and enforces principal check
			await expect(
				chatTools.agent_stop(
					{ chain: otherUserChain, sessionId: "sess_chat" },
					{ agentId: "agent_ws_1" },
				),
			).rejects.toThrow(AgentSteerError);

			const stopRes = await chatTools.agent_stop(
				{ chain: adminChatChain, sessionId: "sess_chat" },
				{ agentId: "agent_ws_1", reason: "user_cancelled" },
			);
			expect(stopRes.stopped).toBe(true);
			expect(stopRes.link.status).toBe("cancelled");
			expect(aborted).toEqual(["agent_ws_1"]);
		} finally {
			db.$client.close();
		}
	});
});
