import { and, sql, type SQL } from "drizzle-orm";
import {
	messagePartSchema,
	type ConversationGatePolicy,
	type MessagePart,
} from "@tsukaima/contracts";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type { Logger } from "../../logging.ts";
import type { ConversationPolicyService } from "../conversation-policy.ts";
import type { OneBotAdminConfig } from "../im-caller-context.ts";
import { parseWarmState } from "../memory-consolidation.ts";
import type { MemoryService } from "../memory-service.ts";

export const DEFAULT_PERSONA_BUDGET_CHARS = 12_000;
export const DEFAULT_TURN_BUDGET_CHARS = 6_000;
export const DEFAULT_OBSERVATION_LIMIT = 20;
export const OBSERVATION_SNIPPET_LIMIT = 200;
export const COMPACTION_MAX_TOKENS = 2_048;
export const DEFAULT_MEMORY_TOP_K = 10;
export const MEDIA_UNDERSTANDING_LOOKBACK_MESSAGES = 8;
export const RECALL_QUERY_MESSAGE_LIMIT = 6;
export const MEMORY_SNIPPET_LIMIT = 180;
export const QA_SNIPPET_LIMIT = 200;
export const PERSONA_TRUNCATION_NOTE = "[persona truncated to fit the context budget]";
export const MEMORY_TRUNCATION_NOTE = "[memories truncated to fit the context budget]";
export const WARM_HEADER = "Conversation state:";
export const QA_HEADER = "You answered similar questions here before; stay consistent:";
export const LONG_TERM_HEADER = "Known memories, most relevant first:";
export const VFS_TOC_HEADER =
	"Pinned Memory VFS files (read with mem_read or edit with mem_patch):";
export const BEHAVIORAL_DIRECTIVES_HEADER =
	"Always-on behavior rules from shared memory (apply to every conversation unless a conversation-level capability or plugin toggle says otherwise):";
export const MAX_BEHAVIORAL_DIRECTIVES = 6;
export const BEHAVIORAL_DIRECTIVES_BUDGET_CHARS = 800;
export const OBSERVATION_HEADER =
	"Recent messages in this group, oldest first (you = your own messages):";
export const CHAT_OBSERVATION_HEADER =
	"Recent messages in this chat, oldest first (you = your own messages):";
export const SELF_LABEL = "(you)";
export const STICKER_HINTS_HEADER =
	"Sticker captions you can send (call sticker-meme.send with query or emotion when one fits; never write sticker markers in your reply):";
export const STICKER_HINT_MAX_ITEMS = 3;
export const STICKER_CAPTION_MAX_CHARS = 32;
export const STICKER_PROMPT_MAX_CHARS = 1_000;
export const LIVE_REPLY_GUIDE =
	"Live reply mechanics: the runtime never sends automatic progress or background-delegation notices for you. Before a slow or external tool call, or when handing work off to a background workspace or sandbox, decide yourself whether to send one brief natural line in your own voice or stay silent. Stay silent for background memory, sticker lookup, and todo tools. If a channel send tool already posted your message or result to this chat, never repeat, summarize, or write an internal delivery confirmation in the final reply—your final text goes directly to the chat user, so stay silent with TSUKAIMA_LURK unless you have genuinely new content for the user.";

export interface RunSpeaker {
	readonly name?: string;
	readonly userId: string;
}

export interface PlatformSpeaker {
	readonly name?: string;
	readonly platformId: string;
}

export interface RunSpeakers {
	readonly name: string | undefined;
	readonly platformSpeakers: readonly PlatformSpeaker[];
	readonly speakers: readonly RunSpeaker[];
	readonly text: string;
	readonly userId: string | undefined;
}

export interface ResolvedContextSession {
	readonly channelId: string | null;
	readonly chatKind: string;
	readonly chatObjectId: string | null;
	readonly platformConversationId: string | null;
	readonly sessionId: string;
}

export interface ContextCompletionRequest {
	readonly maxTokens: number;
	readonly model?: { readonly modelId: string; readonly providerId: string };
	readonly prompt: string;
	readonly signal?: AbortSignal;
	readonly system: string;
}

export interface StickerPolicyState {
	readonly enabled: boolean;
	readonly hasStickers?: boolean;
	readonly prompt?: string;
	readonly promptEnabled: boolean;
}

export interface ChatCapabilitySwitches {
	readonly chatHistoryEnabled?: boolean;
	readonly memoryEnabled?: boolean;
	readonly promptAgentAccess?: boolean;
}

export interface StickerHintsPayload {
	readonly captions?: readonly string[];
	readonly packs?: readonly { readonly itemCount: number; readonly name: string }[];
	readonly prompt?: string;
}

export interface DrizzleContextProviderOptions {
	readonly renderSystem?: (conversationId: string) => Promise<string | undefined>;
	readonly renderPrompt?: (key: "chat-compaction") => Promise<string>;
	readonly completeText?: (request: ContextCompletionRequest) => Promise<string | undefined>;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly logger: Logger;
	readonly personaBudgetChars?: number;
	readonly turnBudgetChars?: number;
	readonly observationLimit?: number;
	readonly timeZone?: string;
	readonly memoryTopK?: number;
	readonly policyService?: ConversationPolicyService;
	readonly memoryService?: MemoryService;
	readonly stickerCaptions?: () => Promise<readonly string[] | undefined>;
	readonly stickerHints?: () => Promise<StickerHintsPayload | undefined>;
	readonly skillCatalog?: (
		surface: "chat" | "workspace",
		isAdmin: boolean,
	) => Promise<string | undefined>;
	readonly resolveAdminCaller?: (conversationId: string) => Promise<boolean>;
	readonly onebotAdminConfig?: () => Promise<OneBotAdminConfig | undefined>;
	readonly mediaGenerationHints?: () => Promise<string | undefined>;
	readonly mediaUnderstandingHints?: (input: {
		readonly modelInputs: readonly string[] | undefined;
		readonly parts: readonly MessagePart[];
	}) => Promise<string | undefined>;
	readonly activeModelInputs?: () => Promise<readonly string[] | undefined>;
	readonly activeTasksHint?: (durableConversationId: string) => Promise<string | undefined>;
	readonly workspaceModelHints?: () => Promise<string | undefined>;
	readonly deviceControlHints?: () => Promise<string | undefined>;
	readonly stickerPolicy?: () => Promise<StickerPolicyState | undefined>;
	readonly capabilitySwitches?: () => Promise<ChatCapabilitySwitches | undefined>;
	readonly usesDecisionModel?: (policy: ConversationGatePolicy) => Promise<boolean>;
}

export interface ContextMemoryInspectionItem {
	readonly id: string | null;
	readonly kind: string;
	readonly scope: string;
	readonly summary: string;
	readonly tier: "recent" | "warm" | "long-term";
}

export interface ContextInspectionDetails {
	readonly memories: {
		readonly enabled: boolean;
		readonly items: ContextMemoryInspectionItem[];
		readonly recentCount: number;
		readonly warmTopics: string[];
	};
	readonly personaName: string | null;
}

export interface ContextRuntimeDeps {
	readonly activeModelInputs: DrizzleContextProviderOptions["activeModelInputs"];
	readonly activeTasksHint: DrizzleContextProviderOptions["activeTasksHint"];
	readonly capabilitySwitches: DrizzleContextProviderOptions["capabilitySwitches"];
	readonly completeText: DrizzleContextProviderOptions["completeText"];
	readonly database: () => TsukaimaDatabase | undefined;
	readonly logger: Logger;
	readonly mediaGenerationHints: DrizzleContextProviderOptions["mediaGenerationHints"];
	readonly mediaUnderstandingHints: DrizzleContextProviderOptions["mediaUnderstandingHints"];
	readonly memoryBudget: number;
	readonly memoryService: MemoryService;
	readonly memoryTopK: number;
	readonly observationLimit: number;
	readonly onebotAdminConfig: DrizzleContextProviderOptions["onebotAdminConfig"];
	readonly personaBudget: number;
	readonly policyService: ConversationPolicyService;
	readonly renderPrompt: DrizzleContextProviderOptions["renderPrompt"];
	readonly renderSystem: DrizzleContextProviderOptions["renderSystem"];
	readonly resolveAdminCaller: DrizzleContextProviderOptions["resolveAdminCaller"];
	readonly skillCatalog: DrizzleContextProviderOptions["skillCatalog"];
	readonly stickerCaptions: DrizzleContextProviderOptions["stickerCaptions"];
	readonly stickerHints: DrizzleContextProviderOptions["stickerHints"];
	readonly stickerPolicy: DrizzleContextProviderOptions["stickerPolicy"];
	readonly timeZone: string | undefined;
	readonly turnBudget: number;
	readonly deviceControlHints: DrizzleContextProviderOptions["deviceControlHints"];
	readonly usesDecisionModel: DrizzleContextProviderOptions["usesDecisionModel"];
	readonly workspaceModelHints: DrizzleContextProviderOptions["workspaceModelHints"];
}

export const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

export function timeZoneOptions(timeZone: string | undefined): { readonly timeZone?: string } {
	return timeZone === undefined ? {} : { timeZone };
}

export function parseParts(partsJson: string | null): readonly MessagePart[] {
	if (partsJson === null) return [];
	try {
		const parsed = JSON.parse(partsJson) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.flatMap((entry) => {
			const checked = messagePartSchema.safeParse(entry);
			return checked.success ? [checked.data] : [];
		});
	} catch {
		return [];
	}
}

export function truncateChars(text: string, max: number, note: string): string {
	if (text.length <= max) return text;
	const suffix = `\n${note}`;
	if (suffix.length >= max) return suffix.slice(0, max);
	return `${text.slice(0, max - suffix.length)}${suffix}`;
}

export function personaText(persona: {
	readonly name: string;
	readonly prompt: string;
	readonly summary: string;
}): string | undefined {
	const prompt = persona.prompt.trim();
	if (prompt.length > 0) return prompt;
	const summary = persona.summary.trim();
	if (summary.length > 0) return `${persona.name}: ${summary}`;
	return persona.name.trim().length > 0 ? persona.name.trim() : undefined;
}

export function snippet(text: string, limit: number): string {
	return text.replace(/\s+/gu, " ").trim().slice(0, limit);
}

export function isSelfPokeNotice(rawRefJson: string | null): boolean {
	if (rawRefJson === null) return false;
	try {
		const parsed: unknown = JSON.parse(rawRefJson);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
		const notice = parsed as { isSelfTarget?: unknown; noticeType?: unknown };
		return notice.noticeType === "poke" && notice.isSelfTarget === true;
	} catch {
		return false;
	}
}

export function observationSpeaker(displayName: string | null, platformId: string | null): string {
	const id = platformId?.trim();
	const name = displayName?.trim() || id || "Unknown";
	return id === undefined || id.length === 0 || id === name ? name : `${name}(${id})`;
}

export function combine(conditions: readonly (SQL | undefined)[]): SQL {
	const filtered = conditions.filter((condition): condition is SQL => condition !== undefined);
	if (filtered.length === 0) return sql`1 = 1`;
	return and(...filtered) ?? sql`1 = 1`;
}

export function isWarmStateRow(memory: {
	readonly dedupeKey: string | null;
	readonly evidenceJson: string | null;
	readonly kind: string;
}): boolean {
	if (memory.kind !== "summary") return false;
	if (memory.dedupeKey?.startsWith("warm:") === true) return true;
	if (memory.evidenceJson === null || memory.evidenceJson.trim().length === 0) return false;
	try {
		return parseWarmState(JSON.parse(memory.evidenceJson)) !== undefined;
	} catch {
		return false;
	}
}
