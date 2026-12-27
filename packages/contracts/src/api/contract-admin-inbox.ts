import { oc } from "@orpc/contract";
import { inboxListInputSchema, inboxListOutputSchema } from "../inbox.ts";

export const adminInboxContract = {
	list: oc.input(inboxListInputSchema).output(inboxListOutputSchema),
};
