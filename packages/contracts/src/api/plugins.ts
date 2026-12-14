import { z } from "zod";

// ─── Plugins ─────────────────────────────────────────────────────────────────

export const pluginStatusLevelSchema = z.enum(["ok", "warning", "error", "unknown"]);
export type PluginStatusLevel = z.infer<typeof pluginStatusLevelSchema>;

const pluginStatusScalarSchema = z.union([z.string().max(2048), z.number(), z.boolean()]);

export const pluginStatusInputSchema = z.object({
	level: pluginStatusLevelSchema,
	code: z.string().max(256).optional(),
	summary: z.string().max(2048).optional(),
	message: z.string().max(8192).optional(),
	progress: z
		.object({
			current: z.number().nonnegative(),
			total: z.number().positive().optional(),
			label: z.string().max(512).optional(),
		})
		.optional(),
	metrics: z.record(z.string().max(128), pluginStatusScalarSchema).optional(),
	details: z
		.record(z.string().max(128), z.union([z.string().max(2048), z.number(), z.boolean(), z.null()]))
		.optional(),
	staleAfterMs: z.number().int().positive().max(86_400_000).optional(),
});
export type PluginStatusInput = z.infer<typeof pluginStatusInputSchema>;

export const pluginStatusSnapshotSchema = pluginStatusInputSchema.extend({
	updatedAt: z.string().min(1),
});
export type PluginStatusSnapshot = z.infer<typeof pluginStatusSnapshotSchema>;

function isSameStatusScalarRecord(
	left: Readonly<Record<string, string | number | boolean | null>> | undefined,
	right: Readonly<Record<string, string | number | boolean | null>> | undefined,
): boolean {
	if (left === right) return true;
	if (left === undefined || right === undefined) return false;
	const leftKeys = Object.keys(left);
	const rightKeys = Object.keys(right);
	if (leftKeys.length !== rightKeys.length) return false;
	for (const key of leftKeys) {
		if (!Object.hasOwn(right, key) || !Object.is(left[key], right[key])) {
			return false;
		}
	}
	return true;
}

function isSameStatusProgress(
	left: PluginStatusInput["progress"],
	right: PluginStatusInput["progress"],
): boolean {
	if (left === right) return true;
	if (left === undefined || right === undefined) return false;
	return (
		Object.is(left.current, right.current) &&
		Object.is(left.total, right.total) &&
		left.label === right.label
	);
}

/**
 * Compares two plugin status payloads semantically while ignoring `updatedAt`.
 */
export function isSamePluginStatusSemantic(
	leftInput: PluginStatusInput | PluginStatusSnapshot | null | undefined,
	rightInput: PluginStatusInput | PluginStatusSnapshot | null | undefined,
): boolean {
	const left = leftInput ?? null;
	const right = rightInput ?? null;
	if (left === right) return true;
	if (left === null || right === null) return false;
	return (
		left.level === right.level &&
		left.code === right.code &&
		left.summary === right.summary &&
		left.message === right.message &&
		Object.is(left.staleAfterMs, right.staleAfterMs) &&
		isSameStatusProgress(left.progress, right.progress) &&
		isSameStatusScalarRecord(left.metrics, right.metrics) &&
		isSameStatusScalarRecord(left.details, right.details)
	);
}

export const pluginUiDefinitionSchema = z.object({
	component: z.string(),
	data: z.record(z.string(), z.unknown()),
	i18nKeys: z.array(z.string()).readonly().optional(),
	id: z.string(),
	kind: z.enum(["panel", "conversation-action", "message-card", "settings-form", "approval-card"]),
	requiredPermissions: z.array(z.string()).readonly().optional(),
	schema: z.record(z.string(), z.unknown()).optional(),
	slot: z
		.enum(["panel", "conversation-action", "message-card", "settings-form", "approval-card"])
		.optional(),
	title: z.string(),
	version: z.string().optional(),
});
export type PluginUiDefinitionRow = z.infer<typeof pluginUiDefinitionSchema>;

export const pluginLifecycleStateSchema = z.object({
	failureCount: z.number().int().nonnegative(),
	quarantinedAt: z.string().nullable(),
	quarantineReason: z.string().nullable(),
	retainData: z.boolean(),
});
export type PluginLifecycleState = z.infer<typeof pluginLifecycleStateSchema>;

export const pluginRowSchema = z.object({
	apiVersion: z.string(),
	config: z.record(z.string(), z.unknown()),
	configSchema: z.record(z.string(), z.unknown()).optional(),
	enabled: z.number().int(),
	id: z.string(),
	kind: z.enum(["builtin", "first-party", "third-party"]),
	lifecycle: pluginLifecycleStateSchema.optional(),
	modelProviders: z.array(z.string()).readonly(),
	name: z.string(),
	permissions: z.array(z.string()).readonly(),
	runMode: z.enum(["host", "worker"]),
	rpcMethods: z.array(z.string()).readonly(),
	secretKeys: z.array(z.string()).readonly(),
	secretsSet: z.array(z.string()).readonly(),
	status: pluginStatusSnapshotSchema.nullable(),
	tools: z.array(z.string()).readonly(),
	ui: z.array(pluginUiDefinitionSchema).readonly(),
	version: z.string(),
});
export type PluginRow = z.infer<typeof pluginRowSchema>;

export const pluginConfigUpdateInputSchema = z.object({
	config: z.record(z.string(), z.unknown()),
	pluginId: z.string().min(1),
});

export const pluginEnabledUpdateInputSchema = z.object({
	enabled: z.boolean(),
	pluginId: z.string().min(1),
});

export const pluginRpcInputSchema = z.object({
	input: z.unknown().optional(),
	method: z.string().min(1),
	pluginId: z.string().min(1).optional(),
});

export const pluginManifestInputSchema = z.record(z.string(), z.unknown());

export const pluginInstallInputSchema = z.object({
	config: z.record(z.string(), z.unknown()).optional(),
	enabled: z.boolean().optional(),
	grantedPermissions: z.array(z.string()).optional(),
	manifest: pluginManifestInputSchema,
	runMode: z.enum(["host", "worker"]).optional(),
});

export const pluginUpgradeInputSchema = z.object({
	config: z.record(z.string(), z.unknown()).optional(),
	grantedPermissions: z.array(z.string()).optional(),
	manifest: pluginManifestInputSchema,
	pluginId: z.string().min(1),
});

export const pluginDowngradeInputSchema = z.object({
	manifest: pluginManifestInputSchema,
	pluginId: z.string().min(1),
});

export const pluginLifecycleInputSchema = z.object({
	pluginId: z.string().min(1),
});

export const pluginUninstallInputSchema = z.object({
	pluginId: z.string().min(1),
	retainData: z.boolean().optional(),
});
