import { oc } from "@orpc/contract";
import { z } from "zod";
import { healthResponseSchema } from "../base.ts";
import {
	machineTokenCreatedSchema,
	machineTokenCreateInputSchema,
	machineTokenListInputSchema,
	machineTokenRevokeInputSchema,
	machineTokenRevokeOutputSchema,
	machineTokenSummarySchema,
} from "../machine-tokens.ts";
import { adminDomainContract } from "./contract-admin-domain.ts";
import { adminInboxContract } from "./contract-admin-inbox.ts";
import { adminMediaContract } from "./contract-admin-media.ts";
import { adminTasksContract } from "./contract-admin-tasks.ts";
import { adminRealtimeContract } from "./contract-realtime.ts";
import { adminRuntimeContract } from "./contract-admin-runtime.ts";
import { authStatusOutputSchema } from "./rpc-inputs.ts";

// ─── Contract ────────────────────────────────────────────────────────────────

export const appContract = oc.router({
	admin: {
		...adminDomainContract,
		...adminRuntimeContract,
		inbox: adminInboxContract,
		media: adminMediaContract,
		realtime: adminRealtimeContract,
		tasks: adminTasksContract,
	},
	auth: {
		machineTokens: {
			create: oc
				.input(machineTokenCreateInputSchema)
				.output(machineTokenCreatedSchema)
				.meta({ audit: true }),
			list: oc.input(machineTokenListInputSchema).output(z.array(machineTokenSummarySchema)),
			revoke: oc
				.input(machineTokenRevokeInputSchema)
				.output(machineTokenRevokeOutputSchema)
				.meta({ audit: true }),
		},
		status: oc.output(authStatusOutputSchema),
	},
	health: {
		status: oc.output(healthResponseSchema),
	},
});

export type AppContract = typeof appContract;
