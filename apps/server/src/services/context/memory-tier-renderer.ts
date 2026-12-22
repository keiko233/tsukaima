import { and, eq, inArray, isNull, ne, or, type SQL } from "drizzle-orm";
import { compact, uniq } from "es-toolkit";
import type { TurnContextRequest } from "@tsukaima/core";
import type { ConversationPolicy, MemoryVfsTreeEntry, WarmStatePayload } from "@tsukaima/contracts";
import { memories, type TsukaimaDatabase } from "@tsukaima/db";
import { renderWarmStateLines } from "../memory-consolidation.ts";
import type { GoalMemoryLineage } from "../memory/goal-lineage.ts";
import type { MemoryRecord, RankedMemory } from "../memory-service.ts";
import { renderGoalNotebookManifest } from "./goal-notebook-manifest.ts";
import {
	recentMessages,
	resolveContextSession,
	resolveParticipants,
	type RecentContextMessageRow,
} from "./session-queries.ts";
import {
	BEHAVIORAL_DIRECTIVES_BUDGET_CHARS,
	BEHAVIORAL_DIRECTIVES_HEADER,
	combine,
	errorMessage,
	isWarmStateRow,
	LONG_TERM_HEADER,
	MAX_BEHAVIORAL_DIRECTIVES,
	MEMORY_SNIPPET_LIMIT,
	MEMORY_TRUNCATION_NOTE,
	RECALL_QUERY_MESSAGE_LIMIT,
	snippet,
	truncateChars,
	VFS_TOC_HEADER,
	WARM_HEADER,
	type ContextInspectionDetails,
	type ContextMemoryInspectionItem,
	type ContextRuntimeDeps,
} from "./types.ts";

async function buildMemoryScopeFilter(
	deps: ContextRuntimeDeps,
	database: TsukaimaDatabase,
	session: { chatKind: string; chatObjectId: string | null; sessionId: string } | undefined,
	sessionIds: readonly string[],
	policy: ConversationPolicy,
	lineage?: GoalMemoryLineage,
): Promise<SQL | undefined> {
	const scopes: SQL[] = [eq(memories.scope, "global")];
	if (session !== undefined) {
		if (session.chatKind === "workspace") return undefined;
		const targetSessionIds = sessionIds.length > 0 ? [...sessionIds] : [session.sessionId];
		scopes.push(
			combine([
				eq(memories.scope, "conversation"),
				inArray(memories.conversationId, targetSessionIds),
			]),
		);
		if (
			(await deps.policyService.personaForSession({
				...session,
				conversationId: session.sessionId,
			})) !== undefined
		) {
			scopes.push(
				combine([
					eq(memories.scope, "persona"),
					or(inArray(memories.conversationId, targetSessionIds), isNull(memories.conversationId)),
				]),
			);
		}
		if (session.chatKind === "goal") {
			// Goals have no members or inbound messages. Only the frozen owner's user memories are
			// readable, and never for group-origin Goals (their lineage owner is null).
			if (lineage?.ownerUserId !== null && lineage?.ownerUserId !== undefined) {
				scopes.push(
					combine([
						eq(memories.scope, "user"),
						inArray(memories.subjectUserId, [lineage.ownerUserId]),
					]),
				);
			}
			if (lineage?.notebookAllowed === true) {
				scopes.push(
					combine([eq(memories.scope, "project"), eq(memories.projectId, lineage.notebookOwnerId)]),
				);
			}
		} else {
			const participants = await resolveParticipants(database, targetSessionIds);
			if (participants.length > 0) {
				scopes.push(
					combine([eq(memories.scope, "user"), inArray(memories.subjectUserId, participants)]),
				);
			}
		}
	}
	const scopeCondition = or(...scopes);
	if (scopeCondition === undefined) return undefined;
	if (policy.sharedMemoryEnabled === false) {
		return and(scopeCondition, ne(memories.visibility, "shared"));
	}
	return scopeCondition;
}

export type CollectedContextMemories =
	| {
			readonly enabled: false;
			readonly policy: ConversationPolicy;
	  }
	| {
			readonly directives: readonly MemoryRecord[];
			readonly enabled: true;
			readonly longTerm: readonly RankedMemory[];
			readonly notebookManifest: string | undefined;
			readonly policy: ConversationPolicy;
			readonly recent: readonly RecentContextMessageRow[];
			readonly vfsDocs: readonly MemoryVfsTreeEntry[];
			readonly warm:
				| {
						readonly evidence: Record<string, unknown>;
						readonly memory: MemoryRecord;
						readonly state: WarmStatePayload | undefined;
				  }
				| undefined;
	  };

export function hasNonEmptyCollectedMemories(
	collected: CollectedContextMemories | undefined,
): boolean {
	if (collected === undefined || !collected.enabled) return false;
	return (
		collected.vfsDocs.length > 0 ||
		collected.longTerm.length > 0 ||
		collected.directives.length > 0 ||
		collected.warm?.state !== undefined ||
		(collected.notebookManifest?.trim().length ?? 0) > 0
	);
}

export async function collectContextMemories(
	deps: ContextRuntimeDeps,
	durableConversationId: string,
	resolvedSession?: { chatKind: string; chatObjectId: string | null; sessionId: string },
	inputs: TurnContextRequest["inputs"] = [],
): Promise<CollectedContextMemories | undefined> {
	const database = deps.database();
	if (database === undefined) return undefined;
	const session = resolvedSession ?? (await resolveContextSession(database, durableConversationId));
	let policy =
		session === undefined
			? await deps.policyService.effectivePolicy()
			: await deps.policyService.effectivePolicy(session.sessionId);
	const lineage =
		session?.chatKind === "goal"
			? await deps.memoryService.goalMemoryLineage(session.sessionId)
			: undefined;
	if (lineage !== undefined) policy = lineage.policy;
	if (policy.memoryEnabled === false) {
		return { enabled: false, policy };
	}
	const recent = await recentMessages(database, session?.sessionId);
	const sessionIds =
		session === undefined
			? []
			: session.chatKind === "workspace"
				? [session.sessionId]
				: session.chatKind === "goal"
					? [...new Set([session.sessionId, ...(lineage?.parentSessionIds ?? [])])]
					: await deps.memoryService.chatSessionIds(session.sessionId);
	const warm =
		session === undefined || session.chatKind === "workspace"
			? undefined
			: await deps.memoryService.warmState(session.sessionId);
	const scopeFilter = await buildMemoryScopeFilter(
		deps,
		database,
		session,
		sessionIds,
		policy,
		lineage,
	);
	const query = compact(
		uniq([
			...inputs
				.slice(-RECALL_QUERY_MESSAGE_LIMIT)
				.toReversed()
				.map((input) => snippet(input.text ?? "", 600)),
			...recent.toReversed().map((row) => snippet(row.contentText ?? "", 600)),
			...(warm?.state?.topics ?? []),
		]),
	).join("\n");
	deps.logger.trace("collecting memories for context", {
		durableConversationId,
		hasScopeFilter: scopeFilter !== undefined,
		recentCount: recent.length,
		sessionId: session?.sessionId,
	});
	const ranked =
		scopeFilter === undefined
			? []
			: await deps.memoryService.recall({
					...(session === undefined ? {} : { conversationId: session.sessionId }),
					limit: Math.max(deps.memoryTopK * 3, deps.memoryTopK),
					query,
					scopeFilter,
				});
	const longTerm = ranked.filter(
		(entry) => entry.memory.id !== warm?.memory.id && !isWarmStateRow(entry.memory),
	);
	const directives =
		scopeFilter === undefined
			? []
			: (
					await deps.memoryService.behavioralDirectives({
						limit: MAX_BEHAVIORAL_DIRECTIVES,
						scopeFilter,
					})
				).filter((memory) => !isWarmStateRow(memory));
	const vfsDocs =
		session === undefined || session.chatKind === "workspace" || scopeFilter === undefined
			? []
			: (
					await deps.memoryService.vfs
						.tree({ limit: 16, sessionId: session.sessionId })
						.catch(() => [])
				)
					.filter((entry) => entry.pinned || entry.headingCount >= 2)
					.slice(0, 6);
	const notebookManifest =
		session === undefined || lineage === undefined
			? undefined
			: await renderGoalNotebookManifest(deps, session, lineage);

	return {
		directives,
		enabled: true,
		longTerm,
		notebookManifest,
		policy,
		recent,
		vfsDocs,
		warm,
	};
}

export function formatMemoryContext(
	deps: ContextRuntimeDeps,
	input: {
		readonly directives?: readonly MemoryRecord[];
		readonly notebookManifest?: string | undefined;
		readonly ranked: readonly RankedMemory[];
		readonly vfsDocs?: readonly MemoryVfsTreeEntry[];
		readonly warm: WarmStatePayload | undefined;
	},
	memoryBudget: number,
	preferredSpeakerIds: readonly string[] = [],
): string | undefined {
	const lines: string[] = [];
	let used = 0;
	const push = (line: string): boolean => {
		if (used + line.length + 1 > memoryBudget) return false;
		lines.push(line);
		used += line.length + 1;
		return true;
	};
	const notebookManifest = input.notebookManifest?.trim();
	if (notebookManifest !== undefined && notebookManifest.length > 0) {
		// The notebook slice is reserved ahead of recall so ordinary memories cannot crowd it out.
		push(truncateChars(notebookManifest, Math.max(1, memoryBudget - 1), MEMORY_TRUNCATION_NOTE));
	}
	const pool = input.ranked.slice(0, deps.memoryTopK);
	const rankedIds = new Set(pool.map((entry) => entry.memory.id));
	const directives: MemoryRecord[] = [];
	let directiveChars = 0;
	for (const memory of input.directives ?? []) {
		if (rankedIds.has(memory.id)) continue;
		if (directives.length >= MAX_BEHAVIORAL_DIRECTIVES) break;
		const summary = (memory.summary.trim() || memory.content.trim())
			.replace(/\s+/gu, " ")
			.slice(0, MEMORY_SNIPPET_LIMIT);
		if (summary.length === 0) continue;
		if (directiveChars + summary.length > BEHAVIORAL_DIRECTIVES_BUDGET_CHARS) break;
		directives.push(memory);
		directiveChars += summary.length;
	}
	if (directives.length > 0 && push(BEHAVIORAL_DIRECTIVES_HEADER)) {
		for (const memory of directives) {
			const summary = (memory.summary.trim() || memory.content.trim())
				.replace(/\s+/gu, " ")
				.slice(0, MEMORY_SNIPPET_LIMIT);
			if (!push(`- [${memory.scope}/${memory.kind}] ${summary}`)) break;
		}
	}
	const warmLines =
		input.warm === undefined
			? []
			: renderWarmStateLines(input.warm, {
					maxLineChars: Math.min(memoryBudget, 600),
					preferredPersonKeys: preferredSpeakerIds,
				});
	if (warmLines.length > 0 && push(WARM_HEADER)) {
		for (const line of warmLines) if (!push(line)) break;
	}
	const vfsDocs = input.vfsDocs ?? [];
	const vfsLines = vfsDocs.map((doc) => {
		const sectionNote = doc.headingCount > 1 ? `, ${doc.headingCount} sections` : "";
		return `- ${doc.mountPath} (${doc.lineCount}L${sectionNote}) — ${snippet(doc.summary, 110)}`;
	});
	const reservedVfsChars =
		vfsLines.length > 0 && memoryBudget >= 400
			? Math.min(
					Math.floor(memoryBudget * 0.35),
					VFS_TOC_HEADER.length + 1 + (vfsLines[0]?.length ?? 0) + 1,
				)
			: 0;
	const pushBeforeVfs = (line: string): boolean => {
		if (used + line.length + 1 > Math.max(0, memoryBudget - reservedVfsChars)) return false;
		lines.push(line);
		used += line.length + 1;
		return true;
	};
	if (pool.length > 0) {
		if (pushBeforeVfs(LONG_TERM_HEADER)) {
			let shown = 0;
			for (const entry of pool) {
				const summary = (entry.memory.summary.trim() || entry.memory.content.trim())
					.replace(/\s+/gu, " ")
					.slice(0, MEMORY_SNIPPET_LIMIT);
				const idPrefix = memoryBudget >= 240 ? `[id:${entry.memory.id}] ` : "";
				if (!pushBeforeVfs(`- ${idPrefix}[${entry.memory.scope}/${entry.memory.kind}] ${summary}`))
					break;
				shown += 1;
			}
			if (shown < pool.length) {
				pushBeforeVfs(`- (+${pool.length - shown} more not shown)`);
			}
		}
	}
	if (vfsLines.length > 0 && memoryBudget >= 400 && push(VFS_TOC_HEADER)) {
		for (const line of vfsLines) {
			if (!push(line)) break;
		}
	}
	if (lines.length === 0) return undefined;
	const text = lines.join("\n");
	return text.length > memoryBudget
		? truncateChars(text, memoryBudget, MEMORY_TRUNCATION_NOTE)
		: text;
}

export async function renderStandaloneMemories(
	deps: ContextRuntimeDeps,
	durableConversationId: string,
): Promise<string | undefined> {
	try {
		const collected = await collectContextMemories(deps, durableConversationId);
		if (collected === undefined || !collected.enabled) {
			deps.logger.debug("memory context skipped", {
				durableConversationId,
				enabled: collected?.enabled ?? false,
			});
			return undefined;
		}
		const rendered = formatMemoryContext(
			deps,
			{
				directives: collected.directives,
				notebookManifest: collected.notebookManifest,
				ranked: collected.longTerm,
				vfsDocs: collected.vfsDocs,
				warm: collected.warm?.state,
			},
			deps.memoryBudget,
		);
		deps.logger.debug("rendered memory context", {
			durableConversationId,
			hasWarm: collected.warm !== undefined,
			longTermCount: collected.longTerm.length,
			recentCount: collected.recent.length,
			renderedChars: rendered?.length ?? 0,
		});
		return rendered;
	} catch (error) {
		deps.logger.warn("memory context unavailable", { error: errorMessage(error) });
		return undefined;
	}
}

export async function inspectConversationContext(
	deps: ContextRuntimeDeps,
	durableConversationId: string,
): Promise<ContextInspectionDetails> {
	const empty: ContextInspectionDetails = {
		memories: { enabled: false, items: [], recentCount: 0, warmTopics: [] },
		personaName: null,
	};
	try {
		const database = deps.database();
		if (database === undefined) return empty;
		const session = await resolveContextSession(database, durableConversationId);
		if (session?.chatKind === "workspace") return empty;
		const persona =
			session === undefined
				? undefined
				: await deps.policyService.personaForSession({
						...session,
						conversationId: session.sessionId,
					});
		const personaName = persona?.name ?? null;
		const collected = await collectContextMemories(deps, durableConversationId, session);
		if (collected === undefined || !collected.enabled) {
			return {
				memories: { enabled: false, items: [], recentCount: 0, warmTopics: [] },
				personaName,
			};
		}

		const warmTopics = collected.warm?.state?.topics ?? [];
		const items: ContextMemoryInspectionItem[] = [];
		if (collected.warm !== undefined) {
			const warmSummary =
				collected.warm.memory.summary.trim() ||
				collected.warm.memory.content.trim() ||
				warmTopics.join(", ");
			if (warmSummary.length > 0) {
				items.push({
					id: collected.warm.memory.id,
					kind: collected.warm.memory.kind,
					scope: collected.warm.memory.scope,
					summary: warmSummary.replace(/\s+/gu, " ").slice(0, MEMORY_SNIPPET_LIMIT),
					tier: "warm",
				});
			}
		}
		for (const entry of collected.longTerm.slice(0, deps.memoryTopK)) {
			const summary = (entry.memory.summary.trim() || entry.memory.content.trim())
				.replace(/\s+/gu, " ")
				.slice(0, MEMORY_SNIPPET_LIMIT);
			if (summary.length === 0) continue;
			items.push({
				id: entry.memory.id,
				kind: entry.memory.kind,
				scope: entry.memory.scope,
				summary,
				tier: "long-term",
			});
		}
		const listedIds = new Set(items.map((item) => item.id));
		for (const memory of collected.directives) {
			if (listedIds.has(memory.id)) continue;
			const summary = (memory.summary.trim() || memory.content.trim())
				.replace(/\s+/gu, " ")
				.slice(0, MEMORY_SNIPPET_LIMIT);
			if (summary.length === 0) continue;
			listedIds.add(memory.id);
			items.push({
				id: memory.id,
				kind: memory.kind,
				scope: memory.scope,
				summary,
				tier: "long-term",
			});
		}
		const nonEmptyRecent = collected.recent.filter(
			(row) => (row.contentText ?? "").trim().length > 0,
		);
		return {
			memories: {
				enabled: true,
				items,
				recentCount: nonEmptyRecent.length,
				warmTopics,
			},
			personaName,
		};
	} catch (error) {
		deps.logger.warn("context inspection unavailable", { error: errorMessage(error) });
		return empty;
	}
}
