import { oc } from "@orpc/contract";
import { z } from "zod";
import {
	goalActionInputSchema,
	goalCreateInputSchema,
	goalEventSchema,
	goalEventsInputSchema,
	goalListInputSchema,
	goalRecordSchema,
	goalSendInputSchema,
	goalStartResultSchema,
} from "../goals.ts";

export const adminGoalsContract = {
	create: oc.input(goalCreateInputSchema).output(goalStartResultSchema).meta({ audit: true }),
	events: oc.input(goalEventsInputSchema).output(z.array(goalEventSchema)),
	get: oc.input(z.object({ goalId: z.string().min(1) })).output(goalRecordSchema.nullable()),
	list: oc.input(goalListInputSchema).output(z.array(goalRecordSchema)),
	pause: oc.input(goalActionInputSchema).output(goalRecordSchema).meta({ audit: true }),
	resume: oc.input(goalActionInputSchema).output(goalRecordSchema).meta({ audit: true }),
	send: oc.input(goalSendInputSchema).output(goalRecordSchema).meta({ audit: true }),
	stop: oc.input(goalActionInputSchema).output(goalRecordSchema).meta({ audit: true }),
	takeover: oc.input(goalActionInputSchema).output(goalRecordSchema).meta({ audit: true }),
};
