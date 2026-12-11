import { adminBase, apiBase } from "./base.ts";

/**
 * Small status surface for API clients and the WebUI's "not configured" state, plus admin-gated
 * management of scoped Better Auth machine tokens (`auth_machine_tokens`) for headless daemons.
 * Login, logout, session refresh, and cookie handling are served by Better Auth at `/api/auth/*`.
 */
export const authRouter = {
	machineTokens: {
		create: adminBase.auth.machineTokens.create.handler(async ({ context, input }) => {
			const session = await context.auth.getSession(context.headers);
			return await context.auth.machineTokens.create(
				input,
				session === undefined
					? {}
					: { actorId: `admin:${session.username}`, userId: session.userId },
			);
		}),
		list: adminBase.auth.machineTokens.list.handler(async ({ context, input }) =>
			Array.from(await context.auth.machineTokens.list(input)),
		),
		revoke: adminBase.auth.machineTokens.revoke.handler(async ({ context, input }) => {
			const session = await context.auth.getSession(context.headers);
			const revoked = await context.auth.machineTokens.revoke(
				input.id,
				session === undefined ? {} : { actorId: `admin:${session.username}` },
			);
			return { revoked };
		}),
	},
	status: apiBase.auth.status.handler(({ context }) => context.auth.status(context.headers)),
};
