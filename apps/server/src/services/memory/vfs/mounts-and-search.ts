import { and, asc, desc, eq, gt, inArray, isNull, like, or, sql, type SQL } from "drizzle-orm";
import type {
	ConversationPolicy,
	MemoryStatus,
	MemoryVfsGrepMatch,
	MemoryVfsHeadingEntry,
	MemoryVfsScope,
	MemoryVfsTreeEntry,
} from "@tsukaima/contracts";
import { conversationMembers, memoryVfsNodes, messages } from "@tsukaima/db";
import { resolveGoalMemoryLineage } from "../goal-lineage.ts";
import { chatSessionIds, isSnapshotIsolated, loadSession } from "../session-ownership.ts";
import {
	combine,
	extractMemoryTokens,
	nowIso,
	partitionTrigramTokens,
	snippet,
} from "../tokenizer-scoring.ts";
import type { MemoryRuntimeContext } from "../types.ts";
import { normalizeNewlines, readCachedOrParseHeadings, sliceMarkdownDocument } from "./markdown.ts";
import {
	formatMountPath,
	parsePathWithFragment,
	parseVfsPrefixFilter,
	resolveTargetFileMount,
} from "./paths.ts";

const GOAL_NOTEBOOK_TREE_LOG_LIMIT = 5;

export type VfsNodeRow = typeof memoryVfsNodes.$inferSelect;

export interface VisibleVfsMount {
	readonly ownerId: string;
	/** Read-only mounts can be listed, read and searched but never patched. */
	readonly readOnly?: boolean | undefined;
	readonly scope: MemoryVfsScope;
}

export interface SessionMountOptions {
	/** Verified admin caller of a non-Goal chat turn; unlocks read-only Goal notebook mounts. */
	readonly callerIsAdmin?: boolean | undefined;
}

/** Escapes `%`, `_` and `\` so user-controlled path segments cannot act as LIKE wildcards. */
function escapeLike(value: string): string {
	return value.replace(/[\\%_]/gu, (char) => `\\${char}`);
}

export interface ResolvedVfsSessionMounts {
	readonly chatOwnerId: string;
	readonly mounts: readonly VisibleVfsMount[];
	readonly participants: readonly string[];
	readonly policy: ConversationPolicy;
	readonly session: { chatObjectId: string | null; id: string; kind: string };
}

export interface MemoryVfsReadOutput {
	readonly endLine: number;
	readonly headings: readonly MemoryVfsHeadingEntry[];
	readonly kind: string;
	readonly mountPath: string;
	readonly numberedText: string;
	readonly pinned: boolean;
	readonly revision: number;
	readonly scope: MemoryVfsScope;
	readonly startLine: number;
	readonly status: MemoryStatus;
	readonly summary: string;
	readonly title: string;
	readonly totalLines: number;
	readonly truncated: boolean;
	readonly updatedAt: string;
}

export function formatVfsTreeText(entries: readonly MemoryVfsTreeEntry[]): string {
	if (entries.length === 0) return "Memory VFS is empty for the requested path.";
	return entries
		.map((entry) => {
			const pinTag = entry.pinned ? " [pinned]" : "";
			const statusTag = entry.status === "active" ? "" : ` [${entry.status}]`;
			return `- ${entry.mountPath} (rev ${entry.revision}, ${entry.lineCount}L, ${entry.kind}${pinTag}${statusTag}) — ${snippet(entry.summary, 140)}`;
		})
		.join("\n");
}

function findMatchingLineAndSnippet(
	markdownBody: string,
	rawQuery: string,
	tokens: readonly string[],
): { readonly line: number; readonly snippet: string } {
	const lines = normalizeNewlines(markdownBody).split("\n");
	const needle = rawQuery.trim().toLowerCase().normalize("NFKC");
	for (const [idx, rawLine] of lines.entries()) {
		const lower = rawLine.toLowerCase().normalize("NFKC");
		if (needle.length > 0 && lower.includes(needle)) {
			return { line: idx + 1, snippet: snippet(rawLine, 220) };
		}
	}
	for (const [idx, rawLine] of lines.entries()) {
		const lower = rawLine.toLowerCase().normalize("NFKC");
		if (tokens.some((token) => lower.includes(token))) {
			return { line: idx + 1, snippet: snippet(rawLine, 220) };
		}
	}
	const fallbackIndex = lines.findIndex((line) => line.trim().length > 0);
	const lineIdx = fallbackIndex === -1 ? 0 : fallbackIndex;
	return { line: lineIdx + 1, snippet: snippet(lines[lineIdx] ?? "", 220) };
}

export async function chatOwnerIdForSession(
	ctx: MemoryRuntimeContext,
	session: {
		readonly chatObjectId: string | null;
		readonly id: string;
		readonly kind: string;
	},
): Promise<string> {
	if (
		session.kind === "workspace" ||
		session.chatObjectId === null ||
		session.chatObjectId.length === 0 ||
		(await isSnapshotIsolated(ctx, session.id))
	) {
		return `session:${session.id}`;
	}
	return `chat:${session.chatObjectId}`;
}

export async function resolveSessionMounts(
	ctx: MemoryRuntimeContext,
	sessionId: string,
	options: SessionMountOptions = {},
): Promise<ResolvedVfsSessionMounts> {
	const session = await loadSession(ctx, sessionId);
	if (session === undefined) throw new Error("Conversation not found.");
	if (session.kind === "workspace") {
		throw new Error("Scoped Memory VFS is isolated from workspace sessions.");
	}
	const isGoal = session.kind === "goal";
	const lineage = isGoal ? await resolveGoalMemoryLineage(ctx, session.id) : undefined;
	const policy = lineage?.policy ?? (await ctx.policyService?.effectivePolicy(session.id));
	if (policy === undefined) throw new Error("Conversation policy not available.");
	if (policy.memoryEnabled === false) {
		throw new Error("Memory is disabled for this conversation.");
	}

	const chatOwnerId = await chatOwnerIdForSession(ctx, session);
	const database = ctx.db();
	const persona = await ctx.policyService?.personaForSession({
		chatKind: session.kind,
		chatObjectId: session.chatObjectId,
		conversationId: session.id,
	});

	// Goals have no members or inbound messages; scanning them would find nothing, and widening
	// the scan to the parent chat would pull every group member in. The frozen owner is the only
	// participant a Goal may read `user` memories for (never for group-origin Goals).
	const participantSet = new Set<string>();
	if (isGoal) {
		if (lineage?.ownerUserId !== null && lineage?.ownerUserId !== undefined) {
			participantSet.add(lineage.ownerUserId);
		}
	} else {
		const sessionIds = await chatSessionIds(ctx, session.id);
		const [memberRows, senderRows] = await Promise.all([
			database
				.select({ userId: conversationMembers.userId })
				.from(conversationMembers)
				.where(inArray(conversationMembers.conversationId, sessionIds)),
			database
				.select({ userId: messages.senderUserId })
				.from(messages)
				.where(and(inArray(messages.conversationId, sessionIds), eq(messages.direction, "inbound")))
				.orderBy(desc(messages.occurredAt))
				.limit(50),
		]);
		for (const row of [...memberRows, ...senderRows]) {
			if (row.userId !== null && row.userId.length > 0) participantSet.add(row.userId);
		}
	}
	const participants = [...participantSet];

	const mounts: VisibleVfsMount[] = [{ ownerId: chatOwnerId, scope: "conversation" }];
	if (lineage?.parentSessionId !== null && lineage?.parentSessionId !== undefined) {
		const parent = await loadSession(ctx, lineage.parentSessionId);
		if (parent !== undefined) {
			const parentOwnerId = await chatOwnerIdForSession(ctx, parent);
			if (parentOwnerId !== chatOwnerId) {
				mounts.push({ ownerId: parentOwnerId, readOnly: true, scope: "conversation" });
			}
		}
	}
	if (policy.sharedMemoryEnabled !== false) {
		mounts.push({ ownerId: "_", scope: "global" });
		if (persona !== undefined) mounts.push({ ownerId: "_", scope: "persona" });
		for (const userId of participants) {
			mounts.push({ ownerId: userId, scope: "user" });
		}
	}
	if (lineage?.notebookAllowed === true) {
		mounts.push({ ownerId: lineage.notebookOwnerId, scope: "project" });
	} else if (
		!isGoal &&
		options.callerIsAdmin === true &&
		(session.kind === "private" || session.kind === "webui")
	) {
		// A verified admin in a private/WebUI chat can inspect (never edit) Goal notebooks.
		const notebooks = await database
			.selectDistinct({ ownerId: memoryVfsNodes.ownerId })
			.from(memoryVfsNodes)
			.where(and(eq(memoryVfsNodes.scope, "project"), like(memoryVfsNodes.ownerId, "goal-%")));
		for (const notebook of notebooks) {
			mounts.push({ ownerId: notebook.ownerId, readOnly: true, scope: "project" });
		}
	}

	return { chatOwnerId, mounts, participants, policy, session };
}

function buildMountPredicate(
	ctx: MemoryRuntimeContext,
	resolved: ResolvedVfsSessionMounts,
	rawPathPrefix?: string,
	includePending = false,
): SQL | undefined {
	const filter = parseVfsPrefixFilter(rawPathPrefix);
	const matchingMounts = resolved.mounts.filter((mount) => {
		if (filter.kind === "all") return true;
		if (filter.kind === "scope") return mount.scope === filter.scope;
		const targetOwner =
			filter.ownerSelector === "current_chat" ? resolved.chatOwnerId : filter.ownerSelector;
		return mount.scope === filter.scope && mount.ownerId === targetOwner;
	});
	if (matchingMounts.length === 0) return undefined;

	const mountClauses = matchingMounts.map((mount) =>
		and(eq(memoryVfsNodes.scope, mount.scope), eq(memoryVfsNodes.ownerId, mount.ownerId)),
	);
	const prefixClause =
		filter.kind === "mount" && filter.prefix.length > 0
			? or(
					eq(memoryVfsNodes.vfsPath, filter.prefix),
					sql`${memoryVfsNodes.vfsPath} LIKE ${`${escapeLike(filter.prefix.replace(/\/+$/gu, ""))}/%`} ESCAPE '\\'`,
				)
			: undefined;
	const now = nowIso(ctx.now());
	const statusClause = includePending
		? inArray(memoryVfsNodes.status, ["active", "pending"])
		: eq(memoryVfsNodes.status, "active");
	const visibilityClause =
		resolved.policy.sharedMemoryEnabled === false
			? sql`${memoryVfsNodes.visibility} != 'shared'`
			: undefined;

	return combine([
		or(...mountClauses),
		prefixClause,
		statusClause,
		isNull(memoryVfsNodes.revokedAt),
		or(isNull(memoryVfsNodes.expiresAt), gt(memoryVfsNodes.expiresAt, now)),
		or(isNull(memoryVfsNodes.validUntil), gt(memoryVfsNodes.validUntil, now)),
		visibilityClause,
	]);
}

export async function listVfsTree(
	ctx: MemoryRuntimeContext,
	input: {
		readonly callerIsAdmin?: boolean | undefined;
		readonly includePending?: boolean | undefined;
		readonly limit?: number | undefined;
		readonly pathPrefix?: string | undefined;
		readonly sessionId: string;
	},
): Promise<MemoryVfsTreeEntry[]> {
	const resolved = await resolveSessionMounts(ctx, input.sessionId, {
		callerIsAdmin: input.callerIsAdmin,
	});
	const predicate = buildMountPredicate(
		ctx,
		resolved,
		input.pathPrefix,
		input.includePending === true,
	);
	if (predicate === undefined) return [];
	const limit = Math.min(200, Math.max(1, Math.floor(input.limit ?? 60)));
	// Per-run journals sort before pitfalls/strategy/ui, so unbounded they would crowd the
	// playbooks out of a Goal notebook listing. Show the newest few unless `log/` is requested.
	const wantsLogs = /^\/?projects\/[^/]+\/log(\/|$)/u.test(input.pathPrefix ?? "");
	const logCap = wantsLogs
		? undefined
		: sql`(${memoryVfsNodes.scope} != 'project' OR ${memoryVfsNodes.vfsPath} NOT LIKE 'log/%' OR ${memoryVfsNodes.id} IN (SELECT n2.id FROM memory_vfs_nodes n2 WHERE n2.scope = 'project' AND n2.owner_id = ${memoryVfsNodes.ownerId} AND n2.vfs_path LIKE 'log/%' ORDER BY n2.updated_at DESC LIMIT ${GOAL_NOTEBOOK_TREE_LOG_LIMIT}))`;
	const rows = await ctx
		.db()
		.select()
		.from(memoryVfsNodes)
		.where(combine([predicate, logCap]))
		.orderBy(desc(memoryVfsNodes.pinned), asc(memoryVfsNodes.scope), asc(memoryVfsNodes.vfsPath))
		.limit(limit);

	return rows.map((row) => {
		const headings = readCachedOrParseHeadings(row.markdownBody, row.headingsJson);
		const lineCount = normalizeNewlines(row.markdownBody).split("\n").length;
		return {
			headingCount: headings.length,
			kind: row.kind,
			lineCount,
			mountPath: formatMountPath(row.scope, row.ownerId, row.vfsPath),
			pinned: row.pinned === 1,
			revision: row.revision,
			scope: row.scope,
			status: row.status,
			summary: row.summary,
			title: row.title,
			updatedAt: row.updatedAt,
		};
	});
}

export async function readVfsDocument(
	ctx: MemoryRuntimeContext,
	input: {
		readonly callerIsAdmin?: boolean | undefined;
		readonly endLine?: number | undefined;
		readonly maxLines?: number | undefined;
		readonly path: string;
		readonly section?: string | undefined;
		readonly sessionId: string;
		readonly startLine?: number | undefined;
	},
): Promise<MemoryVfsReadOutput> {
	const resolved = await resolveSessionMounts(ctx, input.sessionId, {
		callerIsAdmin: input.callerIsAdmin,
	});
	const parsed = parsePathWithFragment(input.path);
	const target = resolveTargetFileMount(parsed.rawPath, resolved.chatOwnerId);
	const canReadMount = resolved.mounts.some(
		(mount) => mount.scope === target.scope && mount.ownerId === target.ownerId,
	);
	if (!canReadMount) {
		throw new Error(`Access denied: mount '${target.mountPath}' is outside this session's scope.`);
	}
	const now = nowIso(ctx.now());
	const [row] = await ctx
		.db()
		.select()
		.from(memoryVfsNodes)
		.where(
			and(
				eq(memoryVfsNodes.scope, target.scope),
				eq(memoryVfsNodes.ownerId, target.ownerId),
				eq(memoryVfsNodes.vfsPath, target.vfsPath),
				inArray(memoryVfsNodes.status, ["active", "pending"]),
				isNull(memoryVfsNodes.revokedAt),
				or(isNull(memoryVfsNodes.expiresAt), gt(memoryVfsNodes.expiresAt, now)),
			),
		)
		.limit(1);
	if (row === undefined) throw new Error(`VFS file not found: '${target.mountPath}'.`);
	if (resolved.policy.sharedMemoryEnabled === false && row.visibility === "shared") {
		throw new Error("Access denied: shared memory is disabled for this conversation.");
	}
	const cachedHeadings = readCachedOrParseHeadings(row.markdownBody, row.headingsJson);
	const sliced = sliceMarkdownDocument(row.markdownBody, {
		endLine: input.endLine,
		headings: cachedHeadings,
		maxLines: input.maxLines,
		section: input.section ?? parsed.section,
		startLine: input.startLine,
	});
	return {
		endLine: sliced.endLine,
		headings: sliced.headings,
		kind: row.kind,
		mountPath: target.mountPath,
		numberedText: sliced.numberedText,
		pinned: row.pinned === 1,
		revision: row.revision,
		scope: row.scope,
		startLine: sliced.startLine,
		status: row.status,
		summary: row.summary,
		title: row.title,
		totalLines: sliced.totalLines,
		truncated: sliced.truncated,
		updatedAt: row.updatedAt,
	};
}

export async function grepVfsDocuments(
	ctx: MemoryRuntimeContext,
	input: {
		readonly callerIsAdmin?: boolean | undefined;
		readonly limit?: number | undefined;
		readonly pathPrefix?: string | undefined;
		readonly query: string;
		readonly sessionId: string;
	},
): Promise<MemoryVfsGrepMatch[]> {
	const query = input.query.trim();
	if (query.length === 0) return [];
	const resolved = await resolveSessionMounts(ctx, input.sessionId, {
		callerIsAdmin: input.callerIsAdmin,
	});
	const predicate = buildMountPredicate(ctx, resolved, input.pathPrefix, false);
	if (predicate === undefined) return [];
	const limit = Math.min(50, Math.max(1, Math.floor(input.limit ?? 12)));
	const database = ctx.db();

	const tokens = extractMemoryTokens(query, 16);
	const rawClean = query.toLowerCase().normalize("NFKC");
	const effectiveTokens = tokens.length > 0 ? tokens : [rawClean];
	const { ftsMatchQuery, shortTokens } = partitionTrigramTokens(effectiveTokens);
	const directPhrase =
		Array.from(rawClean).length >= 3 && !rawClean.includes("\n")
			? `"${rawClean.replaceAll('"', '""')}"`
			: undefined;
	const combinedFtsQuery =
		directPhrase !== undefined && ftsMatchQuery !== undefined && ftsMatchQuery !== directPhrase
			? `${directPhrase} OR ${ftsMatchQuery}`
			: (directPhrase ?? ftsMatchQuery);

	const matchedById = new Map<string, { rankScore: number; row: VfsNodeRow }>();
	let ftsRan = false;
	if (combinedFtsQuery !== undefined) {
		try {
			const ftsRows = await database
				.select()
				.from(memoryVfsNodes)
				.where(
					combine([
						predicate,
						sql`rowid IN (SELECT rowid FROM memory_vfs_fts WHERE memory_vfs_fts MATCH ${combinedFtsQuery})`,
					]),
				)
				.orderBy(desc(memoryVfsNodes.pinned), desc(memoryVfsNodes.importance))
				.limit(limit * 3);
			for (const [idx, row] of ftsRows.entries()) {
				matchedById.set(row.id, { rankScore: 1 - idx * 0.01, row });
			}
			ftsRan = true;
		} catch {
			ftsRan = false;
		}
	}

	const fallbackTokens = ftsRan ? shortTokens : effectiveTokens;
	if (fallbackTokens.length > 0 || (!ftsRan && rawClean.length > 0)) {
		const terms = fallbackTokens.length > 0 ? fallbackTokens : [rawClean];
		const likeClauses = terms.flatMap((term) => {
			const pattern = `%${escapeLike(term)}%`;
			return [
				sql`${memoryVfsNodes.vfsPath} LIKE ${pattern} ESCAPE '\\'`,
				sql`${memoryVfsNodes.title} LIKE ${pattern} ESCAPE '\\'`,
				sql`${memoryVfsNodes.summary} LIKE ${pattern} ESCAPE '\\'`,
				sql`${memoryVfsNodes.markdownBody} LIKE ${pattern} ESCAPE '\\'`,
			];
		});
		const rows = await database
			.select()
			.from(memoryVfsNodes)
			.where(combine([predicate, or(...likeClauses)]))
			.orderBy(desc(memoryVfsNodes.pinned), desc(memoryVfsNodes.updatedAt))
			.limit(limit * 2);
		for (const row of rows) {
			if (!matchedById.has(row.id)) matchedById.set(row.id, { rankScore: 0.75, row });
		}
	}

	const results: MemoryVfsGrepMatch[] = [];
	for (const { rankScore, row } of matchedById.values()) {
		const haystack =
			`${row.vfsPath}\n${row.title}\n${row.summary}\n${row.markdownBody}`.toLowerCase();
		const exactBonus = haystack.includes(rawClean) ? 0.25 : 0;
		const pinBonus = row.pinned === 1 ? 0.1 : 0;
		const hit = findMatchingLineAndSnippet(row.markdownBody, query, effectiveTokens);
		results.push({
			line: hit.line,
			mountPath: formatMountPath(row.scope, row.ownerId, row.vfsPath),
			score: Number((rankScore + exactBonus + pinBonus).toFixed(4)),
			snippet: hit.snippet,
			summary: row.summary,
			title: row.title,
		});
	}

	return results
		.toSorted((left, right) =>
			right.score !== left.score
				? right.score - left.score
				: left.mountPath.localeCompare(right.mountPath),
		)
		.slice(0, limit);
}
