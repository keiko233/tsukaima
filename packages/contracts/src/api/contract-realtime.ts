import { oc } from "@orpc/contract";
import { z } from "zod";
import {
	liveTransportKindSchema,
	realtimeSessionCreateInputSchema,
	realtimeSessionTicketSchema,
	realtimeToolCallSchema,
	realtimeToolInvokeInputSchema,
} from "../realtime-copilot.ts";

const realtimeSessionIdSchema = z.string().regex(/^rtc_[0-9a-f]{24}$/u);

const realtimeSessionIdInputSchema = z.object({ realtimeSessionId: realtimeSessionIdSchema });

export const realtimeTokenRefreshOutputSchema = z.object({
	authToken: z.string().min(1),
	authTokenExpiresAt: z.string(),
	webrtcEndpointUrl: z.string().url().optional(),
});
export type RealtimeTokenRefreshOutput = z.infer<typeof realtimeTokenRefreshOutputSchema>;

export const realtimeStopSessionOutputSchema = z.object({ stopped: z.boolean() });
export type RealtimeStopSessionOutput = z.infer<typeof realtimeStopSessionOutputSchema>;

/** Mirrors the transport `function_result` envelope minus call identity. */
export const realtimeToolInvokeOutputSchema = z.object({
	isError: z.boolean(),
	result: z.record(z.string(), z.unknown()),
});
export type RealtimeToolInvokeOutput = z.infer<typeof realtimeToolInvokeOutputSchema>;

export const realtimeApprovalResolveInputSchema = z
	.object({
		approvalId: z.string().trim().min(1).max(128),
		decision: z.enum(["approve", "deny"]),
	})
	.strict();
export type RealtimeApprovalResolveInput = z.infer<typeof realtimeApprovalResolveInputSchema>;

export const realtimePendingApprovalSchema = z.object({
	approvalId: z.string().min(1),
	call: realtimeToolCallSchema,
	expiresAt: z.string(),
});
export type RealtimePendingApproval = z.infer<typeof realtimePendingApprovalSchema>;

export const realtimeSessionSummarySchema = z.object({
	hardDeadlineAt: z.string(),
	interactionId: z.string().min(1),
	modelId: z.string().min(1),
	pendingApproval: realtimePendingApprovalSchema.nullable(),
	providerId: z.string().min(1),
	realtimeSessionId: realtimeSessionIdSchema,
	targetId: z.string().nullable(),
	transport: liveTransportKindSchema,
});
export type RealtimeSessionSummary = z.infer<typeof realtimeSessionSummarySchema>;

export const adminRealtimeContract = {
	createSession: oc
		.input(realtimeSessionCreateInputSchema)
		.output(realtimeSessionTicketSchema)
		.meta({ audit: true }),
	invokeTool: oc
		.input(realtimeToolInvokeInputSchema)
		.output(realtimeToolInvokeOutputSchema)
		.meta({ audit: true }),
	list: oc.output(z.array(realtimeSessionSummarySchema)),
	refreshToken: oc
		.input(realtimeSessionIdInputSchema)
		.output(realtimeTokenRefreshOutputSchema)
		.meta({ audit: true }),
	resolveApproval: oc
		.input(realtimeApprovalResolveInputSchema)
		.output(realtimeToolInvokeOutputSchema)
		.meta({ audit: true }),
	status: oc.input(realtimeSessionIdInputSchema).output(realtimeSessionSummarySchema.nullable()),
	stopSession: oc
		.input(realtimeSessionIdInputSchema)
		.output(realtimeStopSessionOutputSchema)
		.meta({ audit: true }),
};
