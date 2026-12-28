import { z } from "zod";

export const sessionQueueDeliverySchema = z.enum(["queue", "steer"]);
export type SessionQueueDelivery = z.infer<typeof sessionQueueDeliverySchema>;

export const sessionQueueItemSchema = z.object({
	createdAt: z.string(),
	delivery: sessionQueueDeliverySchema,
	id: z.string().min(1),
	text: z.string(),
});
export type SessionQueueItem = z.infer<typeof sessionQueueItemSchema>;

export const sessionQueueListInputSchema = z.object({
	sessionId: z.string().min(1),
});

export const sessionQueueListOutputSchema = z.object({
	available: z.boolean(),
	items: z.array(sessionQueueItemSchema),
});
export type SessionQueueListOutput = z.infer<typeof sessionQueueListOutputSchema>;

export const sessionQueueActionInputSchema = z.object({
	id: z.string().min(1),
	sessionId: z.string().min(1),
});

export const sessionQueueCancelOutputSchema = z.object({
	ok: z.boolean(),
	status: z.enum(["cancelled", "already_started", "not_found", "unsupported"]),
});
export type SessionQueueCancelOutput = z.infer<typeof sessionQueueCancelOutputSchema>;

export const sessionQueuePromoteOutputSchema = z.object({
	ok: z.boolean(),
	status: z.enum(["promoted", "already_started", "not_found", "unsupported"]),
});
export type SessionQueuePromoteOutput = z.infer<typeof sessionQueuePromoteOutputSchema>;
