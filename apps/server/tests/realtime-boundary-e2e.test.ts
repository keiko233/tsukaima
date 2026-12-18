import { afterEach, describe, expect, test } from "bun:test";
import { parseAuthChainSnapshot } from "@tsukaima/core";
import { REALTIME_BEACON_STOP_PATH } from "../src/http/realtime-routes.ts";
import { createRealtimeToolRegistrations } from "../src/lifecycle/realtime-coordinator.ts";
import {
	assembleChatSurfaceTools,
	assembleGoalSurfaceTools,
	assembleWorkspaceSurfaceTools,
} from "../src/lifecycle/surface-tool-assembler.ts";
import {
	REALTIME_HEARTBEAT_INTERVAL_MS,
	REALTIME_REAPER_INTERVAL_MS,
} from "../src/services/realtime/realtime-liveness.ts";
import { REALTIME_CONTROL_WS_PATH } from "../src/services/realtime/realtime-session-core.ts";
import {
	IMAGE_BYTES,
	TARGET_ID,
	TRUSTED_ORIGIN,
	cleanupRealtimeBoundaryResources,
	createBoundaryHarness,
	rpcFence,
} from "./realtime-boundary-harness.ts";

afterEach(cleanupRealtimeBoundaryResources);

describe("realtime HTTP/WS/RPC boundary", () => {
	test("creates a session over admin RPC and streams edge-redacted frames to the control WebSocket", async () => {
		const harness = await createBoundaryHarness();
		const ticket = await harness.createSession();

		expect(ticket.realtimeSessionId).toMatch(/^rtc_[0-9a-f]{24}$/u);
		expect(ticket.controlWsPath).toBe(REALTIME_CONTROL_WS_PATH);
		expect(ticket.targetId).toBe(TARGET_ID);
		expect(ticket.transport).toBe("webrtc");
		expect(ticket.authToken).toStartWith("auth_tokens/");
		expect(ticket.teardownToken).toHaveLength(64);

		const listed = await harness.rpc("list", {});
		expect(listed.status).toBe(200);
		expect(listed.body).toEqual([
			expect.objectContaining({
				realtimeSessionId: ticket.realtimeSessionId,
				targetId: TARGET_ID,
				transport: "webrtc",
			}),
		]);
		const status = await harness.rpc("status", {
			realtimeSessionId: ticket.realtimeSessionId,
		});
		expect(status.status).toBe(200);
		expect(status.body).toMatchObject({
			pendingApproval: null,
			realtimeSessionId: ticket.realtimeSessionId,
		});

		const client = await harness.openControl(ticket);
		expect(client.messages[0]).toEqual({
			heartbeatIntervalMs: REALTIME_HEARTBEAT_INTERVAL_MS,
			realtimeSessionId: ticket.realtimeSessionId,
			transport: "webrtc",
			type: "realtime.ready",
		});

		harness.scheduler.tickInterval(1_000);
		const frame = await client.waitFor((event) => event.type === "realtime.frame");
		expect(frame).toMatchObject({
			activeAppId: "demo.app",
			frameSeq: 1,
			imageBase64: Buffer.from(IMAGE_BYTES).toString("base64"),
			imageMime: "image/jpeg",
			realtimeSessionId: ticket.realtimeSessionId,
			targetId: TARGET_ID,
			type: "realtime.frame",
		});
		expect(harness.device.calls.observe.at(-1)).toEqual({
			annotateSom: false,
			includeUiTree: false,
			privacyFailClosed: true,
			targetId: TARGET_ID,
		});

		expect(harness.live.calls.create[0]?.tools?.map((tool) => tool.name)).toEqual([
			"realtime_device_inspect",
			"realtime_device_act",
			"realtime_goal_control",
		]);

		const badToken = await fetch(`${harness.baseHttp}${REALTIME_BEACON_STOP_PATH}`, {
			body: JSON.stringify({
				realtimeSessionId: ticket.realtimeSessionId,
				teardownToken: "f".repeat(64),
			}),
			headers: {
				"content-type": "text/plain;charset=UTF-8",
				Origin: TRUSTED_ORIGIN,
				"Sec-Fetch-Site": "same-origin",
			},
			method: "POST",
		});
		expect(badToken.status).toBe(403);
		expect(
			(await harness.rpc("status", { realtimeSessionId: ticket.realtimeSessionId })).body,
		).not.toBeNull();

		const beacon = await fetch(`${harness.baseHttp}${REALTIME_BEACON_STOP_PATH}`, {
			body: JSON.stringify({
				realtimeSessionId: ticket.realtimeSessionId,
				teardownToken: ticket.teardownToken,
			}),
			headers: {
				"content-type": "text/plain;charset=UTF-8",
				Origin: TRUSTED_ORIGIN,
				"Sec-Fetch-Site": "same-origin",
			},
			method: "POST",
		});
		expect(beacon.status).toBe(200);
		expect(await beacon.json()).toEqual({ stopped: true });
		await client.waitFor((event) => event.type === "realtime.session.closed");
		expect(await client.closed).toEqual({ code: 1000, reason: "session_closed" });
		expect(harness.live.calls.revoke).toEqual([
			expect.objectContaining({
				authToken: ticket.authToken,
				interactionId: ticket.interactionId,
			}),
		]);
		expect(harness.live.calls.cancel).toEqual([
			expect.objectContaining({ interactionId: ticket.interactionId }),
		]);
		expect(
			(await harness.rpc("status", { realtimeSessionId: ticket.realtimeSessionId })).body,
		).toBeNull();
	});

	test("reaps a liveness-lapsed WebSocket session, revoking the token and cancelling the interaction", async () => {
		const harness = await createBoundaryHarness();
		harness.device.setRisky(true);
		const ticket = await harness.createSession();
		const client = await harness.openControl(ticket);
		harness.scheduler.tickInterval(1_000);
		const frame = await client.waitFor((event) => event.type === "realtime.frame");
		const frameSeq = Number(frame.frameSeq);

		const pending = await harness.rpc("invokeTool", {
			call: {
				arguments: {
					candidateIds: ["e001"],
					intentSummary: "Synthetic risky approval before lapse",
					referenceFrameSeq: frameSeq,
					steps: [{ action: "click", kind: "pointer", targetRef: "#1" }],
				},
				toolName: "realtime_device_act",
			},
			fence: rpcFence("call-liveness-approval", frameSeq),
			realtimeSessionId: ticket.realtimeSessionId,
		});
		expect(pending.status).toBe(200);
		expect(pending.body).toMatchObject({
			isError: false,
			result: { pendingConfirmation: true, status: "awaiting_operator_ui_approval" },
		});
		expect(harness.coordinator.leaseManager.leaseFor(TARGET_ID)).toMatchObject({
			kind: "approval_hold",
			ownerId: ticket.realtimeSessionId,
		});

		harness.clock.current += 20_000;
		client.send({ type: "ping" });
		await client.waitFor((event) => event.type === "realtime.pong");

		harness.clock.current += 20_000;
		harness.scheduler.tickInterval(REALTIME_REAPER_INTERVAL_MS);
		await Bun.sleep(10);
		expect(harness.live.calls.revoke).toHaveLength(0);
		expect(
			(await harness.rpc("status", { realtimeSessionId: ticket.realtimeSessionId })).body,
		).not.toBeNull();

		harness.clock.current += 6_000;
		harness.scheduler.tickInterval(REALTIME_REAPER_INTERVAL_MS);
		await client.waitFor((event) => event.type === "realtime.session.closed");
		expect(await client.closed).toEqual({ code: 1000, reason: "session_closed" });
		expect(harness.live.calls.revoke).toEqual([
			expect.objectContaining({
				authToken: ticket.authToken,
				interactionId: ticket.interactionId,
			}),
		]);
		expect(harness.live.calls.cancel).toEqual([
			expect.objectContaining({ interactionId: ticket.interactionId }),
		]);
		expect(harness.coordinator.leaseManager.leaseFor(TARGET_ID)).toBeUndefined();
		expect(
			(await harness.rpc("status", { realtimeSessionId: ticket.realtimeSessionId })).body,
		).toBeNull();
		expect(
			harness.audits.some(
				(entry) =>
					entry.action === "realtime.session.stop" &&
					(entry.payload as { readonly reason?: string } | undefined)?.reason === "zombie_reaper",
			),
		).toBe(true);
	});

	test("rejects stale actions and gates risky approvals through the RPC boundary", async () => {
		const harness = await createBoundaryHarness();
		const ticket = await harness.createSession();
		const client = await harness.openControl(ticket);
		harness.scheduler.tickInterval(1_000);
		const firstFrame = await client.waitFor((event) => event.type === "realtime.frame");
		const firstSeq = Number(firstFrame.frameSeq);

		const stale = await harness.rpc("invokeTool", {
			call: {
				arguments: {
					candidateIds: ["e001"],
					intentSummary: "Synthetic stale click",
					referenceFrameSeq: firstSeq + 99,
					steps: [{ action: "click", kind: "pointer", targetRef: "#1" }],
				},
				toolName: "realtime_device_act",
			},
			fence: rpcFence("call-stale", firstSeq + 99),
			realtimeSessionId: ticket.realtimeSessionId,
		});
		expect(stale.status).toBe(200);
		expect(stale.body).toMatchObject({
			isError: true,
			result: { aborted: true, code: "STALE_REFERENCE_FRAME" },
		});
		await client.waitFor(
			(event) => event.type === "realtime.tool_result" && event.callId === "call-stale",
		);
		expect(harness.device.calls.dispatch).toHaveLength(0);

		harness.device.setRisky(true);
		harness.scheduler.tickInterval(1_000);
		const secondFrame = await client.waitFor(
			(event) => event.type === "realtime.frame" && Number(event.frameSeq) > firstSeq,
		);
		const secondSeq = Number(secondFrame.frameSeq);

		const pending = await harness.rpc("invokeTool", {
			call: {
				arguments: {
					candidateIds: ["e001"],
					intentSummary: "Synthetic risky destructive click",
					referenceFrameSeq: secondSeq,
					steps: [{ action: "click", kind: "pointer", targetRef: "#1" }],
				},
				toolName: "realtime_device_act",
			},
			fence: rpcFence("call-risky-deny", secondSeq),
			realtimeSessionId: ticket.realtimeSessionId,
		});
		expect(pending.status).toBe(200);
		expect(pending.body).toMatchObject({
			isError: false,
			result: {
				pendingConfirmation: true,
				status: "awaiting_operator_ui_approval",
			},
		});
		const pendingResult = pending.body as {
			readonly result: { readonly approvalId: string };
		};
		const denyId = pendingResult.result.approvalId;
		await client.waitFor(
			(event) =>
				event.type === "realtime.approval" &&
				(event.pendingApproval as { readonly approvalId?: string } | null)?.approvalId === denyId,
		);
		const pendingStatus = await harness.rpc("status", {
			realtimeSessionId: ticket.realtimeSessionId,
		});
		expect(pendingStatus.body).toMatchObject({
			pendingApproval: { approvalId: denyId },
		});

		const denied = await harness.rpc("resolveApproval", {
			approvalId: denyId,
			decision: "deny",
		});
		expect(denied.status).toBe(200);
		expect(denied.body).toMatchObject({
			isError: true,
			result: { aborted: true, code: "APPROVAL_DENIED" },
		});
		expect(harness.device.calls.dispatch).toHaveLength(0);

		const second = await harness.rpc("invokeTool", {
			call: {
				arguments: {
					candidateIds: ["e001"],
					intentSummary: "Synthetic risky destructive click approved",
					referenceFrameSeq: secondSeq,
					steps: [{ action: "click", kind: "pointer", targetRef: "#1" }],
				},
				toolName: "realtime_device_act",
			},
			fence: rpcFence("call-risky-approve", secondSeq),
			realtimeSessionId: ticket.realtimeSessionId,
		});
		expect(second.body).toMatchObject({
			isError: false,
			result: { pendingConfirmation: true },
		});
		const approveId = (second.body as { readonly result: { readonly approvalId: string } }).result
			.approvalId;

		const approved = await harness.rpc("resolveApproval", {
			approvalId: approveId,
			decision: "approve",
		});
		expect(approved.status).toBe(200);
		expect(approved.body).toMatchObject({
			isError: false,
			result: { completedSteps: 1, ok: true, targetId: TARGET_ID, totalSteps: 1 },
		});
		expect(harness.device.calls.dispatch).toHaveLength(1);
		expect(harness.device.calls.dispatch[0]?.targetId).toBe(TARGET_ID);
		expect(harness.device.calls.dispatch[0]?.chunk).toMatchObject({
			resolvedCandidates: [expect.objectContaining({ id: "e001" })],
			steps: [expect.objectContaining({ op: "click", targetId: "e001" })],
		});
		await client.waitFor(
			(event) =>
				event.type === "realtime.tool_result" &&
				event.callId === "call-risky-approve" &&
				event.isError === false &&
				(event.result as { readonly pendingConfirmation?: boolean } | undefined)
					?.pendingConfirmation !== true,
		);
		const finalStatus = await harness.rpc("status", {
			realtimeSessionId: ticket.realtimeSessionId,
		});
		expect(finalStatus.body).toMatchObject({ pendingApproval: null });
	});

	test("strips device_exec and device-control.exec from a Goal spawned on the realtime surface", async () => {
		const harness = await createBoundaryHarness();
		const ticket = await harness.createSession();
		const client = await harness.openControl(ticket);

		const requested = await harness.rpc("invokeTool", {
			call: {
				arguments: {
					action: "start",
					objective: "Synthetic realtime spawned goal",
				},
				toolName: "realtime_goal_control",
			},
			fence: rpcFence("call-goal-start"),
			realtimeSessionId: ticket.realtimeSessionId,
		});
		expect(requested.status).toBe(200);
		expect(requested.body).toMatchObject({
			isError: false,
			result: { pendingConfirmation: true, status: "awaiting_operator_ui_approval" },
		});
		const approvalId = (requested.body as { readonly result: { readonly approvalId: string } })
			.result.approvalId;

		const approved = await harness.rpc("resolveApproval", {
			approvalId,
			decision: "approve",
		});
		expect(approved.status).toBe(200);
		expect(approved.body).toMatchObject({
			isError: false,
			result: { action: "start", ok: true },
		});
		const goalId = (approved.body as { readonly result: { readonly goalId: string } }).result
			.goalId;
		const event = await client.waitFor(
			(entry) =>
				entry.type === "realtime.tool_result" &&
				entry.callId === "call-goal-start" &&
				entry.isError === false &&
				(entry.result as { readonly pendingConfirmation?: boolean } | undefined)
					?.pendingConfirmation !== true,
		);
		expect(event.result).toMatchObject({ action: "start", goalId, ok: true });

		const goal = harness.goalFixture.repo.get(goalId);
		if (goal === null) throw new Error("expected realtime-spawned Goal row");
		const snapshot = parseAuthChainSnapshot(goal.authChainSnapshotJson ?? "");
		if (snapshot === undefined) throw new Error("expected Goal AuthChain snapshot");
		expect(snapshot.surface).toBe("goal");
		expect(snapshot.deniedCapabilities).toContain("device.shell");
		expect(snapshot.deniedTools).toEqual(
			expect.arrayContaining(["device_exec", "device-control.exec"]),
		);
		expect(goal.allowedCapabilities).not.toContain("device.shell");

		const update = harness.goalFixture.toolAccessUpdates.find(
			(entry) => entry.conversationId === goal.durableConversationId,
		);
		expect(update?.remove).toEqual(expect.arrayContaining(["device_exec", "device-control.exec"]));
		expect(update?.remove).not.toContain("device-control.act");
		expect(
			harness.goalFixture.turnAuth.goalAdminPrincipal(goal.durableConversationId, "device_exec"),
		).toBeUndefined();
		expect(
			harness.goalFixture.turnAuth.goalAdminPrincipal(
				goal.durableConversationId,
				"device-control.act",
			),
		).toEqual({
			admin: true,
			id: "admin:synthetic-admin",
			kind: "im",
		});
	});

	test("keeps realtime tools off ordinary chat, workspace, and goal surfaces", () => {
		const registrations = createRealtimeToolRegistrations();
		expect(registrations.map((registration) => registration.name)).toEqual([
			"realtime_device_inspect",
			"realtime_device_act",
			"realtime_goal_control",
		]);
		expect(assembleChatSurfaceTools(registrations, { isAdmin: true })).toEqual([]);
		expect(assembleWorkspaceSurfaceTools(registrations, { isAdmin: true })).toEqual([]);
		expect(assembleGoalSurfaceTools(registrations, { isAdmin: true })).toEqual([]);

		const mixed = assembleChatSurfaceTools(
			[
				...registrations,
				{
					name: "memory_search",
					surface: "both",
					tool: { description: "Synthetic", name: "memory_search" } as never,
				},
			],
			{ isAdmin: true },
		);
		expect(mixed.map((registration) => registration.name)).toEqual(["memory_search"]);
	});
});
