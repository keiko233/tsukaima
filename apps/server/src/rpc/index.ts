import { apiBase } from "./base.ts";
import { authRouter } from "./auth.ts";
import { healthRouter } from "./health.ts";
import { adminRouter } from "./admin.ts";
import { adminRealtimeRouter } from "./realtime.ts";
import { adminTasksRouter } from "./tasks.ts";

export const appRouter = apiBase.router({
	admin: { ...adminRouter, realtime: adminRealtimeRouter, tasks: adminTasksRouter },
	auth: authRouter,
	health: healthRouter,
});
