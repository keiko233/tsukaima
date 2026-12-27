import { adminBase } from "./base.ts";

export const adminInboxRouter = {
	list: adminBase.admin.inbox.list.handler(async ({ context, input }) =>
		context.lifecycle.inbox.list(input),
	),
};
