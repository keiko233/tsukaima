import { acpPlugin } from "@tsukaima-plugin/acp";
import { deviceControlPlugin } from "@tsukaima-plugin/device-control";
import { imageGenerationPlugin } from "@tsukaima-plugin/image-generation";
import { mcpPlugin } from "@tsukaima-plugin/mcp";
import { mediaUnderstandingPlugin } from "@tsukaima-plugin/media-understanding";
import { oneBotNapCatPlugin } from "@tsukaima-plugin/onebot-napcat";
import { proactiveSchedulerPlugin } from "@tsukaima-plugin/proactive-scheduler";
import { skillsPlugin } from "@tsukaima-plugin/skills";
import { speechGenerationPlugin } from "@tsukaima-plugin/speech-generation";
import { stickerMemePlugin } from "@tsukaima-plugin/sticker-meme";
import { videoGenerationPlugin } from "@tsukaima-plugin/video-generation";
import type { TsukaimaPlugin } from "@tsukaima/sdk";
import { memoryPlugin } from "./memory.ts";
import { chatHistoryPlugin } from "./chat-history.ts";

/**
 * Composition root for built-in plugins. This is the only server file that imports plugin
 * packages, so the app core depends on one place instead of scattered plugin code.
 */
export const builtinPlugins: readonly TsukaimaPlugin[] = [
	acpPlugin,
	oneBotNapCatPlugin,
	chatHistoryPlugin,
	memoryPlugin,
	proactiveSchedulerPlugin,
	stickerMemePlugin,
	mcpPlugin,
	skillsPlugin,
	imageGenerationPlugin,
	videoGenerationPlugin,
	mediaUnderstandingPlugin,
	deviceControlPlugin,
	speechGenerationPlugin,
];
