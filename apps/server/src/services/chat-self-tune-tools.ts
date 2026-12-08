import type { ConversationPolicy, ConversationPolicyPatch } from "@tsukaima/contracts";
import type { DurableExtension, DurableToolRegistration } from "@tsukaima/core";
import type { AuditEntry } from "@tsukaima/sdk";
import { z } from "zod";
import type { Logger } from "../logging.ts";
import type { ConversationPolicyService } from "./conversation-policy.ts";
import type { PromptHook, PromptHookService } from "./prompt-hooks.ts";

export const CHAT_SELF_TUNE_TOOLS_EXTENSION_NAME = "tsukaima-chat-self-tune-tools";
export const CHAT_SELF_TUNE_TOOL_NAMES = [
	"chat_settings_get",
	"chat_settings_adjust",
	"chat_context_note",
] as const;
export const AGENT_NOTE_CREATED_BY = "agent-note";

const MAX_ACTIVE_AGENT_NOTES = 8;
const CHAT_ONLY_ERROR = "Chat self-tune tools are only available in chat conversations";
/** Long default lifetime for an ongoing global directive (30 days). */
const GLOBAL_NOTE_DEFAULT_TTL_MINUTES = 30 * 24 * 60;
const GLOBAL_SCOPE_DENIED_ERROR =
	'scope "global" is only available in the WebUI console or in a private chat with a verified administrator';

export interface ChatSelfTuneSession {
	readonly chatKind: string;
	readonly isAdmin?: boolean | undefined;
	readonly sessionId: string;
}

export interface ChatSelfTuneToolsOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly logger: Logger;
	readonly now?: () => number;
	readonly policy: ConversationPolicyService;
	readonly promptHooks: PromptHookService;
	readonly resolveSession: (
		durableConversationId: string,
	) => Promise<ChatSelfTuneSession | undefined>;
	readonly onQuietUntilChanged?: (
		durableConversationId: string,
		quietUntilMs: number | null,
	) => void;
}

function text(value: unknown) {
	return {
		output: [
			{
				text: typeof value === "string" ? value : JSON.stringify(value),
				type: "text" as const,
			},
		],
	};
}

function failure(error: unknown) {
	return {
		isError: true as const,
		output: [
			{
				text: JSON.stringify({
					error: error instanceof Error ? error.message : String(error),
				}),
				type: "text" as const,
			},
		],
	};
}

function tool(input: {
	readonly description: string;
	readonly execute: DurableToolRegistration["execute"];
	readonly name: (typeof CHAT_SELF_TUNE_TOOL_NAMES)[number];
	readonly parameters: Record<string, unknown>;
}): DurableToolRegistration {
	return {
		// Omitted `deferred` is the registry's eager/default (not deferred) tool.
		description: input.description,
		execute: input.execute,
		name: input.name,
		parameters: input.parameters,
		surface: "chat",
	};
}

function safeSettings(policy: ConversationPolicy, activeContextNotes: number, nowMs: number) {
	const quietUntilMs = policy.pacing.quietUntilMs;
	const quietRemainingMinutes =
		quietUntilMs === undefined ? null : Math.max(0, Math.ceil((quietUntilMs - nowMs) / 60_000));
	return {
		activeContextNotes,
		gate: {
			ambientGroupReply: policy.gate.ambientGroupReply,
			enabled: policy.gate.enabled,
			undirectedGroupReply: policy.gate.undirectedGroupReply,
		},
		humanization: {
			antiRepetitionEnabled: policy.humanization.antiRepetitionEnabled,
			rhythmVarietyEnabled: policy.humanization.rhythmVarietyEnabled,
		},
		pacing: {
			burstMaxWaitMs: policy.pacing.burstMaxWaitMs,
			burstSettleMs: policy.pacing.burstSettleMs,
			maxRepliesPerMinute: policy.pacing.maxRepliesPerMinute,
			narrationEnabled: policy.pacing.narrationEnabled,
			quietHours: policy.pacing.quietHours ?? null,
			quietRemainingMinutes,
			quietUntilMs: quietUntilMs ?? null,
			replyCooldownMs: policy.pacing.replyCooldownMs,
			replyDelayEnabled: policy.pacing.replyDelayEnabled,
			replyDelayMaxMs: policy.pacing.replyDelayMaxMs,
			streamingLineFlushEnabled: policy.pacing.streamingLineFlushEnabled,
		},
		trigger: {
			groupMentionMode: policy.trigger.groupMentionMode,
			imageOnly: policy.trigger.imageOnly,
			recentActivityEscalation: policy.trigger.recentActivityEscalation,
			recentActivityMinIntervalMs: policy.trigger.recentActivityMinIntervalMs,
			replyToBotCounts: policy.trigger.replyToBotCounts,
			stickerOnly: policy.trigger.stickerOnly,
		},
	};
}

const quietHoursAdjustSchema = z.strictObject({
	enabled: z.boolean(),
	endHour: z.number().int().min(0).max(23),
	startHour: z.number().int().min(0).max(23),
});

/** Strict, bounded model-facing patch: security, access, model, and capability fields never exist here. */
const adjustSchema = z.strictObject({
	antiRepetitionEnabled: z.boolean().optional(),
	burstMaxWaitMs: z.number().int().min(1_000).max(30_000).optional(),
	burstSettleMs: z.number().int().min(300).max(15_000).optional(),
	gateAmbientGroupReply: z.boolean().optional(),
	gateUndirectedGroupReply: z.boolean().optional(),
	groupMentionMode: z.enum(["always", "smart"]).optional(),
	imageOnly: z.enum(["lurk", "text-only", "ignore"]).optional(),
	maxRepliesPerMinute: z.number().int().min(1).max(20).optional(),
	narrationEnabled: z.boolean().optional(),
	posture: z.enum(["lurk_only", "quiet", "balanced", "active"]).optional(),
	quietHours: quietHoursAdjustSchema.optional(),
	quietMinutes: z.number().int().min(0).max(1_440).optional(),
	reason: z.string().trim().min(1).max(200),
	recentActivityEscalation: z.enum(["off", "throttled", "always"]).optional(),
	recentActivityMinIntervalMs: z.number().int().min(0).max(600_000).optional(),
	replyCooldownMs: z.number().int().min(0).max(300_000).optional(),
	replyDelayEnabled: z.boolean().optional(),
	replyDelayMaxMs: z.number().int().min(0).max(10_000).optional(),
	rhythmVarietyEnabled: z.boolean().optional(),
	scope: z.enum(["conversation", "global"]).optional(),
	stickerOnly: z.enum(["lurk", "text-only", "ignore"]).optional(),
	streamingLineFlushEnabled: z.boolean().optional(),
});

const noteSchema = z.strictObject({
	action: z.enum(["add", "list", "remove"]),
	id: z.string().trim().min(1).optional(),
	mode: z.enum(["next_turn", "ongoing"]).optional(),
	note: z.string().optional(),
	scope: z.enum(["conversation", "global"]).optional(),
	tag: z
		.string()
		.trim()
		.min(1)
		.max(48)
		.regex(/^[a-z0-9][a-z0-9_-]*$/i, "tag must be a slug")
		.optional(),
	ttlMinutes: z.number().int().min(1).max(43_200).optional(),
});

type AdjustInput = z.output<typeof adjustSchema>;

const PRESETS: Record<
	NonNullable<AdjustInput["posture"]>,
	{
		readonly gate?: NonNullable<ConversationPolicyPatch["gate"]>;
		readonly pacing?: NonNullable<ConversationPolicyPatch["pacing"]>;
		readonly trigger?: NonNullable<ConversationPolicyPatch["trigger"]>;
	}
> = {
	active: {
		pacing: { burstSettleMs: 1_000, replyCooldownMs: 0 },
		trigger: { recentActivityEscalation: "throttled", recentActivityMinIntervalMs: 20_000 },
	},
	balanced: {
		pacing: { burstSettleMs: 1_200, narrationEnabled: true, replyCooldownMs: 0 },
		trigger: { recentActivityEscalation: "throttled", recentActivityMinIntervalMs: 60_000 },
	},
	lurk_only: {
		gate: { ambientGroupReply: false },
		pacing: { narrationEnabled: false, replyCooldownMs: 15_000 },
		trigger: { imageOnly: "ignore", recentActivityEscalation: "off", stickerOnly: "ignore" },
	},
	quiet: {
		gate: { ambientGroupReply: false },
		pacing: { burstSettleMs: 2_500, narrationEnabled: false, replyCooldownMs: 10_000 },
		trigger: {
			imageOnly: "text-only",
			recentActivityEscalation: "off",
			stickerOnly: "text-only",
		},
	},
};

const GRANULAR_CHANGE_KEYS = [
	"recentActivityEscalation",
	"recentActivityMinIntervalMs",
	"replyCooldownMs",
	"maxRepliesPerMinute",
	"burstSettleMs",
	"burstMaxWaitMs",
	"narrationEnabled",
	"streamingLineFlushEnabled",
	"replyDelayEnabled",
	"replyDelayMaxMs",
	"stickerOnly",
	"imageOnly",
	"groupMentionMode",
	"quietHours",
	"antiRepetitionEnabled",
	"rhythmVarietyEnabled",
	"gateUndirectedGroupReply",
	"gateAmbientGroupReply",
] as const;

const globalDedupeKey = (tag: string): string => `agent-note:global:${tag}`;

/**
 * Fail-closed authorization for cross-chat writes. Only the authenticated WebUI console and a
 * private chat with a verified administrator may change behavior for every conversation; a
 * group chat (or an ordinary private peer) must never be able to widen its own reach.
 */
function globalScopeAllowed(session: ChatSelfTuneSession): boolean {
	if (session.chatKind === "webui") return true;
	return session.chatKind === "private" && session.isAdmin === true;
}

function buildPatch(
	input: AdjustInput,
	nowMs: number,
): {
	readonly patch: ConversationPolicyPatch;
	readonly quietUntilMs: number | null | undefined;
} {
	const preset = input.posture === undefined ? undefined : PRESETS[input.posture];
	const triggerPatch: NonNullable<ConversationPolicyPatch["trigger"]> = {
		...preset?.trigger,
	};
	const pacingPatch: NonNullable<ConversationPolicyPatch["pacing"]> = {
		...preset?.pacing,
	};
	const gatePatch: NonNullable<ConversationPolicyPatch["gate"]> = { ...preset?.gate };
	const humanizationPatch: NonNullable<ConversationPolicyPatch["humanization"]> = {};

	if (input.recentActivityEscalation !== undefined) {
		triggerPatch.recentActivityEscalation = input.recentActivityEscalation;
	}
	if (input.recentActivityMinIntervalMs !== undefined) {
		triggerPatch.recentActivityMinIntervalMs = input.recentActivityMinIntervalMs;
	}
	if (input.replyCooldownMs !== undefined) pacingPatch.replyCooldownMs = input.replyCooldownMs;
	if (input.maxRepliesPerMinute !== undefined) {
		pacingPatch.maxRepliesPerMinute = input.maxRepliesPerMinute;
	}
	if (input.burstSettleMs !== undefined) pacingPatch.burstSettleMs = input.burstSettleMs;
	if (input.burstMaxWaitMs !== undefined) pacingPatch.burstMaxWaitMs = input.burstMaxWaitMs;
	if (input.narrationEnabled !== undefined) pacingPatch.narrationEnabled = input.narrationEnabled;
	if (input.streamingLineFlushEnabled !== undefined) {
		pacingPatch.streamingLineFlushEnabled = input.streamingLineFlushEnabled;
	}
	if (input.replyDelayEnabled !== undefined)
		pacingPatch.replyDelayEnabled = input.replyDelayEnabled;
	if (input.replyDelayMaxMs !== undefined) pacingPatch.replyDelayMaxMs = input.replyDelayMaxMs;
	if (input.stickerOnly !== undefined) triggerPatch.stickerOnly = input.stickerOnly;
	if (input.imageOnly !== undefined) triggerPatch.imageOnly = input.imageOnly;
	if (input.groupMentionMode !== undefined) triggerPatch.groupMentionMode = input.groupMentionMode;
	if (input.quietHours !== undefined) pacingPatch.quietHours = input.quietHours;
	if (input.antiRepetitionEnabled !== undefined) {
		humanizationPatch.antiRepetitionEnabled = input.antiRepetitionEnabled;
	}
	if (input.rhythmVarietyEnabled !== undefined) {
		humanizationPatch.rhythmVarietyEnabled = input.rhythmVarietyEnabled;
	}
	if (input.gateUndirectedGroupReply !== undefined) {
		gatePatch.undirectedGroupReply = input.gateUndirectedGroupReply;
	}
	if (input.gateAmbientGroupReply !== undefined) {
		gatePatch.ambientGroupReply = input.gateAmbientGroupReply;
	}

	let quietUntilMs: number | null | undefined;
	if (input.quietMinutes === 0) {
		quietUntilMs = null;
		pacingPatch.quietUntilMs = null;
	} else if (input.quietMinutes !== undefined) {
		quietUntilMs = nowMs + input.quietMinutes * 60_000;
		pacingPatch.quietUntilMs = quietUntilMs;
	}

	const patch: ConversationPolicyPatch = {
		...(Object.keys(triggerPatch).length === 0 ? {} : { trigger: triggerPatch }),
		...(Object.keys(pacingPatch).length === 0 ? {} : { pacing: pacingPatch }),
		...(Object.keys(gatePatch).length === 0 ? {} : { gate: gatePatch }),
		...(Object.keys(humanizationPatch).length === 0 ? {} : { humanization: humanizationPatch }),
	};
	return { patch, quietUntilMs };
}

function noteSummary(hook: PromptHook) {
	const tag = typeof hook.metadata.tag === "string" ? hook.metadata.tag : null;
	return {
		createdAtMs: hook.createdAtMs,
		createdBy: hook.createdBy,
		dedupeKey: hook.dedupeKey,
		expiresAtMs: hook.expiresAtMs,
		id: hook.id,
		kind: hook.kind,
		note: hook.prompt,
		startsAtMs: hook.startsAtMs,
		status: hook.status,
		tag,
		targetSessionId: hook.targetSessionId,
	};
}

/**
 * Self-adjustment and durable context-note tools for ordinary chat turns.
 *
 * Every tool resolves the invocation's own domain session and always writes there. The adjust
 * surface is a strict, bounded subset of chat behavior: access, capabilities, model selection,
 * allowlists, peer bots, and workspace delegation are deliberately unreachable.
 */
export function createChatSelfTuneToolsExtension(
	options: ChatSelfTuneToolsOptions,
): DurableExtension {
	const nowMs = (): number => (options.now ?? Date.now)();

	const audit = async (entry: AuditEntry): Promise<void> => {
		try {
			await options.audit?.(entry);
		} catch (error) {
			options.logger.warn("chat self-tune audit failed", {
				error: error instanceof Error ? error.message : String(error),
				tool: entry.action,
			});
		}
	};

	const run = async (
		conversationId: string,
		body: (session: ChatSelfTuneSession) => Promise<unknown>,
	): Promise<
		| { output: { text: string; type: "text" }[] }
		| { isError: true; output: { text: string; type: "text" }[] }
	> => {
		try {
			const session = await options.resolveSession(conversationId);
			if (session === undefined || session.chatKind === "workspace") {
				return failure(new Error(CHAT_ONLY_ERROR));
			}
			return text(await body(session));
		} catch (error) {
			return failure(error);
		}
	};

	const activeConversationNotes = async (sessionId: string): Promise<PromptHook[]> => {
		const hooks = await options.promptHooks.list({ includeFinished: false, sessionId });
		return hooks.filter(
			(hook) => hook.createdBy === AGENT_NOTE_CREATED_BY && hook.targetSessionId === sessionId,
		);
	};

	/** Active agent notes that apply to every conversation (no target session). */
	const activeGlobalNotes = async (): Promise<PromptHook[]> => {
		const hooks = await options.promptHooks.list({ includeFinished: false });
		return hooks.filter(
			(hook) => hook.createdBy === AGENT_NOTE_CREATED_BY && hook.targetSessionId === null,
		);
	};

	const activeNotes = async (
		sessionId: string,
		scope: "conversation" | "global" = "conversation",
	): Promise<PromptHook[]> =>
		scope === "global" ? await activeGlobalNotes() : await activeConversationNotes(sessionId);

	const addNote = async (input: Parameters<PromptHookService["add"]>[0]): Promise<PromptHook> => {
		try {
			return await options.promptHooks.add(input);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (input.dedupeKey === undefined || !message.includes("dedupe_key")) throw error;
			// A cancelled hook keeps its unique dedupe key. Keep the replacement tag in
			// metadata so tag-based list/remove/replace still work.
			const { dedupeKey: _dedupeKey, ...rest } = input;
			return await options.promptHooks.add(rest);
		}
	};

	const settingsGet = tool({
		description:
			"Read this chat's effective behavior settings (trigger, pacing, humanization, gate) plus the count of active agent context notes. Never exposes access, capabilities, models, or tool grants.",
		name: "chat_settings_get",
		parameters: z.toJSONSchema(z.strictObject({})),
		async execute(_args, api) {
			const conversationId = String(api.conversationId);
			return await run(conversationId, async (session) => {
				const [policy, conversationNotes, globalNotes] = await Promise.all([
					options.policy.effectivePolicy(session.sessionId),
					activeConversationNotes(session.sessionId),
					activeGlobalNotes(),
				]);
				return {
					...safeSettings(policy, conversationNotes.length, nowMs()),
					activeGlobalContextNotes: globalNotes.length,
					globalScopeAvailable: globalScopeAllowed(session),
				};
			});
		},
	});

	const settingsAdjust = tool({
		description:
			'Adjust chat behavior: posture preset, temporary quiet minutes, or bounded granular trigger/pacing/humanization/gate fields. Requires a non-empty reason. Cannot change access, capabilities, allowed tools, models, peer bots, or workspace delegation. Default scope is "conversation" (this chat only). Use scope="global" when a verified administrator in a private chat, or the WebUI console, gives a cross-chat behavioral preference that must become the default for every conversation (for example "以后所有群都多发表情包" or "以后说话统一简短点"); group chats and non-administrator private users are denied that scope.',
		name: "chat_settings_adjust",
		parameters: z.toJSONSchema(adjustSchema),
		async execute(args, api) {
			const conversationId = String(api.conversationId);
			return await run(conversationId, async (session) => {
				const input = adjustSchema.parse(args);
				const scope = input.scope ?? "conversation";
				if (scope === "global" && !globalScopeAllowed(session)) {
					await audit({
						action: "chat.self-tune",
						actorKind: "agent",
						payload: {
							chatKind: session.chatKind,
							conversationId: session.sessionId,
							reason: input.reason,
							scope,
						},
						result: "denied",
						targetId: session.sessionId,
						targetKind: "session",
					});
					throw new Error(GLOBAL_SCOPE_DENIED_ERROR);
				}
				const hasChange =
					input.posture !== undefined ||
					input.quietMinutes !== undefined ||
					GRANULAR_CHANGE_KEYS.some((key) => input[key] !== undefined);
				if (!hasChange) throw new Error("At least one chat setting change is required");
				const currentNowMs = nowMs();
				const { patch, quietUntilMs } = buildPatch(input, currentNowMs);
				const view = await options.policy.update({
					...(scope === "global" ? {} : { conversationId: session.sessionId }),
					policy: patch,
					scope,
				});
				// A global quiet deadline is not pushed into a single conversation's pacing lane.
				if (input.quietMinutes !== undefined && scope === "conversation") {
					try {
						options.onQuietUntilChanged?.(conversationId, quietUntilMs ?? null);
					} catch (error) {
						options.logger.warn("chat quiet deadline notification failed", {
							conversationId,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
				await audit({
					action: "chat.self-tune",
					actorKind: "agent",
					payload: {
						conversationId: session.sessionId,
						patch,
						reason: input.reason,
						scope,
					},
					result: "ok",
					targetId: session.sessionId,
					targetKind: "session",
				});
				const notes = await activeNotes(session.sessionId, scope);
				return safeSettings(view.policy, notes.length, currentNowMs);
			});
		},
	});

	const contextNote = tool({
		description:
			'Add, list, or remove durable agent context notes. Default scope is "conversation" (this chat only): `next_turn` fires once on the next turn, `ongoing` applies every turn until it expires. Use scope="global" when a verified administrator in a private chat, or the WebUI console, gives a cross-chat behavioral directive that must hold in every conversation (for example "以后所有群都多发表情包" or "以后说话统一简短点"); a global note is an ongoing rule for all chats that still respects each conversation\'s own capability/plugin toggles. Group chats and non-administrator private users are denied the global scope. A tag replaces the previous note with the same tag. System and restart hooks are never visible or removable here.',
		name: "chat_context_note",
		parameters: z.toJSONSchema(noteSchema),
		async execute(args, api) {
			const conversationId = String(api.conversationId);
			return await run(conversationId, async (session) => {
				const input = noteSchema.parse(args);
				const scope = input.scope ?? "conversation";
				if (scope === "global" && !globalScopeAllowed(session)) {
					await audit({
						action: "chat.context-note",
						actorKind: "agent",
						payload: {
							action: input.action,
							chatKind: session.chatKind,
							conversationId: session.sessionId,
							scope,
						},
						result: "denied",
						targetId: session.sessionId,
						targetKind: "session",
					});
					throw new Error(GLOBAL_SCOPE_DENIED_ERROR);
				}
				const isGlobal = scope === "global";
				const dedupeKeyFor = (tag: string): string =>
					isGlobal ? globalDedupeKey(tag) : `agent-note:${session.sessionId}:${tag}`;
				if (input.action === "list") {
					const notes = await activeNotes(session.sessionId, scope);
					return { count: notes.length, notes: notes.map(noteSummary) };
				}
				if (input.action === "remove") {
					const notes = await activeNotes(session.sessionId, scope);
					let target: PromptHook | undefined;
					if (input.id !== undefined) {
						target = notes.find((hook) => hook.id === input.id);
					}
					if (target === undefined && input.tag !== undefined) {
						const dedupeKey = dedupeKeyFor(input.tag);
						target =
							notes.find((hook) => hook.dedupeKey === dedupeKey) ??
							notes.find((hook) => hook.metadata.tag === input.tag);
					}
					if (target === undefined) {
						throw new Error(
							isGlobal
								? "No matching global agent context note"
								: "No matching agent context note in this chat",
						);
					}
					const cancelled = await options.promptHooks.cancel(target.id, "agent-note-removed");
					await audit({
						action: "chat.context-note",
						actorKind: "agent",
						payload: {
							action: "remove",
							conversationId: session.sessionId,
							hookId: target.id,
							scope,
							...(input.tag === undefined ? {} : { tag: input.tag }),
						},
						result: "ok",
						targetId: session.sessionId,
						targetKind: "session",
					});
					return { cancelled, removedId: target.id };
				}

				const note = input.note?.trim();
				if (note === undefined || note.length === 0) {
					throw new Error("note is required for add");
				}
				if (note.length > 600) throw new Error("note must be at most 600 characters");
				// A global note is an ongoing cross-chat directive: `context` hooks are consumed by
				// whichever conversation fires first, so a global rule must always be `runtime`.
				const mode = isGlobal ? "ongoing" : (input.mode ?? "next_turn");
				const kind = mode === "ongoing" ? "runtime" : "context";
				const currentNowMs = nowMs();
				const ttlMinutes =
					input.ttlMinutes ??
					(isGlobal ? GLOBAL_NOTE_DEFAULT_TTL_MINUTES : mode === "ongoing" ? 60 : 24 * 60);
				const dedupeKey = input.tag === undefined ? undefined : dedupeKeyFor(input.tag);
				if (input.tag !== undefined) {
					// A cancelled hook keeps its unique dedupe key, so also clear any earlier
					// active note that carries the same metadata tag.
					const tagMatches = (await activeNotes(session.sessionId, scope)).filter(
						(hook) => hook.metadata.tag === input.tag,
					);
					for (const previous of tagMatches) {
						await options.promptHooks.cancel(previous.id, "agent-note-replaced");
					}
				}
				if (dedupeKey !== undefined) {
					await options.promptHooks.cancelByDedupeKey(dedupeKey, "agent-note-replaced");
				}
				const notesBeforeAdd = await activeNotes(session.sessionId, scope);
				if (notesBeforeAdd.length >= MAX_ACTIVE_AGENT_NOTES) {
					throw new Error(
						`At most ${MAX_ACTIVE_AGENT_NOTES} active ${isGlobal ? "global " : ""}agent context notes are allowed; remove an old note first`,
					);
				}
				const hook = await addNote({
					createdBy: AGENT_NOTE_CREATED_BY,
					...(dedupeKey === undefined ? {} : { dedupeKey }),
					expiresAtMs: currentNowMs + ttlMinutes * 60_000,
					kind,
					metadata: {
						...(input.tag === undefined ? {} : { tag: input.tag }),
						...(isGlobal ? { scope: "global" } : {}),
					},
					prompt: note,
					sourceSessionId: session.sessionId,
					...(isGlobal ? {} : { targetSessionId: session.sessionId }),
				});
				await audit({
					action: "chat.context-note",
					actorKind: "agent",
					payload: {
						action: "add",
						conversationId: session.sessionId,
						hookId: hook.id,
						mode,
						scope,
						...(input.tag === undefined ? {} : { tag: input.tag }),
					},
					result: "ok",
					targetId: session.sessionId,
					targetKind: "session",
				});
				return { note: noteSummary(hook) };
			});
		},
	});

	return {
		name: CHAT_SELF_TUNE_TOOLS_EXTENSION_NAME,
		tools: [settingsGet, settingsAdjust, contextNote],
	};
}
