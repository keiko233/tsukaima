import { ORPCError } from "@orpc/server";
import { updateUserRecord, UserNotFoundError } from "../services/user-admin.ts";
import { getUser, listUsers } from "../services/webui.ts";
import { adminBase } from "./base.ts";

export const adminUsersRouter = {
	get: adminBase.admin.users.get.handler(async ({ context, input }) =>
		getUser(context.lifecycle, input.userId),
	),
	list: adminBase.admin.users.list.handler(async ({ context }) => listUsers(context.lifecycle)),
	update: adminBase.admin.users.update.handler(async ({ context, input }) => {
		const database = context.lifecycle.domainDatabase;
		if (database === undefined) {
			throw new ORPCError("SERVICE_UNAVAILABLE", { message: "Domain database is not ready" });
		}
		const session = await context.auth.getSession(context.headers);
		let outcome: ReturnType<typeof updateUserRecord>;
		try {
			outcome = updateUserRecord(database, input);
		} catch (error) {
			if (error instanceof UserNotFoundError) {
				throw new ORPCError("NOT_FOUND", { message: error.message });
			}
			throw error;
		}
		await context.lifecycle.writeAudit({
			action: "user.update",
			...(session === undefined ? {} : { actorId: `admin:${session.username}` }),
			payload: {
				changed: outcome.changed,
				changedFields: [...outcome.changedFields],
				...(input.trustLevel === undefined
					? {}
					: {
							trustLevel: {
								from: outcome.oldTrustLevel,
								to: outcome.newTrustLevel,
							},
						}),
			},
			result: "ok",
			targetId: input.userId,
			targetKind: "user",
		});
		const detail = await getUser(context.lifecycle, input.userId);
		if (detail === null) {
			throw new ORPCError("NOT_FOUND", { message: `User not found: ${input.userId}` });
		}
		return detail;
	}),
};
