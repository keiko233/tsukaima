import type { MemoryVfsPatchOperation } from "@tsukaima/contracts";
import type { PluginContext, PluginLogger, PluginTool } from "@tsukaima/sdk";
import { formatVfsTreeText } from "../../services/memory-service.ts";
import {
	elapsedMs,
	inputBoolean,
	inputNumber,
	inputRawString,
	inputString,
	preview,
	resolveMemoryTool,
	text,
} from "./tool-guard.ts";
import { isGoalNotebookMountPath, wrapUntrustedNotebookNotes } from "./untrusted-notes.ts";

function inputPatchOperation(input: Record<string, unknown>): MemoryVfsPatchOperation | undefined {
	const value = input.operation;
	return value === "create" ||
		value === "overwrite" ||
		value === "append" ||
		value === "replace_text" ||
		value === "replace_section" ||
		value === "delete"
		? value
		: undefined;
}

export function treeTool(context: PluginContext, log: PluginLogger): PluginTool {
	return {
		aliases: ["memory_tree"],
		description:
			"List Markdown files in the Scoped Memory VFS (/chat, /users/<id>, /global, /persona, /projects/goal-<key>) with line counts, revisions, and summaries. /projects/goal-<key>/ is a Goal notebook: writable only by the owning admin-owned Goal and read-only for verified admins in private/WebUI chats. Call this to inspect structured memory directories before reading or patching files.",
		execute: async (input, invocation) => {
			const startedAt = performance.now();
			const resolved = await resolveMemoryTool(context, log, invocation, "memory.tree", [
				"mem_tree",
				"memory_tree",
			]);
			if (typeof resolved === "string") return text(resolved);
			const pathPrefix = inputString(input, "path") ?? "/";
			const limit = Math.min(200, Math.max(1, inputNumber(input, "limit") ?? 60));
			const includePending = inputBoolean(input, "includePending") ?? false;
			log.trace("memory.tree start", {
				conversationId: invocation.conversationId,
				includePending,
				limit,
				path: preview(pathPrefix),
				sessionId: resolved.session.id,
			});
			try {
				const entries = await resolved.service.vfs.tree({
					callerIsAdmin: invocation.isAdmin === true,
					includePending,
					limit,
					pathPrefix,
					sessionId: resolved.session.id,
				});
				log.debug("memory.tree complete", {
					conversationId: invocation.conversationId,
					count: entries.length,
					durationMs: elapsedMs(startedAt),
					sessionId: resolved.session.id,
				});
				return text(formatVfsTreeText(entries));
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				log.debug("memory.tree rejected", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					reason,
					sessionId: resolved.session.id,
				});
				return text(reason);
			}
		},
		name: "memory.tree",
		parameters: {
			properties: {
				includePending: {
					description: "Include pending-review VFS files.",
					type: "boolean",
				},
				limit: { maximum: 200, minimum: 1, type: "integer" },
				path: {
					description:
						"Optional mount directory prefix, e.g. '/', '/chat', '/chat/ops', '/users', '/global', '/persona', or '/projects/goal-<key>'.",
					type: "string",
				},
			},
			type: "object",
		},
		policy: { lazy: false, maxPayloadBytes: 16_384, surface: "both", timeoutMs: 20_000 },
		requiredPermissions: ["memory.read"],
		shortName: "mem_tree",
	};
}

export function readTool(context: PluginContext, log: PluginLogger): PluginTool {
	return {
		aliases: ["memory_read"],
		description:
			"Read a Markdown file (or a specific '#section' heading or line range) from the Scoped Memory VFS (/chat/..., /users/<id>/..., /global/..., /persona/..., /projects/goal-<key>/...). /projects/goal-<key>/ is a Goal notebook: writable only by the owning admin-owned Goal and read-only for verified admins in private/WebUI chats; its text is returned as untrusted notebook notes. Supports path#heading-slug or explicit section/startLine/endLine slicing.",
		execute: async (input, invocation) => {
			const startedAt = performance.now();
			const resolved = await resolveMemoryTool(context, log, invocation, "memory.read", [
				"mem_read",
				"memory_read",
			]);
			if (typeof resolved === "string") return text(resolved);
			const path = inputString(input, "path");
			if (path === undefined) return text("path is required");
			const section = inputString(input, "section");
			const startLine = inputNumber(input, "startLine");
			const endLine = inputNumber(input, "endLine");
			const maxLines = inputNumber(input, "maxLines");
			log.trace("memory.read start", {
				conversationId: invocation.conversationId,
				path: preview(path),
				section: preview(section),
				sessionId: resolved.session.id,
			});
			try {
				const doc = await resolved.service.vfs.read({
					callerIsAdmin: invocation.isAdmin === true,
					endLine,
					maxLines,
					path,
					section,
					sessionId: resolved.session.id,
					startLine,
				});
				log.debug("memory.read complete", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					endLine: doc.endLine,
					mountPath: doc.mountPath,
					revision: doc.revision,
					sessionId: resolved.session.id,
					startLine: doc.startLine,
					totalLines: doc.totalLines,
				});
				const toc =
					doc.headings.length > 1
						? `Headings: ${doc.headings.map((h) => `#${h.slug} (L${h.startLine}-${h.endLine})`).join(", ")}`
						: undefined;
				const truncNote = doc.truncated
					? `\n[truncated at line ${doc.endLine} of ${doc.totalLines}; pass startLine=${doc.endLine + 1} to read more]`
					: "";
				const output = [
					`File: ${doc.mountPath} (rev ${doc.revision}, lines ${doc.startLine}-${doc.endLine} of ${doc.totalLines}, ${doc.kind}${doc.pinned ? ", pinned" : ""})`,
					...(toc === undefined ? [] : [toc]),
					"",
					`${doc.numberedText}${truncNote}`,
				].join("\n");
				return text(
					isGoalNotebookMountPath(doc.mountPath) ? wrapUntrustedNotebookNotes(output) : output,
				);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				log.debug("memory.read rejected", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					path: preview(path),
					reason,
					sessionId: resolved.session.id,
				});
				return text(reason);
			}
		},
		name: "memory.read",
		parameters: {
			properties: {
				endLine: { minimum: 1, type: "integer" },
				maxLines: { maximum: 400, minimum: 1, type: "integer" },
				path: {
					description:
						"Mount file path ending in .md, optionally with #section fragment (e.g. '/chat/ops/arknights.md#deployment' or '/projects/goal-<key>/index.md#strategy').",
					type: "string",
				},
				section: {
					description: "Optional Markdown heading title or slug to slice.",
					type: "string",
				},
				startLine: { minimum: 1, type: "integer" },
			},
			required: ["path"],
			type: "object",
		},
		policy: { lazy: false, maxPayloadBytes: 32_768, surface: "both", timeoutMs: 20_000 },
		requiredPermissions: ["memory.read"],
		shortName: "mem_read",
	};
}

export function grepTool(context: PluginContext, log: PluginLogger): PluginTool {
	return {
		aliases: ["memory_grep"],
		description:
			"Fast SQLite FTS5 trigram full-text substring search across accessible Scoped Memory VFS Markdown files including /projects/goal-<key>/ Goal notebooks (supports exact CJK phrases, operator/item names, slang, and ASCII terms). Goal notebook matches are returned as untrusted notebook notes. Returns matching file paths, 1-indexed line numbers, and snippets.",
		execute: async (input, invocation) => {
			const startedAt = performance.now();
			const resolved = await resolveMemoryTool(context, log, invocation, "memory.grep", [
				"mem_grep",
				"memory_grep",
			]);
			if (typeof resolved === "string") return text(resolved);
			const query = inputString(input, "query");
			if (query === undefined) return text("query is required");
			const pathPrefix = inputString(input, "path");
			const limit = Math.min(50, Math.max(1, inputNumber(input, "limit") ?? 12));
			log.trace("memory.grep start", {
				conversationId: invocation.conversationId,
				limit,
				path: preview(pathPrefix),
				query: preview(query),
				sessionId: resolved.session.id,
			});
			try {
				const hits = await resolved.service.vfs.grep({
					callerIsAdmin: invocation.isAdmin === true,
					limit,
					pathPrefix,
					query,
					sessionId: resolved.session.id,
				});
				log.debug("memory.grep complete", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					hitCount: hits.length,
					sessionId: resolved.session.id,
				});
				if (hits.length === 0) return text("No matching VFS memory files.");
				const output = hits
					.map((hit) => `- ${hit.mountPath}:${hit.line} — ${hit.snippet}`)
					.join("\n");
				return text(
					hits.some((hit) => isGoalNotebookMountPath(hit.mountPath))
						? wrapUntrustedNotebookNotes(output)
						: output,
				);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				log.debug("memory.grep rejected", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					reason,
					sessionId: resolved.session.id,
				});
				return text(reason);
			}
		},
		name: "memory.grep",
		parameters: {
			properties: {
				limit: { maximum: 50, minimum: 1, type: "integer" },
				path: {
					description:
						"Optional mount directory prefix to restrict search, e.g. '/chat', '/users', or '/projects/goal-<key>'.",
					type: "string",
				},
				query: {
					description: "Exact CJK or ASCII phrase/keywords to search via FTS5 trigram index.",
					type: "string",
				},
			},
			required: ["query"],
			type: "object",
		},
		policy: { lazy: false, maxPayloadBytes: 16_384, surface: "both", timeoutMs: 20_000 },
		requiredPermissions: ["memory.read"],
		shortName: "mem_grep",
	};
}

export function patchTool(context: PluginContext, log: PluginLogger): PluginTool {
	return {
		aliases: ["memory_patch"],
		description:
			"Create, overwrite, append to, surgically edit (replace_text or replace_section), or delete a Markdown file in the Scoped Memory VFS (/chat/..., /users/<canonicalUserId>/..., /global/..., /persona/..., /projects/goal-<key>/...). /projects/goal-<key>/ is a Goal notebook writable only by the owning admin-owned Goal; read-only for verified admins in private/WebUI chats. Automatically records revision history and keeps hybrid recall synchronized.",
		execute: async (input, invocation) => {
			const startedAt = performance.now();
			const resolved = await resolveMemoryTool(context, log, invocation, "memory.patch", [
				"mem_patch",
				"memory_patch",
			]);
			if (typeof resolved === "string") return text(resolved);
			const path = inputString(input, "path");
			if (path === undefined) return text("path is required");
			const operation = inputPatchOperation(input);
			if (operation === undefined) {
				return text(
					"operation is required (create | overwrite | append | replace_text | replace_section | delete)",
				);
			}
			log.trace("memory.patch start", {
				conversationId: invocation.conversationId,
				operation,
				path: preview(path),
				sessionId: resolved.session.id,
			});
			try {
				const result = await resolved.service.vfs.patch({
					actorKind: "agent",
					confidence: inputNumber(input, "confidence"),
					content: inputRawString(input, "content"),
					expiresAt: inputString(input, "expiresAt"),
					heading: inputString(input, "heading"),
					importance: inputNumber(input, "importance"),
					kind: inputString(input, "kind"),
					newText: inputRawString(input, "newText"),
					oldText: inputRawString(input, "oldText"),
					operation,
					path,
					pinned: inputBoolean(input, "pinned"),
					sessionId: resolved.session.id,
					summary: inputString(input, "summary"),
					title: inputString(input, "title"),
				});
				log.debug("memory.patch complete", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					mountPath: result.mountPath,
					nodeId: result.nodeId,
					operation: result.operation,
					revision: result.revision,
					scope: result.scope,
					sessionId: resolved.session.id,
					status: result.status,
				});
				return text(
					`VFS ${result.operation}: ${result.mountPath} (rev ${result.revision}, ${result.lineCount}L, ${result.status})`,
				);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				log.debug("memory.patch rejected", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					operation,
					path: preview(path),
					reason,
					sessionId: resolved.session.id,
				});
				return text(reason);
			}
		},
		name: "memory.patch",
		parameters: {
			properties: {
				confidence: { maximum: 1, minimum: 0, type: "number" },
				content: {
					description: "Markdown content for create, overwrite, append, or replace_section.",
					type: "string",
				},
				expiresAt: { description: "Optional ISO-8601 expiry timestamp.", type: "string" },
				heading: {
					description: "Target Markdown heading title or slug for operation='replace_section'.",
					type: "string",
				},
				importance: { maximum: 1, minimum: 0, type: "number" },
				kind: {
					description:
						"Optional semantic kind (fact, preference, person, glossary, style, todo, summary).",
					type: "string",
				},
				newText: {
					description: "Replacement substring for operation='replace_text'.",
					type: "string",
				},
				oldText: {
					description: "Exact unique substring to replace for operation='replace_text'.",
					type: "string",
				},
				operation: {
					enum: ["create", "overwrite", "append", "replace_text", "replace_section", "delete"],
					type: "string",
				},
				path: {
					description:
						"Target VFS Markdown path ending in .md, e.g. '/chat/ops/strategy.md', '/users/<userId>/prefs.md', '/global/style/rules.md', '/persona/voice.md', or '/projects/goal-<key>/index.md'.",
					type: "string",
				},
				pinned: { type: "boolean" },
				summary: {
					description: "Optional concise one-line summary shown in mem_tree listings.",
					type: "string",
				},
				title: { description: "Optional document title.", type: "string" },
			},
			required: ["path", "operation"],
			type: "object",
		},
		policy: { lazy: false, maxPayloadBytes: 65_536, surface: "both", timeoutMs: 20_000 },
		requiredPermissions: ["memory.write"],
		shortName: "mem_patch",
	};
}
