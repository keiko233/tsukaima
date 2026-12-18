import { ORPCError } from "@orpc/server";
import type { RealtimeToolInvokeOutput } from "@tsukaima/contracts";
import {
	RealtimeSessionError,
	type RealtimeSessionErrorCode,
} from "../services/realtime/realtime-session-manager.ts";
import type {
	RealtimeAdminCaller,
	RealtimeAdminPort,
	RealtimePortFunctionResult,
} from "../services/realtime/realtime-runtime-port.ts";
import { adminBase, type TsukaimaApiContext } from "./base.ts";

const ERROR_RESPONSES: Record<
	RealtimeSessionErrorCode,
	{
		readonly code: "BAD_GATEWAY" | "BAD_REQUEST" | "CONFLICT" | "NOT_FOUND" | "TOO_MANY_REQUESTS";
		readonly message: string;
		readonly status: number;
	}
> = {
	INTERACTION_CREATE_FAILED: {
		code: "BAD_GATEWAY",
		message: "Realtime session could not be created.",
		status: 502,
	},
	MAX_CONCURRENT_SESSIONS: {
		code: "CONFLICT",
		message: "The active realtime session limit has been reached.",
		status: 409,
	},
	MODEL_UNAVAILABLE: {
		code: "BAD_GATEWAY",
		message: "No realtime model is available.",
		status: 502,
	},
	SESSION_EXPIRED: {
		code: "BAD_REQUEST",
		message: "The realtime session has expired.",
		status: 400,
	},
	SESSION_INVALID: {
		code: "BAD_REQUEST",
		message: "The realtime session request is invalid.",
		status: 400,
	},
	SESSION_NOT_FOUND: {
		code: "NOT_FOUND",
		message: "Realtime session not found.",
		status: 404,
	},
	TARGET_UNAVAILABLE: {
		code: "BAD_REQUEST",
		message: "The selected device target is offline or unavailable.",
		status: 400,
	},
	TOKEN_MINT_FAILED: {
		code: "BAD_GATEWAY",
		message: "Realtime token mint failed.",
		status: 502,
	},
	TOKEN_RATE_LIMITED: {
		code: "TOO_MANY_REQUESTS",
		message: "Realtime token refresh rate limit exceeded.",
		status: 429,
	},
};

function toRecord(value: unknown): Record<string, unknown> {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return { value: value ?? null };
}

function toToolOutput(result: RealtimePortFunctionResult): RealtimeToolInvokeOutput {
	return { isError: result.isError, result: toRecord(result.result) };
}

function mapRealtimeError(error: unknown): unknown {
	if (error instanceof ORPCError) return error;
	if (error instanceof RealtimeSessionError) {
		const mapped = ERROR_RESPONSES[error.code];
		return new ORPCError(mapped.code, {
			message: mapped.message,
			status: mapped.status,
		});
	}
	return new ORPCError("INTERNAL_SERVER_ERROR", {
		message: "Realtime operation failed.",
		status: 500,
	});
}

async function withPort<T>(
	context: TsukaimaApiContext,
	operation: (port: RealtimeAdminPort) => Promise<T> | T,
): Promise<T> {
	const port = context.lifecycle.realtime;
	if (port === undefined) {
		throw new ORPCError("SERVICE_UNAVAILABLE", {
			message: "Realtime service is unavailable.",
			status: 503,
		});
	}
	try {
		return await operation(port);
	} catch (error) {
		throw mapRealtimeError(error);
	}
}

async function callerFor(context: TsukaimaApiContext): Promise<RealtimeAdminCaller> {
	const session = await context.auth.getSession(context.headers);
	if (session === undefined) {
		throw new ORPCError("UNAUTHENTICATED", {
			message: "Admin sign-in required",
			status: 401,
		});
	}
	return { isAdmin: true, operatorId: `admin:${session.username}` };
}

export function createAdminRealtimeRouter() {
	return {
		createSession: adminBase.admin.realtime.createSession.handler(async ({ context, input }) =>
			withPort(context, async (port) => port.createSession(input, await callerFor(context))),
		),
		invokeTool: adminBase.admin.realtime.invokeTool.handler(async ({ context, input }) =>
			withPort(context, async (port) => toToolOutput(await port.invokeTool(input))),
		),
		list: adminBase.admin.realtime.list.handler(async ({ context }) =>
			withPort(context, (port) => [...port.listSessions()]),
		),
		refreshToken: adminBase.admin.realtime.refreshToken.handler(async ({ context, input }) =>
			withPort(context, (port) => port.refreshToken(input.realtimeSessionId)),
		),
		resolveApproval: adminBase.admin.realtime.resolveApproval.handler(async ({ context, input }) =>
			withPort(context, async (port) => toToolOutput(await port.resolveApproval(input))),
		),
		status: adminBase.admin.realtime.status.handler(async ({ context, input }) =>
			withPort(context, (port) => port.status(input.realtimeSessionId)),
		),
		stopSession: adminBase.admin.realtime.stopSession.handler(async ({ context, input }) =>
			withPort(context, async (port) => {
				const result = await port.stopSession(input.realtimeSessionId);
				return { stopped: result.stopped };
			}),
		),
	};
}

export const adminRealtimeRouter = createAdminRealtimeRouter();
