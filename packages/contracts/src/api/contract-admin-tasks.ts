import { oc } from "@orpc/contract";
import { z } from "zod";
import {
	agentTaskCancelInputSchema,
	agentTaskEventSchema,
	agentTaskEventsInputSchema,
	agentTaskIdInputSchema,
	agentTaskListInputSchema,
	agentTaskListOutputSchema,
	agentTaskOutputInputSchema,
	agentTaskOutputPageSchema,
	agentTaskRecordSchema,
	agentTaskRetryInputSchema,
	agentTaskSupplyInputSchema,
} from "../agent-tasks.ts";

export const adminTasksContract = {
	cancel: oc.input(agentTaskCancelInputSchema).output(agentTaskRecordSchema).meta({ audit: true }),
	events: oc.input(agentTaskEventsInputSchema).output(z.array(agentTaskEventSchema)),
	get: oc.input(agentTaskIdInputSchema).output(agentTaskRecordSchema.nullable()),
	list: oc.input(agentTaskListInputSchema).output(agentTaskListOutputSchema),
	output: oc.input(agentTaskOutputInputSchema).output(agentTaskOutputPageSchema),
	retry: oc.input(agentTaskRetryInputSchema).output(agentTaskRecordSchema).meta({ audit: true }),
	supplyInput: oc
		.input(agentTaskSupplyInputSchema)
		.output(agentTaskRecordSchema)
		.meta({ audit: true }),
};
