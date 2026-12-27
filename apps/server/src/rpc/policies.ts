import { ORPCError } from "@orpc/server";
import { PolicyConversationNotFoundError } from "../services/policy-overrides.ts";
import { adminBase } from "./base.ts";

export const adminPoliciesRouter = {
	get: adminBase.admin.policies.get.handler(async ({ context, input }) =>
		context.lifecycle.conversationPolicy.view({
			...(input?.chatObjectId === undefined ? {} : { chatObjectId: input.chatObjectId }),
			...(input?.conversationId === undefined ? {} : { conversationId: input.conversationId }),
		}),
	),
	history: adminBase.admin.policies.history.handler(async ({ context, input }) =>
		context.lifecycle.conversationPolicy.history({
			...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
			scope: input.scope,
		}),
	),
	overrideAll: adminBase.admin.policies.overrideAll.handler(async ({ context, input }) => {
		const result = await context.lifecycle.conversationPolicy.overrideAll({
			policy: input.policy,
		});
		await context.lifecycle.writeAudit({
			action: "policy.override-all",
			payload: {
				updated: result.updated,
				version: result.view.policy.version,
			},
			result: "ok",
			...(result.view.source.revisionId === null
				? {}
				: { targetId: result.view.source.revisionId }),
			targetKind: "policy",
		});
		return result;
	}),
	reset: adminBase.admin.policies.reset.handler(async ({ context, input }) => {
		const session = await context.auth.getSession(context.headers);
		let result: { hadOverride: boolean; ok: true };
		try {
			result = await context.lifecycle.conversationPolicy.reset(input.conversationId);
		} catch (error) {
			if (error instanceof PolicyConversationNotFoundError) {
				throw new ORPCError("NOT_FOUND", { message: error.message });
			}
			throw error;
		}
		await context.lifecycle.writeAudit({
			action: "policy.reset",
			...(session === undefined ? {} : { actorId: `admin:${session.username}` }),
			payload: {
				conversationId: input.conversationId,
				hadOverride: result.hadOverride,
			},
			result: "ok",
			targetId: input.conversationId,
			targetKind: "policy",
		});
		return { ok: true as const };
	}),
	update: adminBase.admin.policies.update.handler(async ({ context, input }) => {
		const view = await context.lifecycle.conversationPolicy.update({
			...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
			policy: input.policy,
			scope: input.scope,
		});
		await context.lifecycle.writeAudit({
			action: "policy.update",
			payload: {
				conversationId: input.conversationId,
				scope: input.scope,
				version: view.policy.version,
			},
			result: "ok",
			...(view.source.revisionId === null ? {} : { targetId: view.source.revisionId }),
			targetKind: "policy",
		});
		return view;
	}),
};
