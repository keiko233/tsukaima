import { z } from "zod";

export const chatKindSchema = z.enum([
	"private",
	"group",
	"webui",
	"workspace",
	"goal",
	"task",
	"plugin",
]);

export const createLocalChatOutputSchema = z.object({
	chatId: z.string(),
	sessionId: z.string(),
});

export const liveEventTimestampSchema = z.object({
	timestamp: z.string().min(1),
});
