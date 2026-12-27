import { adminBase } from "./base.ts";
import { updatePrompt } from "./admin-prompt-helpers.ts";

export const adminPersonasRouter = {
	bindPersona: adminBase.admin.personas.bindPersona.handler(async ({ context, input }) => {
		const binding = await context.lifecycle.conversationPolicy.bindPersona({
			personaId: input.personaId,
			scope: input.scope,
			...(input.chatKind === undefined ? {} : { chatKind: input.chatKind }),
			...(input.chatObjectId === undefined ? {} : { chatObjectId: input.chatObjectId }),
			...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
		});
		await context.lifecycle.writeAudit({
			action: "persona.bind",
			payload: { scope: input.scope },
			result: "ok",
			targetId: binding.id,
			targetKind: "persona-binding",
		});
		return binding;
	}),
	bindings: adminBase.admin.personas.bindings.handler(async ({ context }) =>
		context.lifecycle.conversationPolicy.listBindings(),
	),
	list: adminBase.admin.personas.list.handler(async ({ context }) =>
		context.lifecycle.conversationPolicy.listPersonas(),
	),
	unbind: adminBase.admin.personas.unbind.handler(async ({ context, input }) => {
		const session = await context.auth.getSession(context.headers);
		const result = await context.lifecycle.conversationPolicy.unbindPersona(input);
		const targetId =
			result.deactivatedIds[0] ??
			input.conversationId ??
			input.chatObjectId ??
			input.chatKind ??
			"global";
		await context.lifecycle.writeAudit({
			action: "persona.unbind",
			...(session === undefined ? {} : { actorId: `admin:${session.username}` }),
			payload: {
				deactivated: result.deactivatedIds.length,
				scope: input.scope,
				...(input.chatKind === undefined ? {} : { chatKind: input.chatKind }),
				...(input.chatObjectId === undefined ? {} : { chatObjectId: input.chatObjectId }),
				...(input.conversationId === undefined ? {} : { conversationId: input.conversationId }),
			},
			result: "ok",
			targetId,
			targetKind: "persona-binding",
		});
		return { ok: true as const };
	}),
	updatePrompt: adminBase.admin.personas.updatePrompt.handler(({ context, input }) =>
		updatePrompt(async () => {
			const persona = context.lifecycle.conversationPolicy.updatePersonaPrompt(input, "user");
			await context.lifecycle.prompts.auditPersona(persona, "user");
			return persona;
		}),
	),
	upsert: adminBase.admin.personas.upsert.handler(async ({ context, input }) => {
		const persona = await context.lifecycle.conversationPolicy.upsertPersona(input);
		await context.lifecycle.writeAudit({
			action: "persona.upsert",
			payload: { isActive: persona.isActive },
			result: "ok",
			targetId: persona.id,
			targetKind: "persona",
		});
		return persona;
	}),
};
