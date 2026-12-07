import type { ConversationPolicy } from "@tsukaima/contracts";
import {
	pluginManifestSchema,
	providerSafeToolName,
	type PluginContext,
	type PluginLogger,
	type PluginTool,
	type ToolInvocationContext,
	type ToolResult,
	type TsukaimaPlugin,
} from "@tsukaima/sdk";
import { previewText } from "../logging.ts";
import {
	CHAT_HISTORY_SERVICE_BINDING,
	type ChatHistoryService,
} from "../services/chat-history-service.ts";
import {
	fetchGuardedMedia,
	MediaFetchError,
	type MediaFetchOptions,
} from "../services/media-fetch-guard.ts";

/**
 * Read-only web lookup for ordinary chat turns: the model can look up a meme, slang term,
 * abbreviation, or recent event it does not know instead of guessing or staying silent.
 *
 * Every request goes through the same DNS-pinned public-only fetch guard as inbound media, so
 * a model-supplied URL can never reach loopback, link-local metadata, or private networks.
 * The plugin is intentionally search-provider agnostic: an operator points it at any
 * OpenAI-compatible `/chat/completions` endpoint with a search-capable model.
 */

export const WEB_LOOKUP_PLUGIN_ID = "web-lookup";
export const WEB_LOOKUP_FETCH_BINDING = "tsukaima.webLookup.fetch";

const SEARCH_TOOL_NAME = "web-lookup.search";
const READ_TOOL_NAME = "web-lookup.read";
const MAX_PREVIEW_LENGTH = 120;
const MAX_QUERY_CHARS = 300;
const DEFAULT_SEARCH_LIMIT = 5;
const MAX_SEARCH_LIMIT = 10;
const DEFAULT_READ_CHARS = 4_000;
const MAX_READ_CHARS = 12_000;
const DEFAULT_TIMEOUT_SECONDS = 20;
const MAX_TIMEOUT_SECONDS = 60;
const DEFAULT_CACHE_TTL_SECONDS = 3_600;
const MAX_CACHE_TTL_SECONDS = 86_400;
const MAX_PAGE_BYTES = 1_000_000;
const SEARCH_CACHE_PREFIX = "search:";
const READ_CACHE_PREFIX = "read:";
const READ_ALLOWED_CONTENT_TYPES = [
	"application/json",
	"application/xhtml+xml",
	"text/html",
	"text/plain",
];

function toolsLogger(context: PluginContext): PluginLogger {
	return context.logger.child?.("tools") ?? context.logger;
}

function preview(value: string | undefined): string | undefined {
	return value === undefined ? undefined : previewText(value, MAX_PREVIEW_LENGTH);
}

function elapsedMs(startedAt: number): number {
	return Math.round(performance.now() - startedAt);
}

function text(value: string): ToolResult {
	return { content: [{ text: value, type: "text" }] };
}

function inputString(input: Record<string, unknown>, key: string): string | undefined {
	const value = input[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function inputNumber(input: Record<string, unknown>, key: string): number | undefined {
	const value = input[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readConfig(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

function allowlistMatches(toolName: string, allowlist: readonly string[]): boolean {
	const cleanSafe = providerSafeToolName(toolName);
	return allowlist.some((entry) => {
		if (entry === "*" || entry === toolName || entry === cleanSafe) return true;
		if (entry.endsWith(".*")) return toolName.startsWith(`${entry.slice(0, -2)}.`);
		return false;
	});
}

interface ResolvedLookupTool {
	readonly policy: ConversationPolicy;
	readonly session: { id: string; kind: string };
}

async function resolveLookupTool(
	context: PluginContext,
	log: PluginLogger,
	invocation: ToolInvocationContext,
	toolName: string,
): Promise<ResolvedLookupTool | string> {
	const service = context.dependencies?.get<ChatHistoryService>(CHAT_HISTORY_SERVICE_BINDING);
	const durableConversationId = invocation.conversationId;
	if (service === undefined) {
		log.warn("web lookup tool denied", {
			conversationId: durableConversationId,
			reason: "service_unavailable",
			tool: toolName,
		});
		return "Web lookup is not available.";
	}
	if (durableConversationId === undefined) {
		log.warn("web lookup tool denied", { reason: "conversation_missing", tool: toolName });
		return "Web lookup requires a conversation.";
	}
	const session = await service.sessionByDurableId(durableConversationId);
	if (session === undefined) {
		log.warn("web lookup tool denied", {
			conversationId: durableConversationId,
			reason: "session_missing",
			tool: toolName,
		});
		return "Conversation not found.";
	}
	// Web lookup is a chat-surface capability. Workspace agents already have their own network
	// tooling, and task/plugin surfaces must not gain an outbound fetch path from here.
	if (session.kind !== "private" && session.kind !== "group" && session.kind !== "webui") {
		log.warn("web lookup tool denied", {
			conversationId: durableConversationId,
			reason: "not_chat_surface",
			sessionId: session.id,
			tool: toolName,
		});
		return "Web lookup is not available in this session.";
	}
	const policy = await service.policyForConversation(session.id);
	if (policy === undefined) {
		log.warn("web lookup tool denied", {
			conversationId: durableConversationId,
			reason: "policy_missing",
			sessionId: session.id,
			tool: toolName,
		});
		return "Conversation policy not available.";
	}
	const allowedTools = policy.pacing.allowedTools;
	if (allowedTools !== undefined && !allowlistMatches(toolName, allowedTools)) {
		log.warn("web lookup tool denied", {
			conversationId: durableConversationId,
			reason: "conversation_tool_denied",
			sessionId: session.id,
			tool: toolName,
		});
		await context.audit?.record({
			action: "web-lookup.tool.denied",
			actorKind: "agent",
			payload: { conversationId: session.id, reason: "conversation_tool_denied", tool: toolName },
			result: "denied",
			targetKind: "web-lookup",
		});
		return "Web lookup is not allowed in this conversation.";
	}
	return { policy, session };
}

export interface WebLookupSettings {
	readonly apiKey: string | undefined;
	readonly baseUrl: string | undefined;
	readonly cacheTtlMs: number;
	readonly enabled: boolean;
	readonly fetch: MediaFetchOptions | undefined;
	readonly model: string | undefined;
	readonly searchLimit: number;
	readonly timeoutMs: number;
}

function readBoolean(value: unknown, fallback: boolean): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		if (value === "true") return true;
		if (value === "false") return false;
	}
	return fallback;
}

function readInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
	const parsed = typeof value === "string" ? Number(value) : value;
	if (typeof parsed !== "number" || !Number.isFinite(parsed)) return fallback;
	return Math.min(maximum, Math.max(minimum, Math.round(parsed)));
}

function readString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Resolve effective settings from the plugin settings store (environment fallbacks included). */
export function readWebLookupSettings(
	config: Record<string, unknown>,
	fetchOptions: MediaFetchOptions | undefined = undefined,
): WebLookupSettings {
	return {
		apiKey: readString(config.apiKey),
		baseUrl: readString(config.baseUrl),
		cacheTtlMs:
			readInteger(config.cacheTtlSeconds, DEFAULT_CACHE_TTL_SECONDS, 0, MAX_CACHE_TTL_SECONDS) *
			1_000,
		enabled: readBoolean(config.enabled, true),
		fetch: fetchOptions,
		model: readString(config.model),
		searchLimit: readInteger(config.searchLimit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT),
		timeoutMs:
			readInteger(config.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS, 5, MAX_TIMEOUT_SECONDS) * 1_000,
	};
}

/** Endpoint paths a configured base URL may already include. */
function completionsUrl(baseUrl: string): string {
	const trimmed = baseUrl.replace(/\/+$/u, "");
	return trimmed.endsWith("/chat/completions") ? trimmed : `${trimmed}/chat/completions`;
}

export interface WebLookupResult {
	readonly answer: string;
	readonly citations: readonly string[];
}

/**
 * Ask the configured search-capable model about one query. The model is instructed to answer
 * plainly and cite the URLs it used, so the caller can show or follow up on them.
 */
export async function searchWeb(
	settings: WebLookupSettings,
	query: string,
	signal?: AbortSignal,
): Promise<WebLookupResult> {
	if (settings.baseUrl === undefined || settings.model === undefined) {
		throw new Error("Web lookup is not configured");
	}
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (settings.apiKey !== undefined) headers.authorization = `Bearer ${settings.apiKey}`;
	const response = await fetch(completionsUrl(settings.baseUrl), {
		body: JSON.stringify({
			messages: [
				{
					content: [
						"You are a lookup assistant for a chat bot that needs to understand internet culture.",
						"Answer in the language of the query. Explain what the term, meme, abbreviation, or event means, where it comes from, and how people actually use it in chat.",
						"Keep it under 200 words, plain text, no markdown headings or bullet lists.",
						"If you are not sure or the term is not real, say so plainly instead of inventing an origin.",
						"End with a line `Sources: <url>, <url>` listing the URLs you actually used, or `Sources: none`.",
					].join("\n"),
					role: "system",
				},
				{ content: query.slice(0, MAX_QUERY_CHARS), role: "user" },
			],
			model: settings.model,
			temperature: 0.2,
		}),
		headers,
		method: "POST",
		...(signal === undefined ? {} : { signal }),
	});
	if (!response.ok) {
		throw new Error(`Lookup endpoint returned ${response.status}`);
	}
	const payload = (await response.json()) as {
		readonly choices?: readonly { readonly message?: { readonly content?: unknown } }[];
	};
	const content = payload.choices?.[0]?.message?.content;
	if (typeof content !== "string" || content.trim().length === 0) {
		throw new Error("Lookup endpoint returned an empty answer");
	}
	return splitCitations(content.trim());
}

/** Split the trailing `Sources:` line from the answer body. */
export function splitCitations(answer: string): WebLookupResult {
	const lines = answer.split("\n");
	const citations: string[] = [];
	while (lines.length > 0) {
		const last = lines.at(-1)?.trim() ?? "";
		if (!/^sources\s*:/iu.test(last)) break;
		lines.pop();
		const value = last.replace(/^sources\s*:/iu, "").trim();
		if (value.toLowerCase() !== "none") {
			for (const candidate of value.split(/[\s,]+/u)) {
				const url = candidate.trim();
				if (/^https?:\/\/\S+$/iu.test(url) && !citations.includes(url)) citations.push(url);
			}
		}
	}
	return { answer: lines.join("\n").trim(), citations };
}

/** Strip markup, scripts, and collapsed whitespace so a page reads as plain text. */
export function htmlToText(html: string): string {
	return html
		.replace(/<!--[\s\S]*?-->/gu, " ")
		.replace(/<(script|style|noscript|template|svg|iframe)\b[\s\S]*?<\/\1>/giu, " ")
		.replace(/<br\s*\/?>/giu, "\n")
		.replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/giu, "\n")
		.replace(/<[^>]+>/gu, " ")
		.replace(/&nbsp;/giu, " ")
		.replace(/&amp;/giu, "&")
		.replace(/&lt;/giu, "<")
		.replace(/&gt;/giu, ">")
		.replace(/&quot;/giu, '"')
		.replace(/&#39;|&apos;/giu, "'")
		.replace(/[ \t\f\v]+/gu, " ")
		.replace(/\s*\n\s*/gu, "\n")
		.replace(/\n{3,}/gu, "\n\n")
		.trim();
}

/** Fetch one public page through the guarded fetcher and return readable text. */
export async function readWebPage(
	settings: WebLookupSettings,
	url: string,
	signal?: AbortSignal,
): Promise<{ readonly finalUrl: string; readonly text: string }> {
	const fetched = await fetchGuardedMedia(url, {
		...settings.fetch,
		policy: {
			allowedContentTypes: READ_ALLOWED_CONTENT_TYPES,
			maxBytes: MAX_PAGE_BYTES,
			maxRedirects: 2,
			timeoutMs: settings.timeoutMs,
		},
	});
	if (signal?.aborted === true) throw new Error("Lookup aborted");
	const decoded = new TextDecoder("utf-8", { fatal: false }).decode(fetched.bytes);
	return { finalUrl: fetched.finalUrl, text: htmlToText(decoded) };
}

function cacheKey(prefix: string, value: string): string {
	return `${prefix}${value.trim().toLowerCase().slice(0, MAX_QUERY_CHARS)}`;
}

function searchTool(context: PluginContext, log: PluginLogger): PluginTool {
	return {
		description:
			"Look up something on the public web: an unfamiliar meme, slang term, abbreviation, internet reference, or recent event. Use it silently before replying when the chat uses a term you do not actually know; never announce the lookup in your reply.",
		execute: async (input, invocation) => {
			const startedAt = performance.now();
			const query = inputString(input, "query");
			const resolved = await resolveLookupTool(context, log, invocation, SEARCH_TOOL_NAME);
			if (typeof resolved === "string") return text(resolved);
			if (query === undefined) return text("query is required");
			const settings = readWebLookupSettings(
				readConfig(await context.settings?.get()),
				context.dependencies?.get<MediaFetchOptions>(WEB_LOOKUP_FETCH_BINDING),
			);
			if (!settings.enabled) {
				log.debug("web-lookup.search skipped", {
					conversationId: invocation.conversationId,
					reason: "disabled",
					sessionId: resolved.session.id,
				});
				return text("Web lookup is disabled.");
			}
			if (settings.baseUrl === undefined || settings.model === undefined) {
				log.debug("web-lookup.search unavailable", {
					conversationId: invocation.conversationId,
					reason: "unconfigured",
					sessionId: resolved.session.id,
				});
				return text("Web lookup is not configured; answer from what you already know.");
			}
			log.trace("web-lookup.search start", {
				conversationId: invocation.conversationId,
				query: preview(query),
				sessionId: resolved.session.id,
			});
			const key = cacheKey(SEARCH_CACHE_PREFIX, query);
			const cached =
				settings.cacheTtlMs > 0
					? await context.cache?.get<WebLookupResult>(key).catch(() => undefined)
					: undefined;
			if (cached !== undefined) {
				log.debug("web-lookup.search cache hit", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					sessionId: resolved.session.id,
				});
				return text(renderSearchResult(query, cached));
			}
			try {
				const result = await searchWeb(settings, query, invocation.signal);
				if (settings.cacheTtlMs > 0) {
					await context.cache
						?.set(key, result, { ttlMs: settings.cacheTtlMs })
						.catch(() => undefined);
				}
				log.debug("web-lookup.search complete", {
					citationCount: result.citations.length,
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					sessionId: resolved.session.id,
				});
				return text(renderSearchResult(query, result));
			} catch (error) {
				log.warn("web-lookup.search failed", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					error: error instanceof Error ? error.message : String(error),
					sessionId: resolved.session.id,
				});
				return text("Web lookup failed; answer from what you already know.");
			}
		},
		name: SEARCH_TOOL_NAME,
		parameters: {
			properties: {
				query: {
					description:
						"What to look up, in the language of the chat. Include the term itself plus enough context (platform, fandom, or field) to disambiguate it.",
					type: "string",
				},
			},
			required: ["query"],
			type: "object",
		},
		policy: { lazy: false, maxPayloadBytes: 8_192, surface: "chat", timeoutMs: 30_000 },
		requiredPermissions: ["tools"],
	};
}

function renderSearchResult(query: string, result: WebLookupResult): string {
	const lines = [`Lookup for "${query}":`, result.answer];
	if (result.citations.length > 0) lines.push(`Sources: ${result.citations.join(", ")}`);
	return lines.join("\n");
}

function readTool(context: PluginContext, log: PluginLogger): PluginTool {
	return {
		description:
			"Read one public web page as plain text (for example a source returned by web-lookup.search). Only public HTTP(S) pages can be read.",
		execute: async (input, invocation) => {
			const startedAt = performance.now();
			const url = inputString(input, "url");
			const resolved = await resolveLookupTool(context, log, invocation, READ_TOOL_NAME);
			if (typeof resolved === "string") return text(resolved);
			if (url === undefined) return text("url is required");
			const settings = readWebLookupSettings(
				readConfig(await context.settings?.get()),
				context.dependencies?.get<MediaFetchOptions>(WEB_LOOKUP_FETCH_BINDING),
			);
			if (!settings.enabled) return text("Web lookup is disabled.");
			const limit = Math.min(
				MAX_READ_CHARS,
				Math.max(200, inputNumber(input, "maxChars") ?? DEFAULT_READ_CHARS),
			);
			log.trace("web-lookup.read start", {
				conversationId: invocation.conversationId,
				sessionId: resolved.session.id,
				url: preview(url),
			});
			const key = cacheKey(READ_CACHE_PREFIX, url);
			const cached =
				settings.cacheTtlMs > 0
					? await context.cache?.get<{ finalUrl: string; text: string }>(key).catch(() => undefined)
					: undefined;
			try {
				const page = cached ?? (await readWebPage(settings, url, invocation.signal));
				if (cached === undefined && settings.cacheTtlMs > 0) {
					await context.cache
						?.set(key, page, { ttlMs: settings.cacheTtlMs })
						.catch(() => undefined);
				}
				log.debug("web-lookup.read complete", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					sessionId: resolved.session.id,
				});
				const body = page.text.length <= limit ? page.text : `${page.text.slice(0, limit)}…`;
				return text(`${page.finalUrl}\n${body.length === 0 ? "(no readable text)" : body}`);
			} catch (error) {
				const reason =
					error instanceof MediaFetchError ? `${error.code}: ${error.message}` : String(error);
				log.warn("web-lookup.read failed", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					error: reason,
					sessionId: resolved.session.id,
				});
				return text("That page could not be read.");
			}
		},
		name: READ_TOOL_NAME,
		parameters: {
			properties: {
				maxChars: {
					description: "Maximum characters of page text to return.",
					maximum: MAX_READ_CHARS,
					minimum: 200,
					type: "integer",
				},
				url: { description: "Public http(s) URL to read.", type: "string" },
			},
			required: ["url"],
			type: "object",
		},
		policy: { lazy: false, maxPayloadBytes: 16_384, surface: "chat", timeoutMs: 30_000 },
		requiredPermissions: ["tools"],
	};
}

export const webLookupPlugin: TsukaimaPlugin = {
	manifest: pluginManifestSchema.parse({
		apiVersion: "1",
		configEnv: {
			apiKey: "TSUKAIMA_WEB_LOOKUP_API_KEY",
			baseUrl: "TSUKAIMA_WEB_LOOKUP_BASE_URL",
			model: "TSUKAIMA_WEB_LOOKUP_MODEL",
		},
		configSchema: {
			properties: {
				apiKey: {
					description: "API key for the lookup endpoint. Stored as a secret.",
					title: "Lookup API key",
					type: "string",
				},
				baseUrl: {
					description:
						"OpenAI-compatible base URL of a search-capable model, for example https://api.tavily.com/v1 or a Perplexity-compatible endpoint.",
					title: "Lookup base URL",
					type: "string",
				},
				cacheTtlSeconds: {
					description: "How long a lookup answer is reused. 0 disables caching.",
					maximum: MAX_CACHE_TTL_SECONDS,
					minimum: 0,
					title: "Cache TTL (seconds)",
					type: "integer",
				},
				enabled: {
					default: true,
					description: "Turn the web lookup tools off without uninstalling the plugin.",
					title: "Enabled",
					type: "boolean",
				},
				model: {
					description: "Model id of the search-capable model at the base URL.",
					title: "Lookup model",
					type: "string",
				},
				searchLimit: {
					description: "Preferred number of sources per lookup.",
					maximum: MAX_SEARCH_LIMIT,
					minimum: 1,
					title: "Sources per lookup",
					type: "integer",
				},
				timeoutSeconds: {
					description: "Timeout for one lookup or page read.",
					maximum: MAX_TIMEOUT_SECONDS,
					minimum: 5,
					title: "Timeout (seconds)",
					type: "integer",
				},
			},
			type: "object",
		},
		kind: "builtin",
		name: WEB_LOOKUP_PLUGIN_ID,
		permissions: ["tools", "audit.write", "cache.read", "cache.write"],
		secretKeys: ["apiKey"],
		version: "0.1.0",
	}),
	setup(context) {
		const log = toolsLogger(context);
		const tools = [searchTool(context, log), readTool(context, log)];
		for (const tool of tools) context.tools.register(tool);
		context.logger.info("web lookup plugin ready", {
			count: tools.length,
			tools: tools.map((tool) => tool.name),
		});
	},
};
