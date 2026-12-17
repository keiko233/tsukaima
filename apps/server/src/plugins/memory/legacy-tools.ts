import type { PluginContext, PluginLogger, PluginTool } from "@tsukaima/sdk";
import {
	effectiveWrite,
	elapsedMs,
	inputNumber,
	inputScope,
	inputString,
	MAX_RECALL_LIMIT,
	preview,
	resolveMemoryTool,
	text,
} from "./tool-guard.ts";

export function recallTool(context: PluginContext, log: PluginLogger): PluginTool {
	return {
		description:
			"Proactively query long-term memories (facts, persona notes, learned memes/glossary, preferences, people) by keywords and/or kind/scope. Returns matching memory IDs for update or deletion.",
		execute: async (input, invocation) => {
			const startedAt = performance.now();
			const query = inputString(input, "query") ?? "";
			const kind = inputString(input, "kind");
			const scope = inputScope(input);
			const requested = inputNumber(input, "limit");
			const limit = Math.min(MAX_RECALL_LIMIT, Math.max(1, requested ?? 8));
			const resolved = await resolveMemoryTool(context, log, invocation, "memory.recall");
			if (typeof resolved === "string") return text(resolved);
			log.trace("memory.recall start", {
				conversationId: invocation.conversationId,
				kind,
				limit,
				query: preview(query),
				scope,
				sessionId: resolved.session.id,
			});
			const ranked = await resolved.service.recordSearch(resolved.session.id, query, limit * 2, {
				...(kind === undefined ? {} : { kind }),
				...(scope === undefined ? {} : { scope }),
			});
			const visible = ranked
				.filter(
					(entry) =>
						resolved.policy.sharedMemoryEnabled !== false || entry.memory.visibility !== "shared",
				)
				.slice(0, limit);
			log.debug("memory.recall complete", {
				candidateCount: ranked.length,
				conversationId: invocation.conversationId,
				durationMs: elapsedMs(startedAt),
				limit,
				resultCount: visible.length,
				sessionId: resolved.session.id,
			});
			if (visible.length === 0) return text("No relevant memories.");
			return text(
				visible
					.map(
						(entry) =>
							`- [id:${entry.memory.id}] [${entry.memory.scope}/${entry.memory.kind}] ${entry.memory.summary.slice(0, 240)}`,
					)
					.join("\n"),
			);
		},
		name: "memory.recall",
		parameters: {
			properties: {
				kind: {
					description:
						"Optional kind filter, e.g. fact, preference, person, relationship, event, todo, glossary, style, persona.",
					type: "string",
				},
				limit: { maximum: MAX_RECALL_LIMIT, minimum: 1, type: "integer" },
				query: {
					description: "Keywords or topic to search; omit or leave empty to list top memories.",
					type: "string",
				},
				scope: {
					description: "Optional scope filter.",
					enum: ["global", "persona", "user", "conversation", "project", "ephemeral"],
					type: "string",
				},
			},
			type: "object",
		},
		policy: { lazy: false, maxPayloadBytes: 8_192, surface: "both", timeoutMs: 20_000 },
		requiredPermissions: ["memory.read"],
	};
}

export function saveTool(context: PluginContext, log: PluginLogger): PluginTool {
	return {
		description:
			"Proactively save a durable memory: persona/character settings (scope='persona'), hot memes/slang/in-jokes (kind='glossary'), user preferences, facts, people, relationships, events, or todos. When an administrator or the WebUI user states a cross-chat behavioral preference that must hold in every conversation (for example \"以后所有群都多发表情包\", \"以后说话统一简短点\"), save it with scope='global' and kind='style' or kind='preference' so it is injected into every chat turn regardless of the current topic; use scope='conversation' for anything that only applies to this chat. Shared writes are still gated by the conversation policy (sharedMemoryWriteEnabled) and may land as pending review. scope='project' is not supported: use mem_patch to write Markdown files to a notebook mount such as /projects/goal-<key>/.",
		execute: async (input, invocation) => {
			const startedAt = performance.now();
			const resolved = await resolveMemoryTool(context, log, invocation, "memory.save");
			if (typeof resolved === "string") return text(resolved);
			const requestedScope = inputScope(input);
			if (requestedScope === "project") {
				log.debug("memory.save rejected", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					reason: "project_scope",
					sessionId: resolved.session.id,
					tool: "memory.save",
				});
				await context.audit?.record({
					action: "memory.tool.denied",
					actorKind: "agent",
					payload: {
						conversationId: resolved.session.id,
						reason: "project_scope",
						tool: "memory.save",
					},
					result: "denied",
					targetKind: "memory",
				});
				return text(
					"memory.save does not support scope='project': it creates orphan rows without a project id. Use mem_patch to write Markdown files to your notebook (/projects/goal-<key>/...).",
				);
			}
			const summary = inputString(input, "summary");
			if (summary === undefined) {
				log.debug("memory.save rejected", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					reason: "summary_required",
					sessionId: resolved.session.id,
					tool: "memory.save",
				});
				return text("summary is required");
			}
			const kind = inputString(input, "kind") ?? "fact";
			const subjectUserId = inputString(input, "subjectUserId");
			const target = effectiveWrite(resolved, requestedScope);
			if (subjectUserId !== undefined) {
				const canonical = await resolved.service.isCanonicalUser(subjectUserId);
				if (!canonical) {
					await context.audit?.record({
						action: "memory.save.denied",
						actorKind: "agent",
						payload: {
							conversationId: resolved.session.id,
							reason: "subject_not_canonical",
							tool: "memory.save",
						},
						result: "denied",
						targetKind: "memory",
					});
					return text(
						"subjectUserId must be an existing canonical user id; display names and nicknames are not accepted.",
					);
				}
				if (
					target.scope === "conversation" &&
					resolved.session.kind === "group" &&
					!(await resolved.service.isConversationParticipant(resolved.session.id, subjectUserId))
				) {
					await context.audit?.record({
						action: "memory.save.denied",
						actorKind: "agent",
						payload: {
							conversationId: resolved.session.id,
							reason: "subject_not_participant",
							tool: "memory.save",
						},
						result: "denied",
						targetKind: "memory",
					});
					return text("subjectUserId must be a participant of this conversation.");
				}
			}
			log.trace("memory.save start", {
				conversationId: invocation.conversationId,
				kind,
				scope: target.scope,
				sessionId: resolved.session.id,
				summary: preview(summary),
			});
			if (requestedScope !== undefined && requestedScope !== target.scope) {
				const sharedWriteBlocked =
					resolved.session.kind === "group" && resolved.policy.sharedMemoryWriteEnabled === false;
				log.debug("memory.save scope adjusted", {
					conversationId: invocation.conversationId,
					kind,
					reason: sharedWriteBlocked ? "shared_write_disabled" : "scope_restricted",
					requestedScope,
					scope: target.scope,
					sessionId: resolved.session.id,
					status: target.status,
				});
			}
			const result = await resolved.service.create({
				allowRevive: true,
				confidence: Math.min(1, Math.max(0, inputNumber(input, "confidence") ?? 0.7)),
				content: inputString(input, "content") ?? summary,
				...(target.scope === "conversation" ? { conversationId: resolved.session.id } : {}),
				createdBy: "agent",
				...(inputString(input, "expiresAt") === undefined
					? {}
					: { expiresAt: inputString(input, "expiresAt") }),
				importance: Math.min(1, Math.max(0, inputNumber(input, "importance") ?? 0.5)),
				kind,
				scope: target.scope,
				status: target.status,
				...(subjectUserId === undefined ? {} : { subjectUserId }),
				summary,
				...(target.scope === "global" ? { visibility: "shared" } : { visibility: "private" }),
			});
			log.debug("memory.save complete", {
				conversationId: invocation.conversationId,
				durationMs: elapsedMs(startedAt),
				kind: result.memory.kind,
				memoryId: result.memory.id,
				merged: result.merged,
				scope: result.memory.scope,
				sessionId: resolved.session.id,
				status: result.memory.status,
			});
			return text(
				`Memory ${result.merged ? "merged" : "saved"}: ${result.memory.id} (${result.memory.scope}/${result.memory.kind}, ${result.memory.status})`,
			);
		},
		name: "memory.save",
		parameters: {
			properties: {
				confidence: { maximum: 1, minimum: 0, type: "number" },
				content: { type: "string" },
				expiresAt: { type: "string" },
				importance: { maximum: 1, minimum: 0, type: "number" },
				kind: { type: "string" },
				scope: {
					description:
						"global = applies to every conversation (use with kind='style' or 'preference' for cross-chat behavioral rules); conversation = only this chat. Project notebooks are written with mem_patch, not memory.save.",
					enum: ["global", "persona", "user", "conversation", "ephemeral"],
					type: "string",
				},
				subjectUserId: {
					description:
						"Optional unique user ID of the person this memory is about (for scope='user'). Never use display names or nicknames.",
					type: "string",
				},
				summary: { type: "string" },
			},
			required: ["summary"],
			type: "object",
		},
		policy: { lazy: false, maxPayloadBytes: 16_384, surface: "both", timeoutMs: 20_000 },
		requiredPermissions: ["memory.write"],
	};
}

export function updateTool(context: PluginContext, log: PluginLogger): PluginTool {
	return {
		description: "Update a durable memory owned by this conversation.",
		execute: async (input, invocation) => {
			const startedAt = performance.now();
			const resolved = await resolveMemoryTool(context, log, invocation, "memory.update");
			if (typeof resolved === "string") return text(resolved);
			const id = inputString(input, "id");
			const summary = inputString(input, "summary");
			log.trace("memory.update start", {
				conversationId: invocation.conversationId,
				id,
				sessionId: resolved.session.id,
				summary: preview(summary),
			});
			if (id === undefined) {
				log.debug("memory.update rejected", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					reason: "id_required",
					sessionId: resolved.session.id,
					tool: "memory.update",
				});
				return text("id is required");
			}
			const existing = await resolved.service.get(id);
			if (existing === undefined) {
				log.debug("memory.update rejected", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					memoryId: id,
					reason: "not_found",
					sessionId: resolved.session.id,
					tool: "memory.update",
				});
				return text("Memory not found.");
			}
			if (!(await resolved.service.ownsConversationMemory(resolved.session.id, existing))) {
				log.warn("memory.update denied", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					memoryId: id,
					ownerConversationId: existing.conversationId,
					reason: "not_owned",
					scope: existing.scope,
					sessionId: resolved.session.id,
				});
				return text("That memory belongs to another conversation.");
			}
			if (
				(existing.scope === "global" || existing.scope === "persona") &&
				resolved.session.kind === "group" &&
				resolved.policy.sharedMemoryWriteEnabled === false
			) {
				log.warn("memory.update denied", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					memoryId: id,
					reason: "shared_write_disabled",
					scope: existing.scope,
					sessionId: resolved.session.id,
				});
				return text("Shared memory writes are disabled for this conversation.");
			}
			if (summary !== undefined) {
				const result = await resolved.service.update({
					...(inputString(input, "content") === undefined
						? {}
						: { content: inputString(input, "content") }),
					confidence: Math.min(
						1,
						Math.max(0, inputNumber(input, "confidence") ?? existing.confidence),
					),
					...(inputString(input, "expiresAt") === undefined
						? {}
						: { expiresAt: inputString(input, "expiresAt") }),
					id,
					importance: Math.min(
						1,
						Math.max(0, inputNumber(input, "importance") ?? existing.importance),
					),
					...(inputString(input, "kind") === undefined ? {} : { kind: inputString(input, "kind") }),
					summary,
				});
				log.debug("memory.update complete", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					memoryId: result.id,
					scope: result.scope,
					sessionId: resolved.session.id,
					status: result.status,
				});
				return text(`Memory updated: ${result.id} (${result.status})`);
			}
			log.debug("memory.update rejected", {
				conversationId: invocation.conversationId,
				durationMs: elapsedMs(startedAt),
				memoryId: id,
				reason: "summary_required",
				sessionId: resolved.session.id,
				tool: "memory.update",
			});
			return text("summary is required for memory.update");
		},
		name: "memory.update",
		parameters: {
			properties: {
				confidence: { maximum: 1, minimum: 0, type: "number" },
				content: { type: "string" },
				expiresAt: { type: "string" },
				id: { type: "string" },
				importance: { maximum: 1, minimum: 0, type: "number" },
				kind: { type: "string" },
				summary: { type: "string" },
			},
			required: ["id", "summary"],
			type: "object",
		},
		policy: { lazy: false, maxPayloadBytes: 16_384, surface: "both", timeoutMs: 20_000 },
		requiredPermissions: ["memory.write"],
	};
}

export function forgetTool(context: PluginContext, log: PluginLogger): PluginTool {
	return {
		description: "Forget a durable memory owned by this conversation (tombstone retained).",
		execute: async (input, invocation) => {
			const startedAt = performance.now();
			const resolved = await resolveMemoryTool(context, log, invocation, "memory.forget");
			if (typeof resolved === "string") return text(resolved);
			const id = inputString(input, "id");
			log.trace("memory.forget start", {
				conversationId: invocation.conversationId,
				id,
				sessionId: resolved.session.id,
			});
			if (id === undefined) {
				log.debug("memory.forget rejected", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					reason: "id_required",
					sessionId: resolved.session.id,
					tool: "memory.forget",
				});
				return text("id is required");
			}
			const existing = await resolved.service.get(id);
			if (existing === undefined) {
				log.debug("memory.forget rejected", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					memoryId: id,
					reason: "not_found",
					sessionId: resolved.session.id,
					tool: "memory.forget",
				});
				return text("Memory not found.");
			}
			if (!(await resolved.service.ownsConversationMemory(resolved.session.id, existing))) {
				log.warn("memory.forget denied", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					memoryId: id,
					ownerConversationId: existing.conversationId,
					reason: "not_owned",
					scope: existing.scope,
					sessionId: resolved.session.id,
				});
				return text("That memory belongs to another conversation.");
			}
			if (
				(existing.scope === "global" || existing.scope === "persona") &&
				resolved.session.kind === "group" &&
				resolved.policy.sharedMemoryWriteEnabled === false
			) {
				log.warn("memory.forget denied", {
					conversationId: invocation.conversationId,
					durationMs: elapsedMs(startedAt),
					memoryId: id,
					reason: "shared_write_disabled",
					scope: existing.scope,
					sessionId: resolved.session.id,
				});
				return text("Shared memory writes are disabled for this conversation.");
			}
			const result = await resolved.service.revoke(id);
			log.debug("memory.forget complete", {
				conversationId: invocation.conversationId,
				durationMs: elapsedMs(startedAt),
				memoryId: result.id,
				scope: result.scope,
				sessionId: resolved.session.id,
				status: result.status,
			});
			return text(`Memory forgotten: ${result.id}`);
		},
		name: "memory.forget",
		parameters: {
			properties: { id: { type: "string" } },
			required: ["id"],
			type: "object",
		},
		policy: {
			destructive: true,
			lazy: false,
			maxPayloadBytes: 2_048,
			surface: "both",
			timeoutMs: 20_000,
		},
		requiredPermissions: ["memory.write"],
	};
}
