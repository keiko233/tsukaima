import { pluginInstallStates, type TsukaimaDatabase } from "@tsukaima/db";
import type { PluginInstallState, PluginRegistry } from "@tsukaima/plugin-registry";
import type { PluginLogger } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";

export function adaptPluginLogger(logger: Logger, target: string): PluginLogger {
	const build = (current: Logger, currentTarget: string): PluginLogger => ({
		trace: (message, details) => current.trace(message, details),
		debug: (message, details) => current.debug(message, details),
		info: (message, details) => current.info(message, details),
		warn: (message, details) => current.warn(message, details),
		error: (message, details) => current.error(message, details),
		child: (subTarget, fields) => {
			const trimmed = subTarget.trim();
			const nextTarget = trimmed.length === 0 ? currentTarget : `${currentTarget}::${trimmed}`;
			return build(current.child(nextTarget, fields), nextTarget);
		},
	});
	return build(logger.child(target), target);
}

export async function loadPersistedPluginStates(
	database: TsukaimaDatabase | undefined,
	registry: PluginRegistry,
): Promise<readonly PluginInstallState[]> {
	if (database === undefined) return [];
	const rows = await database.select().from(pluginInstallStates);
	const states: PluginInstallState[] = [];
	for (const row of rows) {
		try {
			states.push({
				backup: row.backupJson === null ? undefined : JSON.parse(row.backupJson),
				failureCount: row.failureCount,
				installedVersion: row.installedVersion,
				kind: row.kind,
				manifest: registry.get(row.pluginId)?.manifest ?? JSON.parse(row.manifestJson),
				...(row.quarantineReason === null ? {} : { quarantineReason: row.quarantineReason }),
				...(row.quarantinedAt === null ? {} : { quarantinedAt: row.quarantinedAt }),
				retainData: row.retainData === 1,
				updatedAt: row.updatedAt,
			});
		} catch {}
	}
	return states;
}

export async function persistPluginLifecycleState(
	database: TsukaimaDatabase | undefined,
	pluginId: string,
	state: PluginInstallState | undefined,
): Promise<void> {
	if (database === undefined || state === undefined) return;
	await database
		.insert(pluginInstallStates)
		.values({
			backupJson: state.backup === undefined ? null : JSON.stringify(state.backup),
			failureCount: state.failureCount,
			installedVersion: state.installedVersion,
			kind: state.kind,
			manifestJson: JSON.stringify(state.manifest),
			pluginId,
			quarantineReason: state.quarantineReason ?? null,
			quarantinedAt: state.quarantinedAt ?? null,
			retainData: state.retainData ? 1 : 0,
			updatedAt: state.updatedAt,
		})
		.onConflictDoUpdate({
			set: {
				backupJson: state.backup === undefined ? null : JSON.stringify(state.backup),
				failureCount: state.failureCount,
				installedVersion: state.installedVersion,
				kind: state.kind,
				manifestJson: JSON.stringify(state.manifest),
				quarantineReason: state.quarantineReason ?? null,
				quarantinedAt: state.quarantinedAt ?? null,
				retainData: state.retainData ? 1 : 0,
				updatedAt: state.updatedAt,
			},
			target: pluginInstallStates.pluginId,
		});
}
