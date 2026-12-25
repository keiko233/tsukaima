import { delimiter, join } from "node:path";

/**
 * Curated environment for admin commands: locale, zone, home, and a PATH that reaches image
 * and per-user tooling. Arbitrary host environment (API keys, tokens, credentials) never
 * crosses into a spawned command.
 */
export function buildAdminCommandEnv(
	env: Readonly<Record<string, string | undefined>> = process.env,
	dataDir?: string,
): Record<string, string> {
	const home = env.HOME;
	const rawDataDir = dataDir?.trim() || env.TSUKAIMA_DATA_DIR?.trim();
	const resolvedDataDir =
		rawDataDir !== undefined && rawDataDir.length > 0 ? rawDataDir : undefined;
	const mcpBinDir = resolvedDataDir === undefined ? undefined : join(resolvedDataDir, "mcp", "bin");
	const pathEntries = new Set<string>();
	if (mcpBinDir !== undefined) pathEntries.add(mcpBinDir);
	pathEntries.add("/usr/local/bin");
	if (home !== undefined && home.length > 0) pathEntries.add(join(home, ".local/bin"));
	for (const entry of (env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(delimiter)) {
		if (entry.length > 0) pathEntries.add(entry);
	}
	return {
		LANG: env.LANG ?? "C.UTF-8",
		PATH: [...pathEntries].join(delimiter),
		TZ: env.TZ ?? "UTC",
		...(home === undefined || home.length === 0 ? {} : { HOME: home }),
		...(resolvedDataDir === undefined
			? {}
			: {
					TSUKAIMA_DATA_DIR: resolvedDataDir,
					UV_TOOL_BIN_DIR: env.UV_TOOL_BIN_DIR?.trim() || mcpBinDir!,
					UV_TOOL_DIR: env.UV_TOOL_DIR?.trim() || join(resolvedDataDir, "mcp", "uv-tools"),
				}),
	};
}
