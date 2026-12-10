import { oc } from "@orpc/contract";
import { healthResponseSchema } from "../base.ts";
import { adminDomainContract } from "./contract-admin-domain.ts";
import { adminRuntimeContract } from "./contract-admin-runtime.ts";
import { authStatusOutputSchema } from "./rpc-inputs.ts";

// ─── Contract ────────────────────────────────────────────────────────────────

export const appContract = oc.router({
	admin: {
		...adminDomainContract,
		...adminRuntimeContract,
	},
	auth: {
		status: oc.output(authStatusOutputSchema),
	},
	health: {
		status: oc.output(healthResponseSchema),
	},
});

export type AppContract = typeof appContract;
