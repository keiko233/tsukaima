import type { PluginContext, PluginLogger, PluginTool } from "@tsukaima/sdk";
import { MAX_EPISODE_READ_CHARS } from "../../services/memory/episode-sanitize.ts";
import {
	elapsedMs,
	inputNumber,
	inputRawString,
	inputString,
	preview,
	resolveMemoryTool,
	text,
} from "./tool-guard.ts";
import { wrapUntrustedEpisodeLog } from "./untrusted-notes.ts";

const EPISODE_SEARCH_ALIASES = ["episode_search", "memory_episode_search"] as const;
const EPISODE_READ_ALIASES = ["episode_read", "memory_episode_read"] as const;

export function episodeSearchTool(context: PluginContext, log: PluginLogger): PluginTool {
	return {
		aliases: [...EPISODE_SEARCH_ALIASES],
		description:
			"Search the lossless L2 episode archive (past conversation turns, archived tool outputs, and closed voice co-pilot transcripts) using dual CJK trigram + English stemmed full-text search. Read-only; available on chat and goal surfaces.",
		async execute(rawInput, invocation) {
			const startedAt = performance.now();
			const input = (rawInput ?? {}) as Record<string, unknown>;
			const query = inputRawString(input, "query")?.trim() ?? "";
			const toolName = inputString(input, "toolName");
			const after = inputString(input, "after");
			const before = inputString(input, "before");
			const limit = inputNumber(input, "limit");

			const resolved = await resolveMemoryTool(
				context,
				log,
				invocation,
				"memory.episode_search",
				EPISODE_SEARCH_ALIASES,
			);
			if (typeof resolved === "string") {
				return text(resolved);
			}
			if (
				resolved.session.kind === "workspace" ||
				resolved.session.kind === "coding" ||
				resolved.session.kind === "realtime"
			) {
				return text(
					`Episode search is denied on ${resolved.session.kind} sessions by surface isolation.`,
				);
			}

			const hits = await resolved.service.searchEpisodes({
				...(after === undefined ? {} : { after }),
				...(before === undefined ? {} : { before }),
				...(limit === undefined ? {} : { limit }),
				query,
				sessionId: resolved.session.id,
				...(toolName === undefined ? {} : { toolName }),
			});
			log.info("episode_search completed", {
				conversationId: resolved.session.id,
				durationMs: elapsedMs(startedAt),
				hits: hits.length,
				query: preview(query),
			});
			if (hits.length === 0) {
				return text("No matching archived episodes found in authorized scopes.");
			}
			const rendered = hits
				.map((hit, idx) =>
					wrapUntrustedEpisodeLog(hit.preview, {
						conversationId: hit.conversationId,
						episodeId: hit.episodeId,
						occurredAt: hit.occurredAt,
						roleSummary: `${idx + 1}. ${hit.roleSummary} (chars=${hit.charCount}, score=${hit.score})`,
						seqEnd: hit.seqEnd,
						seqStart: hit.seqStart,
						toolName: hit.toolName,
					}),
				)
				.join("\n\n");
			return text(rendered);
		},
		parameters: {
			additionalProperties: false,
			properties: {
				after: {
					description: "Optional lower-bound ISO-8601 timestamp filter (inclusive).",
					type: "string",
				},
				before: {
					description: "Optional upper-bound ISO-8601 timestamp filter (inclusive).",
					type: "string",
				},
				limit: {
					description: "Maximum episodes to return (1-20, default 10).",
					maximum: 20,
					minimum: 1,
					type: "integer",
				},
				query: {
					description:
						"Keywords, CJK phrase, error code, or identifier to match. Leave empty to list the most recent archived episodes.",
					type: "string",
				},
				toolName: {
					description: "Optional exact tool name filter (e.g. web_fetch).",
					type: "string",
				},
			},
			required: ["query"],
			type: "object",
		},
		name: "memory.episode_search",
		policy: {
			lazy: false,
			maxConcurrent: 4,
			surface: "both",
			timeoutMs: 10_000,
			visibility: "model",
		},
		requiredPermissions: ["memory.read"],
	};
}

export function episodeReadTool(context: PluginContext, log: PluginLogger): PluginTool {
	return {
		aliases: [...EPISODE_READ_ALIASES],
		description:
			"Read raw lossless content (or a paginated character slice) from an archived L2 episode by episodeId or (conversationId, seq). Output is wrapped in <untrusted-episode-log> as historical evidence.",
		async execute(rawInput, invocation) {
			const startedAt = performance.now();
			const input = (rawInput ?? {}) as Record<string, unknown>;
			const episodeId = inputString(input, "episodeId");
			const conversationId = inputString(input, "conversationId");
			const seq = inputNumber(input, "seq");
			const offset = inputNumber(input, "offset");
			const maxChars = inputNumber(input, "maxChars");

			const resolved = await resolveMemoryTool(
				context,
				log,
				invocation,
				"memory.episode_read",
				EPISODE_READ_ALIASES,
			);
			if (typeof resolved === "string") {
				return text(resolved);
			}
			if (
				resolved.session.kind === "workspace" ||
				resolved.session.kind === "coding" ||
				resolved.session.kind === "realtime"
			) {
				return text(
					`Episode read is denied on ${resolved.session.kind} sessions by surface isolation.`,
				);
			}
			if (episodeId === undefined && (conversationId === undefined || seq === undefined)) {
				return text("Error: provide either episodeId or both conversationId and seq.");
			}

			try {
				const result = await resolved.service.readEpisode({
					...(conversationId === undefined ? {} : { conversationId }),
					...(episodeId === undefined ? {} : { episodeId }),
					...(maxChars === undefined ? {} : { maxChars }),
					...(offset === undefined ? {} : { offset }),
					...(seq === undefined ? {} : { seq }),
					sessionId: resolved.session.id,
				});
				log.info("episode_read completed", {
					conversationId: resolved.session.id,
					durationMs: elapsedMs(startedAt),
					episodeId: result.episodeId,
					hasMore: result.hasMore,
					offset: result.offset,
				});
				return text(
					wrapUntrustedEpisodeLog(result.contentText, {
						conversationId: result.conversationId,
						episodeId: result.episodeId,
						hasMore: result.hasMore,
						nextOffset: result.nextOffset,
						occurredAt: result.occurredAt,
						offset: result.offset,
						roleSummary: result.roleSummary,
						seqEnd: result.seqEnd,
						seqStart: result.seqStart,
						toolName: result.toolName,
					}),
				);
			} catch (error) {
				return text(error instanceof Error ? error.message : String(error));
			}
		},
		parameters: {
			additionalProperties: false,
			properties: {
				conversationId: {
					description: "Conversation ID when looking up an episode by sequence number.",
					type: "string",
				},
				episodeId: {
					description: "Episode ID (e.g. ep_...) from episode_search or an archived tool pointer.",
					type: "string",
				},
				maxChars: {
					description: `Maximum characters to return in this slice (128-${MAX_EPISODE_READ_CHARS}, default 4000).`,
					maximum: MAX_EPISODE_READ_CHARS,
					minimum: 128,
					type: "integer",
				},
				offset: {
					description: "Zero-based character offset for reading subsequent slices (default 0).",
					minimum: 0,
					type: "integer",
				},
				seq: {
					description: "Harness log sequence number when episodeId is omitted.",
					minimum: 0,
					type: "integer",
				},
			},
			type: "object",
		},
		name: "memory.episode_read",
		policy: {
			lazy: false,
			maxConcurrent: 4,
			surface: "both",
			timeoutMs: 10_000,
			visibility: "model",
		},
		requiredPermissions: ["memory.read"],
	};
}
