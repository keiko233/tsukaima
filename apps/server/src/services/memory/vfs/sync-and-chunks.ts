import { and, eq, inArray, or } from "drizzle-orm";
import type { MemoryScope, MemoryStatus, MemoryVfsScope } from "@tsukaima/contracts";
import {
	memories,
	memoryEpisodes,
	memoryVfsChunks,
	memoryVfsNodes,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { sha256Hex } from "../episode-sanitize.ts";
import { loadSession } from "../session-ownership.ts";
import { computeMemoryDedupeKey } from "../tokenizer-scoring.ts";
import type { MemoryRow, MemoryRuntimeContext } from "../types.ts";
import { normalizeNewlines, parseMarkdownHeadings } from "./markdown.ts";
import { chatOwnerIdForSession } from "./mounts-and-search.ts";
import { sanitizeSlugSegment } from "./paths.ts";

const MAX_CHUNK_CHARS = 1_200;

export type VfsSqlTransaction = Parameters<Parameters<TsukaimaDatabase["transaction"]>[0]>[0];

export interface MarkdownSectionChunk {
	readonly chunkIndex: number;
	readonly chunkText: string;
	readonly contentSha256: string;
	readonly headingPath: string;
}

export function encodeFloat32Blob(vector: readonly number[]): Uint8Array {
	const arr = new Float32Array(vector.length);
	for (let i = 0; i < vector.length; i += 1) {
		arr[i] = vector[i] ?? 0;
	}
	return new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
}

export function decodeFloat32Blob(
	raw: Uint8Array | ArrayBuffer | null | undefined,
): Float32Array | undefined {
	if (raw === null || raw === undefined) return undefined;
	const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
	if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) return undefined;
	if (bytes.byteOffset % 4 === 0) {
		return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
	}
	const copy = new Uint8Array(bytes.byteLength);
	copy.set(bytes);
	return new Float32Array(copy.buffer);
}

export function vectorNormFloat32(v: Float32Array): number {
	let sum = 0;
	for (let i = 0; i < v.length; i += 1) sum += v[i]! * v[i]!;
	return Math.sqrt(sum);
}

export function cosineFloat32WithNorm(a: Float32Array, normA: number, b: Float32Array): number {
	const len = Math.min(a.length, b.length);
	if (len === 0 || normA <= 0) return 0;
	let d0 = 0;
	let d1 = 0;
	let d2 = 0;
	let d3 = 0;
	let n0 = 0;
	let n1 = 0;
	let n2 = 0;
	let n3 = 0;
	const end4 = len - (len & 3);
	let i = 0;
	for (; i < end4; i += 4) {
		const a0 = a[i]!;
		const a1 = a[i + 1]!;
		const a2 = a[i + 2]!;
		const a3 = a[i + 3]!;
		const b0 = b[i]!;
		const b1 = b[i + 1]!;
		const b2 = b[i + 2]!;
		const b3 = b[i + 3]!;
		d0 += a0 * b0;
		d1 += a1 * b1;
		d2 += a2 * b2;
		d3 += a3 * b3;
		n0 += b0 * b0;
		n1 += b1 * b1;
		n2 += b2 * b2;
		n3 += b3 * b3;
	}
	for (; i < len; i += 1) {
		const av = a[i]!;
		const bv = b[i]!;
		d0 += av * bv;
		n0 += bv * bv;
	}
	const normB = n0 + n1 + n2 + n3;
	return normB <= 0 ? 0 : (d0 + d1 + d2 + d3) / (normA * Math.sqrt(normB));
}

export function cosineFloat32(a: Float32Array, b: Float32Array): number {
	return cosineFloat32WithNorm(a, vectorNormFloat32(a), b);
}

export function splitMarkdownIntoChunks(
	title: string,
	summary: string,
	markdownBody: string,
): MarkdownSectionChunk[] {
	const normalized = normalizeNewlines(markdownBody).trim();
	const sections: { readonly body: string; readonly headingPath: string }[] = [];
	const stack: { level: number; title: string }[] = [];
	let currentLines: string[] = [];
	let currentPath = title.trim() || "Document";

	const flush = () => {
		const text = currentLines.join("\n").trim();
		if (text.length > 0) {
			sections.push({ body: text, headingPath: currentPath });
		}
		currentLines = [];
	};

	for (const line of normalized.split("\n")) {
		const match = /^(#{1,4})\s+(.+?)\s*$/u.exec(line);
		if (match !== null) {
			flush();
			const level = match[1]!.length;
			const headingTitle = match[2]!.trim();
			while (stack.length > 0 && stack.at(-1)!.level >= level) {
				stack.pop();
			}
			stack.push({ level, title: headingTitle });
			currentPath = stack.map((item) => item.title).join(" > ");
			currentLines.push(line);
		} else {
			currentLines.push(line);
		}
	}
	flush();

	if (sections.length === 0 && summary.trim().length > 0) {
		sections.push({ body: summary.trim(), headingPath: currentPath });
	}

	const chunks: MarkdownSectionChunk[] = [];
	for (const section of sections) {
		if (section.body.length <= MAX_CHUNK_CHARS) {
			const prefixed = `[${section.headingPath}]\n${section.body}`;
			chunks.push({
				chunkIndex: chunks.length,
				chunkText: prefixed,
				contentSha256: sha256Hex(prefixed),
				headingPath: section.headingPath,
			});
			continue;
		}
		let start = 0;
		while (start < section.body.length) {
			let end = Math.min(section.body.length, start + MAX_CHUNK_CHARS);
			if (end < section.body.length) {
				const nl = section.body.lastIndexOf("\n", end);
				if (nl > start + 200) end = nl;
			}
			const slice = section.body.slice(start, end).trim();
			if (slice.length > 0) {
				const prefixed = `[${section.headingPath}]\n${slice}`;
				chunks.push({
					chunkIndex: chunks.length,
					chunkText: prefixed,
					contentSha256: sha256Hex(prefixed),
					headingPath: section.headingPath,
				});
			}
			start = Math.max(start + 1, end);
		}
	}
	return chunks;
}

export function syncNodeChunksTx(
	tx: VfsSqlTransaction,
	input: {
		readonly idFactory: () => string;
		readonly markdownBody: string;
		readonly nodeId: string;
		readonly now: string;
		readonly summary: string;
		readonly title: string;
	},
): void {
	const nextChunks = splitMarkdownIntoChunks(input.title, input.summary, input.markdownBody);
	const existing = tx
		.select()
		.from(memoryVfsChunks)
		.where(eq(memoryVfsChunks.nodeId, input.nodeId))
		.all();
	const preservedBySha = new Map<
		string,
		{
			readonly embeddingBlob: Uint8Array | null;
			readonly embeddingDim: number | null;
			readonly embeddingModel: string | null;
		}
	>();
	for (const row of existing) {
		if (row.embeddingBlob !== null && !preservedBySha.has(row.contentSha256)) {
			preservedBySha.set(row.contentSha256, {
				embeddingBlob: row.embeddingBlob,
				embeddingDim: row.embeddingDim,
				embeddingModel: row.embeddingModel,
			});
		}
	}

	tx.delete(memoryVfsChunks).where(eq(memoryVfsChunks.nodeId, input.nodeId)).run();
	for (const chunk of nextChunks) {
		const cached = preservedBySha.get(chunk.contentSha256);
		tx.insert(memoryVfsChunks)
			.values({
				chunkIndex: chunk.chunkIndex,
				chunkText: chunk.chunkText,
				contentSha256: chunk.contentSha256,
				embeddingBlob: cached?.embeddingBlob ?? null,
				embeddingDim: cached?.embeddingDim ?? null,
				embeddingModel: cached?.embeddingModel ?? null,
				headingPath: chunk.headingPath,
				id: `vfschk_${input.idFactory()}`,
				nodeId: input.nodeId,
				updatedAt: input.now,
			})
			.run();
	}
}

export function validateSourceEpisodeIdsTx(
	tx: VfsSqlTransaction,
	input: {
		readonly episodeIds: readonly string[] | undefined;
		readonly ownerId: string;
		readonly readableConversationIds: readonly string[];
		readonly scope: MemoryVfsScope;
	},
): string[] {
	if (input.episodeIds === undefined || input.episodeIds.length === 0) return [];
	const unique = [
		...new Set(input.episodeIds.map((id) => id.trim()).filter((id) => id.length > 0)),
	];
	if (unique.length === 0) return [];

	const scopeChecks = [
		input.readableConversationIds.length > 0
			? inArray(memoryEpisodes.conversationId, [...input.readableConversationIds])
			: undefined,
		input.scope === "project" || input.scope === "user"
			? and(eq(memoryEpisodes.scope, input.scope), eq(memoryEpisodes.ownerId, input.ownerId))
			: undefined,
	].filter((c) => c !== undefined);

	if (scopeChecks.length === 0) return [];
	const validRows = tx
		.select({ id: memoryEpisodes.id })
		.from(memoryEpisodes)
		.where(
			and(
				inArray(memoryEpisodes.id, unique),
				eq(memoryEpisodes.status, "active"),
				or(...scopeChecks),
			),
		)
		.all();
	const validSet = new Set(validRows.map((r) => r.id));
	return unique.filter((id) => validSet.has(id));
}

export function supersedeVfsNodeTx(
	tx: VfsSqlTransaction,
	input: {
		readonly newNodeId: string;
		readonly now: string;
		readonly ownerId: string;
		readonly scope: MemoryVfsScope;
		readonly supersedeNodeId: string;
	},
): void {
	if (input.supersedeNodeId === input.newNodeId) return;
	const [oldNode] = tx
		.select()
		.from(memoryVfsNodes)
		.where(
			and(
				eq(memoryVfsNodes.id, input.supersedeNodeId),
				eq(memoryVfsNodes.scope, input.scope),
				eq(memoryVfsNodes.ownerId, input.ownerId),
			),
		)
		.limit(1)
		.all();
	if (oldNode === undefined) return;
	tx.update(memoryVfsNodes)
		.set({
			supersededById: input.newNodeId,
			updatedAt: input.now,
			validUntil: oldNode.validUntil ?? input.now,
		})
		.where(eq(memoryVfsNodes.id, oldNode.id))
		.run();
	if (oldNode.legacyMemoryId !== null) {
		tx.update(memories)
			.set({
				expiresAt: oldNode.expiresAt ?? input.now,
				updatedAt: input.now,
			})
			.where(eq(memories.id, oldNode.legacyMemoryId))
			.run();
	}
}

export function upsertLinkedLegacyMemoryTx(
	tx: VfsSqlTransaction,
	input: {
		readonly confidence: number;
		readonly content: string;
		readonly createdBy: "agent" | "user" | "migration" | "system" | "task";
		readonly dedupeKey: string;
		readonly existingLegacyId: string | null;
		readonly expiresAt: string | null;
		readonly idFactory: () => string;
		readonly importance: number;
		readonly kind: string;
		readonly now: string;
		readonly ownerId: string;
		readonly pinned: number;
		readonly scope: MemoryVfsScope;
		readonly sessionId: string;
		readonly status: MemoryStatus;
		readonly summary: string;
		readonly vfsPath: string;
		readonly visibility: string;
	},
): string {
	const conversationId = input.scope === "conversation" ? input.sessionId : null;
	const subjectUserId = input.scope === "user" ? input.ownerId : null;
	const projectId = input.scope === "project" ? input.ownerId : null;

	if (input.existingLegacyId !== null) {
		const updated = tx
			.update(memories)
			.set({
				confidence: input.confidence,
				content: input.content,
				dedupeKey: input.dedupeKey,
				embeddingJson: null,
				embeddingModel: null,
				expiresAt: input.expiresAt,
				importance: input.importance,
				kind: input.kind,
				pinned: input.pinned,
				revokedAt: null,
				status: input.status,
				summary: input.summary,
				updatedAt: input.now,
				visibility: input.visibility,
			})
			.where(eq(memories.id, input.existingLegacyId))
			.returning({ id: memories.id })
			.all();
		if (updated[0] !== undefined) return updated[0].id;
	}

	const id = input.idFactory();
	tx.insert(memories)
		.values({
			confidence: input.confidence,
			content: input.content,
			conversationId,
			createdAt: input.now,
			createdBy: input.createdBy,
			dedupeKey: input.dedupeKey,
			evidenceJson: JSON.stringify({ source: "memory_vfs", vfsPath: input.vfsPath }),
			expiresAt: input.expiresAt,
			id,
			importance: input.importance,
			kind: input.kind,
			pinned: input.pinned,
			projectId,
			revokedAt: null,
			scope: input.scope as MemoryScope,
			sourceConversationId: input.sessionId,
			status: input.status,
			subjectUserId,
			summary: input.summary,
			updatedAt: input.now,
			visibility: input.visibility,
		})
		.run();
	return id;
}

export async function syncVfsFromLegacyMemory(
	ctx: MemoryRuntimeContext,
	row: MemoryRow,
): Promise<void> {
	try {
		const database = ctx.db();
		const vfsScope: MemoryVfsScope = row.scope === "ephemeral" ? "conversation" : row.scope;
		let ownerId = "_";
		if (vfsScope === "user") {
			ownerId = row.subjectUserId ?? "_";
		} else if (vfsScope === "project") {
			ownerId = row.projectId ?? "_";
		} else if (vfsScope === "conversation" && row.conversationId !== null) {
			const session = await loadSession(ctx, row.conversationId);
			ownerId =
				session !== undefined
					? await chatOwnerIdForSession(ctx, session)
					: `session:${row.conversationId}`;
		}

		const isActiveWarm =
			row.kind === "summary" &&
			row.dedupeKey?.startsWith("warm:") === true &&
			row.status === "active" &&
			row.revokedAt === null;
		const defaultVfsPath = isActiveWarm
			? "state/warm-state.md"
			: `${sanitizeSlugSegment(row.kind, "fact")}/${sanitizeSlugSegment(row.id, "memory")}.md`;
		const title = row.summary.trim().slice(0, 120) || row.kind;
		const bodyHasHeading = /^\s*#{1,4}\s+/u.test(row.content);
		const markdownBody = bodyHasHeading
			? `${normalizeNewlines(row.content).trimEnd()}\n`
			: `# ${title}\n\n${normalizeNewlines(row.content).trimEnd()}\n`;
		const headingsJson = JSON.stringify(parseMarkdownHeadings(markdownBody));
		const summary = row.summary.slice(0, 400);

		database.transaction((tx) => {
			const [existingByLegacy] = tx
				.select()
				.from(memoryVfsNodes)
				.where(eq(memoryVfsNodes.legacyMemoryId, row.id))
				.limit(1)
				.all();

			if (existingByLegacy !== undefined) {
				let nextVfsPath = existingByLegacy.vfsPath;
				if (existingByLegacy.vfsPath === "state/warm-state.md" && !isActiveWarm) {
					nextVfsPath = `${sanitizeSlugSegment(row.kind, "summary")}/${sanitizeSlugSegment(row.id, "warm")}.md`;
				}
				tx.update(memoryVfsNodes)
					.set({
						confidence: row.confidence,
						expiresAt: row.expiresAt,
						headingsJson,
						importance: row.importance,
						kind: row.kind,
						markdownBody,
						ownerId,
						pinned: row.pinned,
						revision: existingByLegacy.revision + 1,
						revokedAt: row.revokedAt,
						scope: vfsScope,
						status: row.status,
						summary,
						title,
						updatedAt: row.updatedAt,
						vfsPath: nextVfsPath,
						visibility: row.visibility,
					})
					.where(eq(memoryVfsNodes.id, existingByLegacy.id))
					.run();
				if (row.status === "active" && row.revokedAt === null) {
					syncNodeChunksTx(tx, {
						idFactory: () => ctx.id(),
						markdownBody,
						nodeId: existingByLegacy.id,
						now: row.updatedAt,
						summary,
						title,
					});
				} else {
					tx.delete(memoryVfsChunks).where(eq(memoryVfsChunks.nodeId, existingByLegacy.id)).run();
				}
				return;
			}

			if (isActiveWarm) {
				const [existingWarmSlot] = tx
					.select()
					.from(memoryVfsNodes)
					.where(
						and(
							eq(memoryVfsNodes.scope, vfsScope),
							eq(memoryVfsNodes.ownerId, ownerId),
							eq(memoryVfsNodes.vfsPath, "state/warm-state.md"),
						),
					)
					.limit(1)
					.all();
				if (existingWarmSlot !== undefined) {
					tx.update(memoryVfsNodes)
						.set({
							confidence: row.confidence,
							expiresAt: row.expiresAt,
							headingsJson,
							importance: row.importance,
							kind: row.kind,
							legacyMemoryId: row.id,
							markdownBody,
							pinned: row.pinned,
							revision: existingWarmSlot.revision + 1,
							revokedAt: row.revokedAt,
							status: row.status,
							summary,
							title,
							updatedAt: row.updatedAt,
							visibility: row.visibility,
						})
						.where(eq(memoryVfsNodes.id, existingWarmSlot.id))
						.run();
					syncNodeChunksTx(tx, {
						idFactory: () => ctx.id(),
						markdownBody,
						nodeId: existingWarmSlot.id,
						now: row.updatedAt,
						summary,
						title,
					});
					return;
				}
			}

			const nodeId = `vfs_${row.id}`;
			const inserted = tx
				.insert(memoryVfsNodes)
				.values({
					confidence: row.confidence,
					createdAt: row.createdAt,
					createdBy: row.createdBy,
					expiresAt: row.expiresAt,
					headingsJson,
					id: nodeId,
					importance: row.importance,
					kind: row.kind,
					legacyMemoryId: row.id,
					markdownBody,
					ownerId,
					pinned: row.pinned,
					revision: 1,
					revokedAt: row.revokedAt,
					scope: vfsScope,
					sourceConversationId: row.sourceConversationId ?? row.conversationId,
					status: row.status,
					summary,
					title,
					updatedAt: row.updatedAt,
					vfsPath: defaultVfsPath,
					visibility: row.visibility,
				})
				.onConflictDoNothing()
				.returning({ id: memoryVfsNodes.id })
				.all();
			if (inserted.length > 0 && row.status === "active" && row.revokedAt === null) {
				syncNodeChunksTx(tx, {
					idFactory: () => ctx.id(),
					markdownBody,
					nodeId,
					now: row.updatedAt,
					summary,
					title,
				});
			}
		});
	} catch (error) {
		ctx.logger.debug("memory vfs legacy sync skipped", {
			error: error instanceof Error ? error.message : String(error),
			memoryId: row.id,
		});
	}
}

export function computeVfsMemoryDedupeKey(input: {
	readonly conversationId: string | null;
	readonly kind: string;
	readonly ownerId: string;
	readonly scope: MemoryVfsScope;
	readonly summary: string;
	readonly vfsPath: string;
}): string {
	return computeMemoryDedupeKey({
		conversationId: input.conversationId,
		kind: input.kind,
		projectId: input.scope === "project" ? input.ownerId : null,
		scope: input.scope,
		subjectUserId: input.scope === "user" ? input.ownerId : null,
		text: `${input.vfsPath}:${input.summary}`,
	});
}
