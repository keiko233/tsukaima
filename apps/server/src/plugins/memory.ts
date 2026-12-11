import { pluginManifestSchema, type TsukaimaPlugin } from "@tsukaima/sdk";
import { forgetTool, recallTool, saveTool, updateTool } from "./memory/legacy-tools.ts";
import { toolsLogger } from "./memory/tool-guard.ts";
import { grepTool, patchTool, readTool, treeTool } from "./memory/vfs-tools.ts";

/**
 * Built-in memory tools: both legacy flat record tools (`memory_*`) and Scoped Memory VFS
 * file-native Markdown tools (`mem_tree`, `mem_read`, `mem_grep`, `mem_patch`). Every call
 * resolves conversation policy first so workspace isolation, `memoryEnabled`,
 * `sharedMemoryWriteEnabled`, and per-conversation tool allowlists are strictly enforced.
 */
export const memoryPlugin: TsukaimaPlugin = {
	manifest: pluginManifestSchema.parse({
		apiVersion: "1",
		kind: "builtin",
		name: "memory",
		permissions: ["memory.read", "memory.write"],
		version: "0.2.0",
	}),
	setup(context) {
		const log = toolsLogger(context);
		const tools = [
			recallTool(context, log),
			saveTool(context, log),
			updateTool(context, log),
			forgetTool(context, log),
			treeTool(context, log),
			readTool(context, log),
			grepTool(context, log),
			patchTool(context, log),
		];
		for (const tool of tools) {
			context.tools.register(tool);
		}
		context.logger.info("memory plugin ready", {
			count: tools.length,
			tools: tools.map((tool) => tool.name),
		});
	},
};
