import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { estimateTextTokens, type RawHostToolInfo } from "@tsukaima/core";
import {
	TOOL_COMPRESSION_MAX_DESCRIPTION_CHARS,
	toolCompressionSettingsPatchSchema,
	toolCompressionSettingsSchema,
	type ToolCatalogEntry,
	type ToolCompressionAlert,
	type ToolCompressionMode,
	type ToolCompressionSettings,
	type ToolCompressionSettingsPatch,
	type ToolCompressionSpawnInput,
	type ToolCompressionSpawnOutput,
	type ToolCompressionState,
	type ToolCompressionStatus,
	type ToolSourceKind,
} from "@tsukaima/contracts";
import { meta, toolCompressionOverrides, type TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import type { HookBus } from "./hook-bus.ts";
import type { PluginHost } from "./plugin-host.ts";
import type { WorkspaceService } from "./workspace.ts";

const SETTINGS_META_KEY = "tool-compression-settings";
const RUNTIME_META_KEY = "tool-compression-runtime";
const PLUGIN_TOOLS_EXTENSION_NAME = "tsukaima-plugin-tools";
const DEFAULT_TICK_INTERVAL_MS = 30_000;
const DEFAULT_HOOK_DEBOUNCE_MS = 800;
const MAX_PARAMETERS_SUMMARY_CHARS = 800;

type OverrideRow = typeof toolCompressionOverrides.$inferSelect;

interface RuntimeMetaState {
	hookEventsCount: number;
	lastCheckedAtMs: number | null;
	lastSpawnedAtMs: number | null;
	lastSpawnedSessionId: string | null;
	scheduleNextRunAtMs: number | null;
}

interface DiscoveredTool {
	readonly deferred: boolean;
	readonly modelName: string;
	readonly name: string;
	readonly originalDescription: string;
	readonly originalHash: string;
	readonly parametersSummary: string | undefined;
	readonly sourceId: string;
	readonly sourceKind: ToolSourceKind;
	readonly sourceLabel: string;
	readonly surface: "chat" | "coding" | "both" | "goal";
}

export interface ToolCompressionMcpServerInfo {
	readonly id: string;
	readonly name: string;
}

export interface ToolCompressionServiceOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly hookDebounceMs?: number;
	readonly hooks?: HookBus;
	readonly isWorkspaceRunning?: (sessionId: string) => boolean;
	readonly listMcpServers?: () =>
		| Promise<readonly ToolCompressionMcpServerInfo[]>
		| readonly ToolCompressionMcpServerInfo[];
	readonly logger: Logger;
	readonly now?: () => number;
	readonly pluginHost: Pick<PluginHost, "toolCatalog">;
	readonly rawHostTools?: () => readonly RawHostToolInfo[];
	readonly tickIntervalMs?: number;
	readonly workspace: () => Pick<WorkspaceService, "create" | "sendToWorkspace"> | undefined;
}

function defaultRuntimeMeta(): RuntimeMetaState {
	return {
		hookEventsCount: 0,
		lastCheckedAtMs: null,
		lastSpawnedAtMs: null,
		lastSpawnedSessionId: null,
		scheduleNextRunAtMs: null,
	};
}

function hashText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function estimateTokens(text: string): number {
	return text.length === 0 ? 0 : estimateTextTokens(text);
}

function summarizeParameters(parameters: unknown): string | undefined {
	if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) {
		return undefined;
	}
	const record = parameters as {
		readonly properties?: unknown;
		readonly required?: unknown;
	};
	if (typeof record.properties !== "object" || record.properties === null) {
		return undefined;
	}
	const requiredSet = new Set(
		Array.isArray(record.required)
			? record.required.filter((entry): entry is string => typeof entry === "string")
			: [],
	);
	const lines: string[] = [];
	for (const [key, value] of Object.entries(record.properties as Record<string, unknown>)) {
		const prop =
			typeof value === "object" && value !== null
				? (value as { readonly description?: unknown; readonly type?: unknown })
				: {};
		const typeLabel = typeof prop.type === "string" ? prop.type : "unknown";
		const reqMarker = requiredSet.has(key) ? "*" : "";
		const desc =
			typeof prop.description === "string" && prop.description.trim().length > 0
				? `: ${prop.description.replace(/\s+/gu, " ").trim().slice(0, 120)}`
				: "";
		lines.push(`${key}${reqMarker} (${typeLabel})${desc}`);
	}
	if (lines.length === 0) return undefined;
	const summary = lines.join("; ");
	return summary.length <= MAX_PARAMETERS_SUMMARY_CHARS
		? summary
		: `${summary.slice(0, MAX_PARAMETERS_SUMMARY_CHARS - 1)}…`;
}

function isInScope(sourceKind: ToolSourceKind, scope: ToolCompressionSettings["scope"]): boolean {
	if (scope === "all") return true;
	if (scope === "plugin") return sourceKind === "mcp" || sourceKind === "plugin";
	return sourceKind === "mcp";
}

function parseJsonObject<T>(raw: string | undefined): T | undefined {
	if (raw === undefined) return undefined;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return undefined;
	}
}

function isoOrNull(ms: number | null): string | null {
	return ms === null ? null : new Date(ms).toISOString();
}

/**
 * Owns user-space tool description compression overrides, upstream drift detection,
 * hook-driven re-compression, periodic check scheduling, and Workspace Agent spawning.
 */
export class ToolCompressionService {
	readonly #options: ToolCompressionServiceOptions;
	readonly #logger: Logger;
	readonly #now: () => number;
	readonly #overrides = new Map<string, OverrideRow>();
	#settings: ToolCompressionSettings = toolCompressionSettingsSchema.parse({});
	#runtimeMeta: RuntimeMetaState = defaultRuntimeMeta();
	#hookUnsubscribe: (() => void) | undefined;
	#debounceTimer: ReturnType<typeof setTimeout> | undefined;
	#tickTimer: ReturnType<typeof setInterval> | undefined;
	#checkInFlight: Promise<ToolCompressionState> | undefined;
	#spawnInFlight: Promise<ToolCompressionSpawnOutput> | undefined;
	#started = false;

	constructor(options: ToolCompressionServiceOptions) {
		this.#options = options;
		this.#logger = options.logger.child("tsukaima::server::tool-compression");
		this.#now = options.now ?? Date.now;
	}

	#db(): TsukaimaDatabase {
		const database = this.#options.database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}

	/**
	 * Synchronous runtime lookup used by `TanStackConversationHost` on every model turn,
	 * `tool_search` indexing pass, and Context Inspector read.
	 */
	resolveDescription(tool: {
		readonly canonicalName?: string;
		readonly description: string;
		readonly name: string;
	}): string | undefined {
		if (!this.#settings.enabled) return undefined;
		const override =
			(tool.canonicalName === undefined ? undefined : this.#overrides.get(tool.canonicalName)) ??
			this.#overrides.get(tool.name);
		if (override === undefined || !override.enabled || override.compressedDescription === null) {
			return undefined;
		}
		if (override.compressedDescription.trim().length === 0) return undefined;
		return override.compressedDescription;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		await this.#loadFromDatabase();
		if (this.#options.hooks !== undefined) {
			this.#hookUnsubscribe = this.#options.hooks.on("tools.changed", (payload) => {
				this.#onToolsChangedHook(payload);
			});
		}
		const tickMs = Math.max(1_000, this.#options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS);
		this.#tickTimer = setInterval(() => {
			void this.runDueSchedule().catch((error: unknown) => {
				this.#logger.warn("tool compression schedule tick failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			});
		}, tickMs);
		this.#tickTimer.unref?.();
	}

	stop(): void {
		this.#started = false;
		this.#hookUnsubscribe?.();
		this.#hookUnsubscribe = undefined;
		if (this.#debounceTimer !== undefined) {
			clearTimeout(this.#debounceTimer);
			this.#debounceTimer = undefined;
		}
		if (this.#tickTimer !== undefined) {
			clearInterval(this.#tickTimer);
			this.#tickTimer = undefined;
		}
	}

	async getState(): Promise<ToolCompressionState> {
		if (!this.#started && this.#options.database() !== undefined) {
			await this.#loadFromDatabase();
		}
		const discovered = await this.#discoverTools();
		return this.#buildState(discovered);
	}

	async updateSettings(patch: ToolCompressionSettingsPatch): Promise<ToolCompressionState> {
		const validated = toolCompressionSettingsPatchSchema.parse(patch);
		const previous = this.#settings;
		const merged = toolCompressionSettingsSchema.parse({
			...previous,
			...validated,
			...(validated.targetPromptHint === null ? { targetPromptHint: undefined } : {}),
		});
		this.#settings = merged;
		if (!merged.scheduleEnabled) {
			this.#runtimeMeta.scheduleNextRunAtMs = null;
		} else if (
			!previous.scheduleEnabled ||
			previous.scheduleIntervalMinutes !== merged.scheduleIntervalMinutes ||
			this.#runtimeMeta.scheduleNextRunAtMs === null
		) {
			this.#runtimeMeta.scheduleNextRunAtMs = this.#now() + merged.scheduleIntervalMinutes * 60_000;
		}
		await Promise.all([this.#persistSettings(), this.#persistRuntimeMeta()]);
		const state = await this.getState();
		await this.#emitAlert("settings_updated", state.alert);
		await this.#audit("tool_compression.settings.update", "ok", undefined, {
			enabled: merged.enabled,
			onToolsUpdated: merged.onToolsUpdated,
			scheduleEnabled: merged.scheduleEnabled,
			scope: merged.scope,
		});
		return state;
	}

	async saveOverride(input: {
		readonly compressedDescription: string;
		readonly enabled?: boolean;
		readonly mode?: ToolCompressionMode;
		readonly toolName: string;
	}): Promise<ToolCompressionState> {
		const database = this.#db();
		const trimmed = input.compressedDescription.trim();
		if (trimmed.length === 0) {
			throw new Error("Compressed description must not be empty");
		}
		if (trimmed.length > TOOL_COMPRESSION_MAX_DESCRIPTION_CHARS) {
			throw new Error(
				`Compressed description must be at most ${TOOL_COMPRESSION_MAX_DESCRIPTION_CHARS} characters`,
			);
		}
		const discovered = await this.#discoverTools();
		const live = discovered.find(
			(tool) => tool.name === input.toolName || tool.modelName === input.toolName,
		);
		const existing = this.#overrides.get(live?.name ?? input.toolName);
		if (live === undefined && existing === undefined) {
			throw new Error(`Unknown tool: ${input.toolName}`);
		}
		const toolName = live?.name ?? existing!.toolName;
		const now = this.#now();
		const lastSeenDescription = live?.originalDescription ?? existing!.lastSeenDescription;
		const lastSeenHash = live?.originalHash ?? existing!.lastSeenHash;
		const sourceKind = live?.sourceKind ?? existing!.sourceKind;
		const sourceId = live?.sourceId ?? existing!.sourceId;
		const enabled = input.enabled ?? existing?.enabled ?? true;
		const mode = input.mode ?? "manual";
		const row: OverrideRow = {
			compressedAtMs: now,
			compressedBy: mode,
			compressedDescription: trimmed,
			compressedSourceHash: lastSeenHash,
			enabled,
			lastSeenAtMs: now,
			lastSeenDescription,
			lastSeenHash,
			sourceId,
			sourceKind,
			toolName,
			updatedAtMs: now,
		};
		await database
			.insert(toolCompressionOverrides)
			.values(row)
			.onConflictDoUpdate({
				set: {
					compressedAtMs: row.compressedAtMs,
					compressedBy: row.compressedBy,
					compressedDescription: row.compressedDescription,
					compressedSourceHash: row.compressedSourceHash,
					enabled: row.enabled,
					lastSeenAtMs: row.lastSeenAtMs,
					lastSeenDescription: row.lastSeenDescription,
					lastSeenHash: row.lastSeenHash,
					sourceId: row.sourceId,
					sourceKind: row.sourceKind,
					updatedAtMs: row.updatedAtMs,
				},
				target: toolCompressionOverrides.toolName,
			});
		this.#overrides.set(toolName, row);
		const state = this.#buildState(discovered);
		await this.#emitAlert("override_saved", state.alert);
		await this.#audit("tool_compression.override.save", "ok", toolName, {
			compressedChars: trimmed.length,
			enabled,
			mode,
			originalChars: lastSeenDescription.length,
		});
		return state;
	}

	async resetOverride(toolName: string): Promise<ToolCompressionState> {
		const database = this.#db();
		const discovered = await this.#discoverTools();
		const live = discovered.find((tool) => tool.name === toolName || tool.modelName === toolName);
		const canonical = live?.name ?? toolName;
		const existing = this.#overrides.get(canonical);
		if (existing !== undefined) {
			if (live === undefined) {
				await database
					.delete(toolCompressionOverrides)
					.where(eq(toolCompressionOverrides.toolName, canonical));
				this.#overrides.delete(canonical);
			} else {
				const now = this.#now();
				const row: OverrideRow = {
					...existing,
					compressedAtMs: null,
					compressedBy: null,
					compressedDescription: null,
					compressedSourceHash: null,
					enabled: true,
					lastSeenAtMs: now,
					lastSeenDescription: live.originalDescription,
					lastSeenHash: live.originalHash,
					updatedAtMs: now,
				};
				await database
					.update(toolCompressionOverrides)
					.set({
						compressedAtMs: null,
						compressedBy: null,
						compressedDescription: null,
						compressedSourceHash: null,
						enabled: true,
						lastSeenAtMs: now,
						lastSeenDescription: live.originalDescription,
						lastSeenHash: live.originalHash,
						updatedAtMs: now,
					})
					.where(eq(toolCompressionOverrides.toolName, canonical));
				this.#overrides.set(canonical, row);
			}
		}
		const state = this.#buildState(discovered);
		await this.#emitAlert("override_reset", state.alert);
		await this.#audit("tool_compression.override.reset", "ok", canonical);
		return state;
	}

	async toggleOverride(toolName: string, enabled: boolean): Promise<ToolCompressionState> {
		const database = this.#db();
		const discovered = await this.#discoverTools();
		const live = discovered.find((tool) => tool.name === toolName || tool.modelName === toolName);
		const canonical = live?.name ?? toolName;
		const existing = this.#overrides.get(canonical);
		if (existing === undefined) {
			throw new Error(`No compression override exists for tool: ${canonical}`);
		}
		const now = this.#now();
		const row: OverrideRow = {
			...existing,
			enabled,
			updatedAtMs: now,
		};
		await database
			.update(toolCompressionOverrides)
			.set({ enabled, updatedAtMs: now })
			.where(eq(toolCompressionOverrides.toolName, canonical));
		this.#overrides.set(canonical, row);
		const state = this.#buildState(discovered);
		await this.#emitAlert("override_toggled", state.alert);
		await this.#audit("tool_compression.override.toggle", "ok", canonical, { enabled });
		return state;
	}

	async checkForUpdates(
		options: {
			readonly allowAutoCompress?: boolean;
			readonly emitAlert?: boolean;
			readonly reason?: string;
		} = {},
	): Promise<ToolCompressionState> {
		if (this.#checkInFlight !== undefined) return this.#checkInFlight;
		const run = this.#checkForUpdatesInner(options).finally(() => {
			if (this.#checkInFlight === run) this.#checkInFlight = undefined;
		});
		this.#checkInFlight = run;
		return run;
	}

	async #checkForUpdatesInner(options: {
		readonly allowAutoCompress?: boolean;
		readonly emitAlert?: boolean;
		readonly reason?: string;
	}): Promise<ToolCompressionState> {
		const database = this.#db();
		const now = this.#now();
		const discovered = await this.#discoverTools();
		const staleTargets: string[] = [];
		const newLongTargets: string[] = [];

		for (const tool of discovered) {
			const existing = this.#overrides.get(tool.name);
			const inScope = isInScope(tool.sourceKind, this.#settings.scope);
			if (existing === undefined) {
				if (inScope) {
					const row: OverrideRow = {
						compressedAtMs: null,
						compressedBy: null,
						compressedDescription: null,
						compressedSourceHash: null,
						enabled: true,
						lastSeenAtMs: now,
						lastSeenDescription: tool.originalDescription,
						lastSeenHash: tool.originalHash,
						sourceId: tool.sourceId,
						sourceKind: tool.sourceKind,
						toolName: tool.name,
						updatedAtMs: now,
					};
					await database
						.insert(toolCompressionOverrides)
						.values(row)
						.onConflictDoUpdate({
							set: {
								lastSeenAtMs: now,
								lastSeenDescription: tool.originalDescription,
								lastSeenHash: tool.originalHash,
								sourceId: tool.sourceId,
								sourceKind: tool.sourceKind,
								updatedAtMs: now,
							},
							target: toolCompressionOverrides.toolName,
						});
					this.#overrides.set(tool.name, row);
					if (tool.originalDescription.length >= this.#settings.minDescriptionChars) {
						newLongTargets.push(tool.name);
					}
				}
				continue;
			}

			const hashChanged = existing.lastSeenHash !== tool.originalHash;
			if (
				hashChanged ||
				existing.sourceId !== tool.sourceId ||
				existing.sourceKind !== tool.sourceKind
			) {
				const updated: OverrideRow = {
					...existing,
					lastSeenAtMs: now,
					lastSeenDescription: tool.originalDescription,
					lastSeenHash: tool.originalHash,
					sourceId: tool.sourceId,
					sourceKind: tool.sourceKind,
					updatedAtMs: now,
				};
				await database
					.update(toolCompressionOverrides)
					.set({
						lastSeenAtMs: now,
						lastSeenDescription: tool.originalDescription,
						lastSeenHash: tool.originalHash,
						sourceId: tool.sourceId,
						sourceKind: tool.sourceKind,
						updatedAtMs: now,
					})
					.where(eq(toolCompressionOverrides.toolName, tool.name));
				this.#overrides.set(tool.name, updated);
			}

			if (
				existing.compressedDescription !== null &&
				existing.enabled &&
				existing.compressedSourceHash !== tool.originalHash
			) {
				staleTargets.push(tool.name);
			} else if (
				existing.compressedDescription === null &&
				inScope &&
				hashChanged &&
				tool.originalDescription.length >= this.#settings.minDescriptionChars
			) {
				newLongTargets.push(tool.name);
			}
		}

		this.#runtimeMeta.lastCheckedAtMs = now;
		await this.#persistRuntimeMeta();
		const state = this.#buildState(discovered);
		const reason = options.reason ?? "manual_check";
		if (options.emitAlert !== false) {
			await this.#emitAlert(reason, state.alert);
		}
		if (options.allowAutoCompress === true && this.#settings.onToolsUpdated === "auto_compress") {
			const autoTargets = [
				...new Set([
					...staleTargets,
					...(this.#settings.hookTriggerOnNewTools ? newLongTargets : []),
				]),
			];
			if (autoTargets.length > 0) {
				try {
					await this.spawnCompressionWorkspace(
						{ onlyPending: true, toolNames: autoTargets },
						{ mode: "auto_hook", requestedBy: "hook:tools-changed" },
					);
				} catch (error) {
					this.#logger.warn("auto-compress hook spawn skipped or failed", {
						error: error instanceof Error ? error.message : String(error),
						targetCount: autoTargets.length,
					});
				}
			}
		}
		return state;
	}

	async spawnCompressionWorkspace(
		input: ToolCompressionSpawnInput = {},
		options: {
			readonly mode?: ToolCompressionMode;
			readonly requestedBy?: string;
		} = {},
	): Promise<ToolCompressionSpawnOutput> {
		if (this.#spawnInFlight !== undefined) {
			return this.#spawnInFlight;
		}
		const run = this.#spawnCompressionWorkspaceInner(input, options).finally(() => {
			if (this.#spawnInFlight === run) this.#spawnInFlight = undefined;
		});
		this.#spawnInFlight = run;
		return run;
	}

	async #spawnCompressionWorkspaceInner(
		input: ToolCompressionSpawnInput,
		options: {
			readonly mode?: ToolCompressionMode;
			readonly requestedBy?: string;
		},
	): Promise<ToolCompressionSpawnOutput> {
		const workspace = this.#options.workspace();
		if (workspace === undefined) {
			throw new Error("Workspace service is not ready");
		}
		const lastId = this.#runtimeMeta.lastSpawnedSessionId;
		if (
			options.mode === "auto_hook" &&
			lastId !== null &&
			this.#options.isWorkspaceRunning?.(lastId) === true
		) {
			throw new Error("A tool compression workspace session is already running");
		}
		const state = await this.getState();
		const requestedNames = input?.toolNames === undefined ? undefined : new Set(input.toolNames);
		let targets: ToolCatalogEntry[];
		if (requestedNames !== undefined && requestedNames.size > 0) {
			targets = state.tools.filter(
				(tool) => requestedNames.has(tool.name) || requestedNames.has(tool.modelName),
			);
		} else if (input?.onlyPending === false) {
			targets = state.tools.filter((tool) => tool.inScope);
		} else {
			targets = state.tools.filter((tool) => tool.needsCompression);
		}
		if (targets.length === 0) {
			throw new Error("No target tools found for compression");
		}

		const mode: ToolCompressionMode = options.mode ?? "workspace_agent";
		const goal = this.#buildWorkspaceGoal(targets, input?.instructions);
		const created = await workspace.create(
			{
				goal,
				requestedBy: options.requestedBy ?? "webui-admin",
				tags: ["tool-compression", mode],
				workspaceKind: "maintenance",
			},
			{ start: true },
		);
		await workspace.sendToWorkspace({
			deliveryMode: "steer",
			sessionId: created.sessionId,
			text: goal,
		});
		const now = this.#now();
		this.#runtimeMeta.lastSpawnedSessionId = created.sessionId;
		this.#runtimeMeta.lastSpawnedAtMs = now;
		await this.#persistRuntimeMeta();
		const nextState = await this.getState();
		await this.#emitAlert("workspace_spawned", nextState.alert);
		const targetTools = targets.map((tool) => tool.name);
		await this.#audit("tool_compression.spawn", "ok", created.sessionId, {
			mode,
			targetCount: targetTools.length,
			targetTools,
		});
		return {
			chatId: created.chatId,
			sessionId: created.sessionId,
			targetTools,
			taskId: created.taskId,
		};
	}

	#buildWorkspaceGoal(targets: readonly ToolCatalogEntry[], extraInstructions?: string): string {
		const targetLines = targets.slice(0, 60).map((tool) => {
			const statusNote =
				tool.status === "stale"
					? " [STALE - upstream description changed]"
					: ` [${tool.originalChars} chars / ~${tool.originalTokens} tokens]`;
			return `- ${tool.name} (${tool.sourceKind}:${tool.sourceId})${statusNote}`;
		});
		const omitted =
			targets.length > 60
				? `\n...and ${targets.length - 60} more (use tool_compression_list).`
				: "";
		const customHint =
			extraInstructions?.trim() || this.#settings.targetPromptHint?.trim() || undefined;
		return [
			`Compress and rewrite descriptions for ${targets.length} tool(s) in Tsukaima's runtime database (user-space overrides; do NOT modify repository source code).`,
			"",
			"Instructions:",
			"1. Use `tool_compression_get` on each target tool to inspect its full `originalDescription`, `parametersSummary`, and any prior `compressedDescription`.",
			"2. Rewrite each tool's description to be concise, accurate, and high-signal (typically 1-2 short sentences, removing boilerplate, examples, and verbose marketing prose) while preserving:",
			"   - Exact action & scope of the tool",
			"   - Important parameter constraints, side effects, or permission hints",
			"   - Distinctive domain keywords needed by `tool_search` BM25 discovery",
			"3. Call `tool_compression_save` for each tool with its rewritten `compressedDescription`. Overrides take effect immediately in the database.",
			"4. Finish with a concise summary of compressed tools and estimated token savings.",
			...(customHint === undefined ? [] : ["", `Additional guidance: ${customHint}`]),
			"",
			"Target tools:",
			...targetLines,
			...(omitted.length === 0 ? [] : [omitted]),
		].join("\n");
	}

	#onToolsChangedHook(payload: unknown): void {
		const reason =
			typeof payload === "object" &&
			payload !== null &&
			"reason" in payload &&
			typeof (payload as { reason?: unknown }).reason === "string"
				? (payload as { reason: string }).reason
				: "tools.changed";
		this.#runtimeMeta.hookEventsCount += 1;
		if (this.#debounceTimer !== undefined) {
			clearTimeout(this.#debounceTimer);
		}
		const delay = Math.max(0, this.#options.hookDebounceMs ?? DEFAULT_HOOK_DEBOUNCE_MS);
		this.#debounceTimer = setTimeout(() => {
			this.#debounceTimer = undefined;
			void this.checkForUpdates({
				allowAutoCompress: true,
				emitAlert: true,
				reason: `hook:${reason}`,
			}).catch((error: unknown) => {
				this.#logger.warn("tool compression hook check failed", {
					error: error instanceof Error ? error.message : String(error),
					reason,
				});
			});
		}, delay);
		this.#debounceTimer.unref?.();
	}

	/** Execute one scheduled check pass if the configured interval has elapsed. */
	async runDueSchedule(): Promise<boolean> {
		if (!this.#settings.scheduleEnabled) return false;
		const now = this.#now();
		if (this.#runtimeMeta.scheduleNextRunAtMs === null) {
			this.#runtimeMeta.scheduleNextRunAtMs = now + this.#settings.scheduleIntervalMinutes * 60_000;
			await this.#persistRuntimeMeta();
			return false;
		}
		if (now < this.#runtimeMeta.scheduleNextRunAtMs) return false;
		this.#runtimeMeta.scheduleNextRunAtMs = now + this.#settings.scheduleIntervalMinutes * 60_000;
		await this.#persistRuntimeMeta();
		const state = await this.checkForUpdates({
			allowAutoCompress: false,
			emitAlert: true,
			reason: "scheduled_check",
		});
		if (this.#settings.scheduleAutoCompress && state.alert.pendingToolsCount > 0) {
			try {
				await this.spawnCompressionWorkspace(
					{ onlyPending: true },
					{ mode: "auto_hook", requestedBy: "schedule:tool-compression" },
				);
			} catch (error) {
				this.#logger.warn("scheduled tool compression spawn skipped or failed", {
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return true;
	}

	async #discoverTools(): Promise<DiscoveredTool[]> {
		const mcpServers = await Promise.resolve(this.#options.listMcpServers?.() ?? []);
		const mcpById = new Map(mcpServers.map((server) => [server.id, server.name]));
		// Longest server ids first so dotted server ids (e.g. `my.server`) match accurately.
		const mcpIdsDesc = [...mcpById.keys()].toSorted((left, right) => right.length - left.length);

		const byName = new Map<string, DiscoveredTool>();
		for (const entry of this.#options.pluginHost.toolCatalog()) {
			const tool = entry.tool;
			let sourceKind: ToolSourceKind = tool.source?.kind ?? "plugin";
			let sourceId = tool.source?.id ?? entry.pluginId;
			let sourceLabel = tool.source?.label ?? entry.pluginName;
			if (tool.source === undefined && entry.pluginId === "mcp" && tool.name.startsWith("mcp.")) {
				sourceKind = "mcp";
				const rest = tool.name.slice("mcp.".length);
				const matchedServerId = mcpIdsDesc.find((id) => rest.startsWith(`${id}.`));
				if (matchedServerId !== undefined) {
					sourceId = matchedServerId;
					sourceLabel = mcpById.get(matchedServerId) ?? matchedServerId;
				} else {
					const dot = rest.indexOf(".");
					sourceId = dot > 0 ? rest.slice(0, dot) : "mcp";
					sourceLabel = mcpById.get(sourceId) ?? sourceId;
				}
			}
			const surface = tool.surface ?? tool.policy?.surface ?? "both";
			const deferred = tool.lazy ?? tool.policy?.lazy ?? tool.policy?.deferred ?? true;
			byName.set(tool.name, {
				deferred,
				modelName: entry.modelName,
				name: tool.name,
				originalDescription: tool.description,
				originalHash: hashText(tool.description),
				parametersSummary: summarizeParameters(tool.parameters),
				sourceId,
				sourceKind,
				sourceLabel,
				surface,
			});
		}

		for (const raw of this.#options.rawHostTools?.() ?? []) {
			if (raw.extensionName === PLUGIN_TOOLS_EXTENSION_NAME || raw.surface === "realtime") continue;
			const canonical = raw.canonicalName ?? raw.name;
			if (byName.has(canonical)) continue;
			byName.set(canonical, {
				deferred: raw.deferred,
				modelName: raw.name,
				name: canonical,
				originalDescription: raw.description,
				originalHash: hashText(raw.description),
				parametersSummary: summarizeParameters(raw.parameters),
				sourceId: raw.extensionName,
				sourceKind: "builtin",
				sourceLabel: raw.extensionName,
				surface:
					raw.surface === "workspace" || raw.surface === "maintenance" ? "coding" : raw.surface,
			});
		}
		return [...byName.values()].toSorted((left, right) => {
			if (left.sourceKind !== right.sourceKind) {
				const order: Record<ToolSourceKind, number> = { mcp: 0, plugin: 1, builtin: 2 };
				return order[left.sourceKind] - order[right.sourceKind];
			}
			return left.name.localeCompare(right.name);
		});
	}

	#buildState(discovered: readonly DiscoveredTool[]): ToolCompressionState {
		const tools: ToolCatalogEntry[] = [];
		let staleCount = 0;
		let uncompressedLongCount = 0;
		let pendingToolsCount = 0;
		let totalSavedTokens = 0;

		for (const tool of discovered) {
			const override = this.#overrides.get(tool.name);
			const compressedDescription = override?.compressedDescription ?? null;
			const overrideEnabled = override?.enabled ?? true;
			const compressedSourceHash = override?.compressedSourceHash ?? null;
			const inScope = isInScope(tool.sourceKind, this.#settings.scope);

			let status: ToolCompressionStatus;
			if (compressedDescription === null) {
				status = "uncompressed";
			} else if (!overrideEnabled || !this.#settings.enabled) {
				status = "disabled";
			} else if (compressedSourceHash !== tool.originalHash) {
				status = "stale";
			} else {
				status = "compressed";
			}

			const effectiveDescription =
				compressedDescription !== null && overrideEnabled && this.#settings.enabled
					? compressedDescription
					: tool.originalDescription;
			const originalTokens = estimateTokens(tool.originalDescription);
			const compressedTokens =
				compressedDescription === null ? null : estimateTokens(compressedDescription);
			const effectiveTokens = estimateTokens(effectiveDescription);
			const savedTokens = Math.max(0, originalTokens - effectiveTokens);
			const needsCompression =
				status === "stale" ||
				(status === "uncompressed" &&
					inScope &&
					tool.originalDescription.length >= this.#settings.minDescriptionChars);

			if (status === "stale") staleCount += 1;
			if (
				status === "uncompressed" &&
				inScope &&
				tool.originalDescription.length >= this.#settings.minDescriptionChars
			) {
				uncompressedLongCount += 1;
			}
			if (needsCompression) pendingToolsCount += 1;
			totalSavedTokens += savedTokens;

			tools.push({
				compressedAt: isoOrNull(override?.compressedAtMs ?? null),
				compressedBy: override?.compressedBy ?? null,
				compressedChars: compressedDescription === null ? null : compressedDescription.length,
				compressedDescription,
				compressedSourceHash,
				compressedTokens,
				deferred: tool.deferred,
				effectiveDescription,
				effectiveTokens,
				inScope,
				modelName: tool.modelName,
				name: tool.name,
				needsCompression,
				originalChars: tool.originalDescription.length,
				originalDescription: tool.originalDescription,
				originalHash: tool.originalHash,
				originalTokens,
				overrideEnabled,
				...(tool.parametersSummary === undefined
					? {}
					: { parametersSummary: tool.parametersSummary }),
				savedTokens,
				sourceId: tool.sourceId,
				sourceKind: tool.sourceKind,
				sourceLabel: tool.sourceLabel,
				status,
				surface: tool.surface === "goal" ? "chat" : tool.surface,
			});
		}

		const alert: ToolCompressionAlert = {
			hookEventsCount: this.#runtimeMeta.hookEventsCount,
			lastCheckedAt: isoOrNull(this.#runtimeMeta.lastCheckedAtMs),
			lastSpawnedAt: isoOrNull(this.#runtimeMeta.lastSpawnedAtMs),
			lastSpawnedSessionId: this.#runtimeMeta.lastSpawnedSessionId,
			pendingToolsCount,
			scheduleNextRunAt: isoOrNull(this.#runtimeMeta.scheduleNextRunAtMs),
			staleCount,
			totalSavedTokens,
			uncompressedLongCount,
		};

		return {
			alert,
			settings: this.#settings,
			tools,
		};
	}

	async #emitAlert(reason: string, alert: ToolCompressionAlert): Promise<void> {
		if (this.#options.hooks === undefined) return;
		await this.#options.hooks.emit("tool.compression.alert", {
			notifySessionId: this.#settings.notifySessionId ?? null,
			pendingToolsCount: alert.pendingToolsCount,
			reason,
			staleCount: alert.staleCount,
			uncompressedLongCount: alert.uncompressedLongCount,
		});
	}

	async #loadFromDatabase(): Promise<void> {
		const database = this.#options.database();
		if (database === undefined) return;
		const [settingsRows, runtimeRows, overrideRows] = await Promise.all([
			database.select().from(meta).where(eq(meta.key, SETTINGS_META_KEY)).limit(1),
			database.select().from(meta).where(eq(meta.key, RUNTIME_META_KEY)).limit(1),
			database.select().from(toolCompressionOverrides),
		]);
		const parsedSettings = toolCompressionSettingsSchema.safeParse(
			parseJsonObject(settingsRows[0]?.value) ?? {},
		);
		this.#settings = parsedSettings.success
			? parsedSettings.data
			: toolCompressionSettingsSchema.parse({});
		const parsedMeta = parseJsonObject<Partial<RuntimeMetaState>>(runtimeRows[0]?.value);
		this.#runtimeMeta = {
			hookEventsCount:
				typeof parsedMeta?.hookEventsCount === "number" ? parsedMeta.hookEventsCount : 0,
			lastCheckedAtMs:
				typeof parsedMeta?.lastCheckedAtMs === "number" ? parsedMeta.lastCheckedAtMs : null,
			lastSpawnedAtMs:
				typeof parsedMeta?.lastSpawnedAtMs === "number" ? parsedMeta.lastSpawnedAtMs : null,
			lastSpawnedSessionId:
				typeof parsedMeta?.lastSpawnedSessionId === "string"
					? parsedMeta.lastSpawnedSessionId
					: null,
			scheduleNextRunAtMs:
				typeof parsedMeta?.scheduleNextRunAtMs === "number"
					? parsedMeta.scheduleNextRunAtMs
					: this.#settings.scheduleEnabled
						? this.#now() + this.#settings.scheduleIntervalMinutes * 60_000
						: null,
		};
		this.#overrides.clear();
		for (const row of overrideRows) {
			this.#overrides.set(row.toolName, row);
		}
	}

	async #persistSettings(): Promise<void> {
		const database = this.#db();
		const value = JSON.stringify(this.#settings);
		await database
			.insert(meta)
			.values({ key: SETTINGS_META_KEY, value })
			.onConflictDoUpdate({ set: { value }, target: meta.key });
	}

	async #persistRuntimeMeta(): Promise<void> {
		const database = this.#db();
		const value = JSON.stringify(this.#runtimeMeta);
		await database
			.insert(meta)
			.values({ key: RUNTIME_META_KEY, value })
			.onConflictDoUpdate({ set: { value }, target: meta.key });
	}

	async #audit(
		action: string,
		result: "ok" | "failed" | "denied",
		targetId?: string,
		payload?: Record<string, unknown>,
	): Promise<void> {
		if (this.#options.audit === undefined) return;
		try {
			await this.#options.audit({
				action,
				actorKind: "user",
				...(payload === undefined ? {} : { payload }),
				result,
				...(targetId === undefined ? {} : { targetId }),
				targetKind: "tool-compression",
			});
		} catch (error) {
			this.#logger.warn("tool compression audit write failed", {
				action,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
