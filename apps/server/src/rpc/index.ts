import { apiBase } from "./base.ts";
import { authRouter } from "./auth.ts";
import { healthRouter } from "./health.ts";
import { adminRouter } from "./admin.ts";
import { adminRealtimeRouter } from "./realtime.ts";

export const appRouter = apiBase.router({
	admin: { ...adminRouter, realtime: adminRealtimeRouter },
	auth: authRouter,
	health: healthRouter,
});
