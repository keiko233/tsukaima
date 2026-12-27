import { z } from "zod";
import { conversationPolicyPatchSchema, conversationPolicySchema } from "../policy.ts";
import { personaVoiceBindingSchema } from "../speech.ts";

// ─── Conversation policy and personas ───────────────────────────────────────

export const policyRevisionSchema = z.object({
	conversationId: z.string().nullable(),
	createdAt: z.string(),
	id: z.string(),
	isActive: z.boolean(),
	policy: conversationPolicySchema,
	scope: z.enum(["global", "conversation"]),
	updatedAt: z.string(),
});
export type PolicyRevision = z.infer<typeof policyRevisionSchema>;

export const policyOverriddenConversationSchema = z.object({
	conversationId: z.string(),
	title: z.string(),
});
export type PolicyOverriddenConversation = z.infer<typeof policyOverriddenConversationSchema>;

export const conversationPolicyViewSchema = z.object({
	conversation: policyRevisionSchema.nullable(),
	global: policyRevisionSchema.nullable(),
	overridden: z.array(policyOverriddenConversationSchema),
	policy: conversationPolicySchema,
	source: z.object({
		conversationId: z.string().nullable(),
		revisionId: z.string().nullable(),
		scope: z.enum(["global", "conversation", "default"]),
		version: z.number().int(),
	}),
});
export type ConversationPolicyView = z.infer<typeof conversationPolicyViewSchema>;

export const policyGetInputSchema = z
	.object({
		chatObjectId: z.string().min(1).optional(),
		conversationId: z.string().min(1).optional(),
	})
	.strict()
	.optional();

export const policyUpdateInputSchema = z
	.object({
		conversationId: z.string().min(1).optional(),
		policy: conversationPolicyPatchSchema,
		scope: z.enum(["global", "conversation"]),
	})
	.strict();

export const policyHistoryInputSchema = z
	.object({
		conversationId: z.string().min(1).optional(),
		scope: z.enum(["global", "conversation"]),
	})
	.strict();

/** Save the patch as the global default and replace every conversation policy with it. */
export const policyOverrideAllInputSchema = z
	.object({
		policy: conversationPolicyPatchSchema,
	})
	.strict();

export const policyOverrideAllOutputSchema = z.object({
	updated: z.number().int().nonnegative(),
	view: conversationPolicyViewSchema,
});
export type PolicyOverrideAllOutput = z.infer<typeof policyOverrideAllOutputSchema>;

export const policyResetInputSchema = z
	.object({
		conversationId: z.string().trim().min(1),
	})
	.strict();

export const policyResetOutputSchema = z.object({
	ok: z.literal(true),
});
export type PolicyResetOutput = z.infer<typeof policyResetOutputSchema>;

export const personaSummarySchema = z.object({
	createdAt: z.string(),
	id: z.string(),
	isActive: z.boolean(),
	name: z.string(),
	prompt: z.string(),
	selfAliases: z.array(z.string()),
	summary: z.string(),
	voice: personaVoiceBindingSchema.optional(),
});
export type PersonaSummary = z.infer<typeof personaSummarySchema>;

export const promptTextSchema = z.string().max(20_000);
export const promptKeySchema = z.enum([
	"chat-system",
	"chat-compaction",
	"coding-system",
	"workspace-task",
	"sidechat",
	"memory-extraction",
]);
export type PromptKey = z.infer<typeof promptKeySchema>;
export const promptViewSchema = z.object({
	defaultText: z.string(),
	key: promptKeySchema,
	override: z.string().nullable(),
});
export const promptUpdateSchema = z
	.object({
		expectedOverride: z.string().nullable(),
		key: promptKeySchema,
		override: promptTextSchema.nullable(),
	})
	.strict();
export const personaPromptUpdateSchema = z
	.object({
		id: z.string().min(1),
		prompt: promptTextSchema.trim().min(1),
	})
	.strict();

export const personaUpsertInputSchema = z
	.object({
		id: z.string().min(1).optional(),
		isActive: z.boolean().optional(),
		name: z.string().trim().min(1).max(120),
		prompt: z.string().trim().min(1).max(20_000),
		selfAliases: z.array(z.string().trim().min(1)).max(50).optional(),
		summary: z.string().trim().min(1).max(1_000),
		voice: personaVoiceBindingSchema.nullable().optional(),
	})
	.strict();

export const personaBindInputSchema = z
	.object({
		chatKind: z.enum(["private", "group"]).optional(),
		chatObjectId: z.string().min(1).optional(),
		conversationId: z.string().min(1).optional(),
		personaId: z.string().min(1),
		scope: z.enum(["global", "chat-kind", "chat-object", "conversation"]),
	})
	.strict();

export const personaUnbindInputSchema = z
	.object({
		chatKind: z.enum(["private", "group"]).optional(),
		chatObjectId: z.string().trim().min(1).optional(),
		conversationId: z.string().trim().min(1).optional(),
		scope: z.enum(["global", "chat-kind", "chat-object", "conversation"]),
	})
	.strict()
	.superRefine((input, ctx) => {
		if (input.scope === "chat-kind" && input.chatKind === undefined) {
			ctx.addIssue({
				code: "custom",
				message: "chatKind is required for a chat-kind unbind",
				path: ["chatKind"],
			});
		}
		if (input.scope === "chat-object" && input.chatObjectId === undefined) {
			ctx.addIssue({
				code: "custom",
				message: "chatObjectId is required for a chat-object unbind",
				path: ["chatObjectId"],
			});
		}
		if (input.scope === "conversation" && input.conversationId === undefined) {
			ctx.addIssue({
				code: "custom",
				message: "conversationId is required for a conversation unbind",
				path: ["conversationId"],
			});
		}
	});

export const personaUnbindOutputSchema = z.object({
	ok: z.literal(true),
});
export type PersonaUnbindOutput = z.infer<typeof personaUnbindOutputSchema>;

export const personaBindingSchema = z.object({
	chatKind: z.enum(["private", "group"]).nullable(),
	chatObjectId: z.string().nullable(),
	conversationId: z.string().nullable(),
	createdAt: z.string(),
	id: z.string(),
	isActive: z.boolean(),
	isGlobal: z.boolean(),
	personaId: z.string(),
});
export type PersonaBinding = z.infer<typeof personaBindingSchema>;
