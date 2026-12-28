import { apiBase } from "./base.ts";
import { authRouter } from "./auth.ts";
import { healthRouter } from "./health.ts";
import { adminRouter } from "./admin.ts";
import { adminInboxRouter } from "./inbox.ts";
import { adminMediaRouter } from "./media.ts";
import { adminPersonasRouter } from "./personas.ts";
import { adminPoliciesRouter } from "./policies.ts";
import { adminRealtimeRouter } from "./realtime.ts";
import { adminTasksRouter } from "./tasks.ts";
import { adminUsersRouter } from "./users.ts";

export const appRouter = apiBase.router({
	admin: {
		...adminRouter,
		inbox: adminInboxRouter,
		media: adminMediaRouter,
		personas: adminPersonasRouter,
		policies: adminPoliciesRouter,
		realtime: adminRealtimeRouter,
		tasks: adminTasksRouter,
		users: adminUsersRouter,
	},
	auth: authRouter,
	health: healthRouter,
});
