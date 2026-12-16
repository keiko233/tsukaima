import {
	conversationPolicyPatchSchema,
	runtimeSettingsPatchSchema,
	type RuntimeSettings,
	type RuntimeSettingsPatch,
} from "@tsukaima/contracts";
import type {
	AuthChain,
	DurableToolRegistration,
	JsonObject,
	JsonValue,
	ToolGateRequest,
	ToolPolicyGate,
} from "@tsukaima/core";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type { Logger } from "../logging.ts";
import {
	patchRuntimeSettings,
	publicRuntimeSettings,
	readRuntimeSettings,
} from "../runtime-settings.ts";
import type { AdminSettingsModelSummary, AdminSettingsPluginPort } from "./admin-settings-tools.ts";
import type { ConversationPolicyService } from "./conversation-policy.ts";
import { readGitIdentity, writeGitIdentity, type GitIdentity } from "./git-identity.ts";
import { adaptDurableToolRegistration } from "./tool-registration-adapter.ts";

export const ADMIN_CONFIG_TOOL_NAME = "admin_config";

const RUNTIME_PATCH_KEYS = new Set<string>([
	"chatModel",
	"chatThinking",
	"gateModelId",
	"hygieneModel",
	"logLevel",
	"memoryModelId",
	"modelProviderId",
	"sidechatModelId",
	"workspaceModel",
	"workspaceThinking",
]);

const GIT_IDENTITY_KEYS = new Set<string>(["name", "email"]);

export interface AdminConfigToolOptions {
	readonly applyRuntimeSettings: (settings: RuntimeSettings) => Promise<void> | void;
	readonly availableModels?: (() => Promise<readonly AdminSettingsModelSummary[]>) | undefined;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly gate: ToolPolicyGate;
	readonly logger: Logger;
	readonly plugins: AdminSettingsPluginPort;
	readonly policy: ConversationPolicyService;
	readonly resolveAuthChain: (durableConversationId: string) => Promise<AuthChain>;
	readonly resolveSessionId: (durableConversationId: string) => Promise<string | undefined>;
}

/** Never logs raw plugin config values or secret fields — only domain, action, pluginId, and keys. */
function sanitizeConfigArgs(args: Readonly<JsonObject>): JsonValue {
	const domain = typeof args.domain === "string" ? args.domain : "unknown";
	const action = typeof args.action === "string" ? args.action : "unknown";
	const out: Record<string, JsonValue> = { domain, action };
	if (typeof args.pluginId === "string") out.pluginId = args.pluginId;
	if (typeof args.sessionId === "string") out.sessionId = args.sessionId;
	if (typeof args.enabled === "boolean") out.enabled = args.enabled;
	if (args.patch !== null && typeof args.patch === "object" && !Array.isArray(args.patch)) {
		out.patchKeys = Object.keys(args.patch);
	}
	if (args.config !== null && typeof args.config === "object" && !Array.isArray(args.config)) {
		out.configKeys = Object.keys(args.config);
	}
	return out;
}

export function createAdminConfigToolRegistration(
	options: AdminConfigToolOptions,
): DurableToolRegistration {
	return adaptDurableToolRegistration({
		name: ADMIN_CONFIG_TOOL_NAME,
		surface: "chat",
		tool: {
			name: ADMIN_CONFIG_TOOL_NAME,
			description:
				"Admin-only configuration management across settings, conversation policy, and plugins.",
			parameters: {
				type: "object",
				properties: {
					domain: { type: "string", enum: ["settings", "policy", "plugin"] },
					action: { type: "string", enum: ["get", "update", "list", "configure"] },
					patch: { type: "object" },
					gitIdentity: { type: "object" },
					sessionId: { type: "string" },
					pluginId: { type: "string" },
					enabled: { type: "boolean" },
					config: { type: "object" },
					reload: { type: "boolean" },
				},
				required: ["domain", "action"],
			},
			execute: async (rawArgs, ctx) => {
				const args = (rawArgs ?? {}) as JsonObject;
				const domain = typeof args.domain === "string" ? args.domain : "";
				const action = typeof args.action === "string" ? args.action : "";
				const qualifiedAction = `${domain}:${action}`;
				const chain = await options.resolveAuthChain(ctx.conversationId);
				const gateReq: ToolGateRequest = {
					chain,
					toolName: ADMIN_CONFIG_TOOL_NAME,
					canonicalToolName: ADMIN_CONFIG_TOOL_NAME,
					action: qualifiedAction,
					args,
					requiredCapabilities: ["admin.config"],
					requiresAdmin: true,
					actorKind: "agent",
					...(chain.principal.sessionId !== undefined
						? { originSessionId: chain.principal.sessionId }
						: {}),
					sanitizeArgsForAudit: sanitizeConfigArgs,
				};
				const decision = await options.gate.evaluate(gateReq);
				if (!decision.allowed) {
					return {
						content: [
							{
								type: "text",
								text: JSON.stringify({
									ok: false,
									error: decision.code,
									reason: decision.reason ?? "denied",
								}),
							},
						],
					};
				}

				const startMs = Date.now();
				try {
					const db = options.database();
					if (domain === "settings" && action === "get") {
						if (db === undefined) throw new Error("Database unavailable");
						const settings = publicRuntimeSettings(await readRuntimeSettings(db));
						const gitIdentity = await readGitIdentity(db);
						const models = options.availableModels ? await options.availableModels() : [];
						await options.gate.recordOutcome(decision.auditId, gateReq, {
							ok: true,
							durationMs: Date.now() - startMs,
						});
						return {
							content: [
								{ type: "text", text: JSON.stringify({ ok: true, settings, gitIdentity, models }) },
							],
						};
					}

					if (domain === "settings" && action === "update") {
						if (db === undefined) throw new Error("Database unavailable");
						const changedKeys: string[] = [];
						let updatedSettings: RuntimeSettings | undefined;
						if (
							args.patch !== undefined &&
							args.patch !== null &&
							typeof args.patch === "object" &&
							!Array.isArray(args.patch)
						) {
							for (const key of Object.keys(args.patch)) {
								if (!RUNTIME_PATCH_KEYS.has(key)) {
									throw new Error(`Unsupported runtime settings patch key "${key}"`);
								}
							}
							const parsed = runtimeSettingsPatchSchema.parse(args.patch) as RuntimeSettingsPatch;
							updatedSettings = await patchRuntimeSettings(db, parsed);
							await options.applyRuntimeSettings(updatedSettings);
							changedKeys.push(...Object.keys(args.patch));
						}
						let gitIdentity: GitIdentity | undefined;
						if (
							args.gitIdentity !== undefined &&
							args.gitIdentity !== null &&
							typeof args.gitIdentity === "object" &&
							!Array.isArray(args.gitIdentity)
						) {
							for (const key of Object.keys(args.gitIdentity)) {
								if (!GIT_IDENTITY_KEYS.has(key)) {
									throw new Error(`Unsupported gitIdentity key "${key}"`);
								}
							}
							const partialIdentity = args.gitIdentity as Partial<GitIdentity>;
							const currentIdentity = await readGitIdentity(db);
							gitIdentity = await writeGitIdentity(db, {
								email: partialIdentity.email ?? currentIdentity.email,
								name: partialIdentity.name ?? currentIdentity.name,
							});
							changedKeys.push("gitIdentity");
						}
						await options.gate.recordOutcome(decision.auditId, gateReq, {
							ok: true,
							durationMs: Date.now() - startMs,
							outcomeMeta: { changedKeys },
						});
						return {
							content: [
								{
									type: "text",
									text: JSON.stringify({
										ok: true,
										changedKeys,
										...(updatedSettings !== undefined
											? { settings: publicRuntimeSettings(updatedSettings) }
											: {}),
										...(gitIdentity !== undefined ? { gitIdentity } : {}),
									}),
								},
							],
						};
					}

					if (domain === "policy" && action === "get") {
						const sessionId =
							typeof args.sessionId === "string" && args.sessionId.length > 0
								? args.sessionId
								: await options.resolveSessionId(ctx.conversationId);
						if (sessionId === undefined) throw new Error("Session ID could not be resolved");
						const policy = await options.policy.effectivePolicy(sessionId);
						await options.gate.recordOutcome(decision.auditId, gateReq, {
							ok: true,
							durationMs: Date.now() - startMs,
						});
						return {
							content: [{ type: "text", text: JSON.stringify({ ok: true, sessionId, policy }) }],
						};
					}

					if (domain === "policy" && action === "update") {
						const sessionId =
							typeof args.sessionId === "string" && args.sessionId.length > 0
								? args.sessionId
								: await options.resolveSessionId(ctx.conversationId);
						if (sessionId === undefined) throw new Error("Session ID could not be resolved");
						const parsed = conversationPolicyPatchSchema.parse(args.patch ?? {});
						const updated = await options.policy.update({
							conversationId: sessionId,
							policy: parsed,
							scope: "conversation",
						});
						const changedKeys = Object.keys(
							(args.patch as Record<string, unknown> | undefined) ?? {},
						);
						await options.gate.recordOutcome(decision.auditId, gateReq, {
							ok: true,
							durationMs: Date.now() - startMs,
							outcomeMeta: { changedKeys },
						});
						return {
							content: [
								{ type: "text", text: JSON.stringify({ ok: true, sessionId, policy: updated }) },
							],
						};
					}

					if (domain === "plugin" && action === "list") {
						const [plugins, views] = await Promise.all([
							options.plugins.list(),
							options.plugins.configViews(),
						]);
						const viewById = new Map(views.map((v) => [v.id, v]));
						const summary = plugins.map((p) => {
							const view = viewById.get(p.id);
							return {
								id: p.id,
								enabled: p.enabled,
								status: p.status,
								config: view?.config ?? {},
								secretsSet: view?.secretsSet ?? [],
							};
						});
						await options.gate.recordOutcome(decision.auditId, gateReq, {
							ok: true,
							durationMs: Date.now() - startMs,
							outcomeMeta: { pluginCount: summary.length },
						});
						return {
							content: [{ type: "text", text: JSON.stringify({ ok: true, plugins: summary }) }],
						};
					}

					if (domain === "plugin" && action === "configure") {
						const pluginId = typeof args.pluginId === "string" ? args.pluginId.trim() : "";
						if (pluginId.length === 0) throw new Error("pluginId is required");
						const configKeys: string[] = [];
						if (typeof args.enabled === "boolean") {
							await options.plugins.setEnabled(pluginId, args.enabled);
						}
						if (
							args.config !== undefined &&
							args.config !== null &&
							typeof args.config === "object" &&
							!Array.isArray(args.config)
						) {
							await options.plugins.updateConfig(pluginId, args.config as Record<string, unknown>);
							configKeys.push(...Object.keys(args.config));
						}
						if (args.reload === true) {
							await options.plugins.reload(pluginId);
						}
						await options.gate.recordOutcome(decision.auditId, gateReq, {
							ok: true,
							durationMs: Date.now() - startMs,
							outcomeMeta: { pluginId, configKeys },
						});
						return {
							content: [{ type: "text", text: JSON.stringify({ ok: true, pluginId, configKeys }) }],
						};
					}

					throw new Error(`Unsupported admin_config operation "${domain}:${action}"`);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					options.logger.warn("admin_config execution failed", {
						domain,
						action,
						error: message,
					});
					await options.gate.recordOutcome(decision.auditId, gateReq, {
						ok: false,
						durationMs: Date.now() - startMs,
						reason: message,
					});
					return {
						content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],
					};
				}
			},
		},
	});
}
