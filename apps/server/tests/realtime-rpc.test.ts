import { describe, expect, test } from "bun:test";
import type {
	RealtimeSessionCreateParams,
	RealtimeSessionTicket,
	RealtimeTokenRefreshOutput,
} from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import { createRpcHandler } from "../src/app.ts";
import type { TsukaimaApiContext } from "../src/rpc/base.ts";
import {
	RealtimeSessionError,
	type RealtimeSessionErrorCode,
} from "../src/services/realtime/realtime-session-manager.ts";
import type {
	RealtimeAdminCaller,
	RealtimeAdminPort,
	RealtimePortFunctionResult,
} from "../src/services/realtime/realtime-runtime-port.ts";

const SESSION_ID = "rtc_0123456789abcdef01234567";
const CONTROL_WS_PATH = "/ws/realtime/session";

const SUMMARY = {
	hardDeadlineAt: "2026-12-18T01:00:00.000Z",
	interactionId: "interaction-synthetic-rpc",
	modelId: "gemini-live-duplex-1",
	pendingApproval: null,
	providerId: "provider-synthetic",
	realtimeSessionId: SESSION_ID,
	targetId: "target-synthetic-rpc",
	transport: "webrtc" as const,
};

function ticketFor(input: RealtimeSessionCreateParams): RealtimeSessionTicket {
	return {
		authToken: "auth_tokens/synthetic",
		authTokenExpiresAt: "2026-12-18T00:30:00.000Z",
		capabilities: {
			emitsOutputInterrupted: false,
			supportsDiscreteTextInput: false,
			supportsFullDuplex: true,
		},
		controlWsPath: CONTROL_WS_PATH,
		hardDeadlineAt: SUMMARY.hardDeadlineAt,
		interactionId: SUMMARY.interactionId,
		modelId: SUMMARY.modelId,
		providerId: SUMMARY.providerId,
		realtimeSessionId: SESSION_ID,
		targetId: input.targetId ?? null,
		teardownToken: "a".repeat(64),
		transport: input.transport ?? "webrtc",
	};
}

function createPort(overrides: Partial<RealtimeAdminPort> = {}) {
	const calls: {
		readonly create: Array<{ readonly caller: RealtimeAdminCaller; readonly input: unknown }>;
		readonly invoke: unknown[];
		readonly refresh: string[];
		readonly resolve: unknown[];
		readonly stop: string[];
	} = { create: [], invoke: [], refresh: [], resolve: [], stop: [] };
	const port: RealtimeAdminPort = {
		async createSession(input, caller) {
			calls.create.push({ caller, input });
			return ticketFor(input);
		},
		async invokeTool(input) {
			calls.invoke.push(input);
			return {
				callId: input.fence.callId,
				isError: false,
				name: input.call.toolName,
				result: { ok: true },
			};
		},
		listSessions: () => [SUMMARY],
		async refreshToken(realtimeSessionId): Promise<RealtimeTokenRefreshOutput> {
			calls.refresh.push(realtimeSessionId);
			return {
				authToken: "auth_tokens/refreshed",
				authTokenExpiresAt: "2026-12-18T00:45:00.000Z",
			};
		},
		async resolveApproval(input): Promise<RealtimePortFunctionResult> {
			calls.resolve.push(input);
			return {
				callId: "call-synthetic",
				isError: true,
				name: "realtime_device_act",
				result: { aborted: true, code: "APPROVAL_DENIED" },
			};
		},
		status: (realtimeSessionId) => (realtimeSessionId === SESSION_ID ? SUMMARY : null),
		async stopSession(realtimeSessionId) {
			calls.stop.push(realtimeSessionId);
			return { stopped: true, usage: { totalAudioSeconds: 12 } };
		},
		...overrides,
	};
	return { calls, port };
}

function createHarness(options: { readonly port?: RealtimeAdminPort | undefined } = {}) {
	const { calls, port } = createPort();
	const audits: AuditEntry[] = [];
	const handler = createRpcHandler();
	const lifecycle = {
		realtime: "port" in options ? options.port : port,
		writeAudit: async (entry: AuditEntry) => {
			audits.push(entry);
		},
	};
	const auth = {
		async getSession(headers: Headers) {
			return headers.get("cookie") === "synthetic=admin"
				? { sessionId: "sess-1", userId: "user-1", username: "operator" }
				: undefined;
		},
	};
	const baseContext = {
		auth,
		lifecycle,
	};

	async function rpc(procedure: string, input: unknown, authenticated = true) {
		const headers = new Headers({ "content-type": "application/json" });
		if (authenticated) headers.set("cookie", "synthetic=admin");
		const context = { ...baseContext, headers } as unknown as TsukaimaApiContext;
		const { matched, response } = await handler.handle(
			new Request(`http://localhost/rpc/admin/realtime/${procedure}`, {
				body: JSON.stringify({ json: input }),
				headers,
				method: "POST",
			}),
			{ context, prefix: "/rpc" },
		);
		if (!matched || response === undefined) throw new Error("RPC route did not match");
		const body = (await response.json()) as Record<string, unknown>;
		return {
			body: "json" in body ? body.json : body,
			status: response.status,
		} as { readonly body: unknown; readonly status: number };
	}

	return { audits, calls, port, rpc };
}

describe("admin realtime RPC", () => {
	test("rejects anonymous and non-admin sessions before reaching the realtime port", async () => {
		const harness = createHarness();
		const denied = await harness.rpc(
			"createSession",
			{ conversationId: "conv-synthetic", targetId: "target-synthetic-rpc" },
			false,
		);
		expect(denied.status).toBe(401);
		expect(denied.body).toMatchObject({ code: "UNAUTHENTICATED" });
		expect(harness.calls.create).toHaveLength(0);
		expect(harness.audits).toHaveLength(0);
	});

	test("validates strict inputs before invoking the port", async () => {
		const harness = createHarness();
		const invalid = await harness.rpc("createSession", {
			conversationId: "conv-synthetic",
			unexpected: true,
		});
		expect(invalid.status).toBeGreaterThanOrEqual(400);
		expect(invalid.status).toBeLessThan(500);
		expect(harness.calls.create).toHaveLength(0);

		const badId = await harness.rpc("status", { realtimeSessionId: "not-a-session" });
		expect(badId.status).toBeGreaterThanOrEqual(400);
		expect(badId.status).toBeLessThan(500);
	});

	test("delegates every realtime procedure and strips session usage from stopSession", async () => {
		const harness = createHarness();
		const created = await harness.rpc("createSession", {
			conversationId: "conv-synthetic",
			targetId: "target-synthetic-rpc",
			transport: "webrtc",
		});
		expect(created.status).toBe(200);
		expect(created.body).toMatchObject({
			controlWsPath: CONTROL_WS_PATH,
			realtimeSessionId: SESSION_ID,
		});
		expect(harness.calls.create.at(-1)?.caller).toEqual({
			isAdmin: true,
			operatorId: "admin:operator",
		});

		const listed = await harness.rpc("list", {});
		expect(listed.status).toBe(200);
		expect(listed.body).toEqual([SUMMARY]);

		const status = await harness.rpc("status", { realtimeSessionId: SESSION_ID });
		expect(status.body).toEqual(SUMMARY);
		const missing = await harness.rpc("status", {
			realtimeSessionId: "rtc_ffffffffffffffffffffffff",
		});
		expect(missing.body).toBeNull();

		const refreshed = await harness.rpc("refreshToken", { realtimeSessionId: SESSION_ID });
		expect(refreshed.body).toMatchObject({ authToken: "auth_tokens/refreshed" });
		expect(harness.calls.refresh).toEqual([SESSION_ID]);

		const invoked = await harness.rpc("invokeTool", {
			call: { arguments: { resetZoom: true }, toolName: "realtime_device_inspect" },
			fence: {
				callId: "call-synthetic",
				clientBargeInDetected: false,
				clientSpeechEpochAtCall: 0,
				clientSpeechEpochNow: 0,
			},
			realtimeSessionId: SESSION_ID,
		});
		expect(invoked.body).toEqual({ isError: false, result: { ok: true } });
		expect(harness.calls.invoke).toHaveLength(1);

		const resolved = await harness.rpc("resolveApproval", {
			approvalId: "approval-synthetic",
			decision: "deny",
		});
		expect(resolved.body).toEqual({
			isError: true,
			result: { aborted: true, code: "APPROVAL_DENIED" },
		});
		expect(harness.calls.resolve).toHaveLength(1);

		const stopped = await harness.rpc("stopSession", { realtimeSessionId: SESSION_ID });
		expect(stopped.status).toBe(200);
		expect(stopped.body).toEqual({ stopped: true });
		expect(harness.calls.stop).toEqual([SESSION_ID]);
	});

	test("audits every privileged realtime action and leaves read-only status/list unaudited", async () => {
		const { audits, rpc } = createHarness();
		await rpc("createSession", { conversationId: "conv-audit", transport: "webrtc" });
		await rpc("refreshToken", { realtimeSessionId: SESSION_ID });
		await rpc("invokeTool", {
			call: { arguments: {}, toolName: "realtime_device_inspect" },
			fence: {
				callId: "call-audit",
				clientBargeInDetected: false,
				clientSpeechEpochAtCall: 0,
				clientSpeechEpochNow: 0,
			},
			realtimeSessionId: SESSION_ID,
		});
		await rpc("resolveApproval", { approvalId: "approval-audit", decision: "approve" });
		await rpc("stopSession", { realtimeSessionId: SESSION_ID });
		await rpc("list", {});
		await rpc("status", { realtimeSessionId: SESSION_ID });

		const paths = audits.map(
			(entry) => (entry.payload as { readonly path?: string } | undefined)?.path,
		);
		expect(paths).toEqual([
			"admin/realtime/createSession",
			"admin/realtime/refreshToken",
			"admin/realtime/invokeTool",
			"admin/realtime/resolveApproval",
			"admin/realtime/stopSession",
		]);
		expect(
			audits.every(
				(entry) =>
					entry.action === "admin.rpc" &&
					entry.actorId === "admin:operator" &&
					entry.result === "ok",
			),
		).toBe(true);
	});

	test("maps realtime session failures to stable errors without leaking internals", async () => {
		const codes: RealtimeSessionErrorCode[] = [
			"SESSION_NOT_FOUND",
			"TARGET_UNAVAILABLE",
			"TOKEN_RATE_LIMITED",
			"MAX_CONCURRENT_SESSIONS",
			"MODEL_UNAVAILABLE",
		];
		const expected: Record<RealtimeSessionErrorCode, number> = {
			INTERACTION_CREATE_FAILED: 502,
			MAX_CONCURRENT_SESSIONS: 409,
			MODEL_UNAVAILABLE: 502,
			SESSION_EXPIRED: 400,
			SESSION_INVALID: 400,
			SESSION_NOT_FOUND: 404,
			TARGET_UNAVAILABLE: 400,
			TOKEN_MINT_FAILED: 502,
			TOKEN_RATE_LIMITED: 429,
		};

		for (const code of codes) {
			const harness = createHarness({
				port: createPort({
					async createSession() {
						throw new RealtimeSessionError(code, "internal provider-secret-detail");
					},
				}).port,
			});
			const response = await harness.rpc("createSession", {
				conversationId: "conv-error",
				transport: "webrtc",
			});
			expect(response.status).toBe(expected[code]);
			expect(JSON.stringify(response.body)).not.toContain("provider-secret-detail");
			expect(harness.audits.at(-1)?.result).toBe("failed");
		}
	});

	test("fails closed with 503 when the realtime runtime is not mounted", async () => {
		const harness = createHarness({ port: undefined });
		const response = await harness.rpc("list", {});
		expect(response.status).toBe(503);
		expect(response.body).toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});
});
