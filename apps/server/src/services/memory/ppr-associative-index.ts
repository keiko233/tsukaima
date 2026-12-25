import { extractMemoryTokens } from "./tokenizer-scoring.ts";

export interface PprPassageNode {
	readonly digest?: string | undefined;
	readonly id: string;
	readonly links?: readonly string[] | undefined;
	readonly text: string;
}

export interface PprQueryOptions {
	readonly alpha?: number | undefined; // teleport probability (default 0.15 => damping 0.85)
	readonly iterations?: number | undefined; // power iterations (default 4)
	readonly seedPassageIds?: readonly string[] | undefined;
}

const EPISODE_REF_RE = /\bepisode:[A-Za-z0-9._:-]+/giu;
const VFS_LINK_RE = /\/(?:chat|projects|procedural|profile)\/[A-Za-z0-9._/-]+/giu;
const WIKI_LINK_RE = /\[\[([^\]]+)\]\]/gu;
const PPR_INDEX_CACHE_MAX = 16;

const pprIndexCache = new Map<string, PprAssociativeIndex>();
let pprRefCache = new WeakMap<readonly PprPassageNode[], PprAssociativeIndex>();

export function clearPprAssociativeIndexCache(): void {
	pprIndexCache.clear();
	pprRefCache = new WeakMap<readonly PprPassageNode[], PprAssociativeIndex>();
}

function fnv1aHash(str: string, seed = 0x811c9dc5): number {
	let h = seed >>> 0;
	for (let i = 0; i < str.length; i += 1) {
		h ^= str.charCodeAt(i);
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h >>> 0;
}

function computePassagePoolKey(passages: readonly PprPassageNode[]): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (const p of passages) {
		h1 = fnv1aHash(p.id, h1);
		h1 = Math.imul(h1 ^ p.text.length, 0x01000193) >>> 0;
		h2 = fnv1aHash(p.digest ?? p.text, h2);
		if (p.links !== undefined && p.links.length > 0) {
			h2 = fnv1aHash(p.links.join("|"), h2);
		}
	}
	return `${passages.length}:${h1.toString(36)}:${h2.toString(36)}`;
}

/**
 * Bounded 16-entry LRU + WeakMap reference cache over `PprAssociativeIndex` so repeated recalls
 * across an unchanged candidate pool reuse CSR typed arrays in O(1) without rehashing full texts.
 */
export function getCachedPprAssociativeIndex(
	passages: readonly PprPassageNode[],
): PprAssociativeIndex {
	const refHit = pprRefCache.get(passages);
	if (refHit !== undefined) return refHit;
	const key = computePassagePoolKey(passages);
	const hit = pprIndexCache.get(key);
	if (hit !== undefined) {
		pprIndexCache.delete(key);
		pprIndexCache.set(key, hit);
		pprRefCache.set(passages, hit);
		return hit;
	}
	const built = PprAssociativeIndex.build(passages);
	if (pprIndexCache.size >= PPR_INDEX_CACHE_MAX) {
		const oldest = pprIndexCache.keys().next().value;
		if (oldest !== undefined) pprIndexCache.delete(oldest);
	}
	pprIndexCache.set(key, built);
	pprRefCache.set(passages, built);
	return built;
}

function extractGraphTokens(text: string, links?: readonly string[]): string[] {
	const out = new Set<string>(extractMemoryTokens(text));
	for (const match of text.matchAll(EPISODE_REF_RE)) {
		out.add(match[0].toLowerCase());
	}
	for (const match of text.matchAll(VFS_LINK_RE)) {
		out.add(match[0].toLowerCase());
	}
	for (const match of text.matchAll(WIKI_LINK_RE)) {
		const inner = match[1]?.trim().toLowerCase();
		if (inner !== undefined && inner.length > 0) out.add(inner);
	}
	if (links !== undefined) {
		for (const link of links) {
			const clean = link.trim().toLowerCase();
			if (clean.length > 0) out.add(clean);
		}
	}
	return [...out];
}

/**
 * HippoRAG 2-inspired in-RAM Compressed Sparse Row (CSR) bipartite phrase-passage
 * Personalized PageRank index with dangling-node teleport mass conservation.
 * Zero Neo4j, zero online LLM calls, < 2ms runtime.
 */
export class PprAssociativeIndex {
	readonly #colIndices: Int32Array;
	readonly #edgeWeights: Float32Array;
	readonly #passageCount: number;
	readonly #passageIdByIdx: readonly string[];
	readonly #passageIdxById: ReadonlyMap<string, number>;
	readonly #phraseIdxByToken: ReadonlyMap<string, number>;
	readonly #rowOffsets: Int32Array;
	readonly #scratchCurr: Float32Array;
	readonly #scratchNext: Float32Array;
	readonly #scratchReset: Float32Array;
	readonly #totalNodes: number;

	private constructor(params: {
		colIndices: Int32Array;
		edgeWeights: Float32Array;
		passageCount: number;
		passageIdByIdx: readonly string[];
		passageIdxById: ReadonlyMap<string, number>;
		phraseIdxByToken: ReadonlyMap<string, number>;
		rowOffsets: Int32Array;
		totalNodes: number;
	}) {
		this.#colIndices = params.colIndices;
		this.#edgeWeights = params.edgeWeights;
		this.#passageCount = params.passageCount;
		this.#passageIdByIdx = params.passageIdByIdx;
		this.#passageIdxById = params.passageIdxById;
		this.#phraseIdxByToken = params.phraseIdxByToken;
		this.#rowOffsets = params.rowOffsets;
		this.#totalNodes = params.totalNodes;
		this.#scratchReset = new Float32Array(params.totalNodes);
		this.#scratchCurr = new Float32Array(params.totalNodes);
		this.#scratchNext = new Float32Array(params.totalNodes);
	}

	static build(passages: readonly PprPassageNode[]): PprAssociativeIndex {
		const passageCount = passages.length;
		const passageIdByIdx: string[] = [];
		const passageIdxById = new Map<string, number>();
		const phraseIdxByToken = new Map<string, number>();
		const passageAdj: number[][] = Array.from({ length: passageCount }, () => []);
		const phraseAdj: number[][] = [];

		for (const [pIdx, passage] of passages.entries()) {
			passageIdByIdx.push(passage.id);
			passageIdxById.set(passage.id, pIdx);
			const tokens = extractGraphTokens(passage.text, passage.links);
			for (const tok of tokens) {
				let tLocalIdx = phraseIdxByToken.get(tok);
				if (tLocalIdx === undefined) {
					tLocalIdx = phraseAdj.length;
					phraseIdxByToken.set(tok, tLocalIdx);
					phraseAdj.push([]);
				}
				const tGlobalIdx = passageCount + tLocalIdx;
				passageAdj[pIdx]!.push(tGlobalIdx);
				phraseAdj[tLocalIdx]!.push(pIdx);
			}
		}

		const totalNodes = passageCount + phraseAdj.length;
		const degree = new Int32Array(totalNodes);
		for (let i = 0; i < passageCount; i += 1) {
			degree[i] = passageAdj[i]!.length;
		}
		for (let t = 0; t < phraseAdj.length; t += 1) {
			degree[passageCount + t] = phraseAdj[t]!.length;
		}

		const rowOffsets = new Int32Array(totalNodes + 1);
		let totalEdges = 0;
		for (let u = 0; u < totalNodes; u += 1) {
			rowOffsets[u] = totalEdges;
			totalEdges += degree[u]!;
		}
		rowOffsets[totalNodes] = totalEdges;

		const colIndices = new Int32Array(totalEdges);
		const edgeWeights = new Float32Array(totalEdges);
		for (let u = 0; u < totalNodes; u += 1) {
			const neighbors = u < passageCount ? passageAdj[u]! : phraseAdj[u - passageCount]!;
			const offset = rowOffsets[u]!;
			let sumW = 0;
			const invSqrtDegU = neighbors.length > 0 ? 1 / Math.sqrt(neighbors.length) : 0;
			for (let k = 0; k < neighbors.length; k += 1) {
				const v = neighbors[k]!;
				const degV = degree[v]!;
				const w = degV > 0 ? invSqrtDegU / Math.sqrt(degV) : 0;
				colIndices[offset + k] = v;
				edgeWeights[offset + k] = w;
				sumW += w;
			}
			if (sumW > 0) {
				for (let k = 0; k < neighbors.length; k += 1) {
					edgeWeights[offset + k] = edgeWeights[offset + k]! / sumW;
				}
			}
		}

		return new PprAssociativeIndex({
			colIndices,
			edgeWeights,
			passageCount,
			passageIdByIdx,
			passageIdxById,
			phraseIdxByToken,
			rowOffsets,
			totalNodes,
		});
	}

	/**
	 * Runs `iterations` (default 4) power iterations of Personalized PageRank
	 * with teleport `alpha` (default 0.15, damping 0.85) over the CSR graph,
	 * redistributing dangling-node (`out-degree === 0`) mass back via `reset`.
	 */
	score(query: string, options?: PprQueryOptions): Map<string, number> {
		const out = new Map<string, number>();
		if (this.#passageCount === 0 || this.#totalNodes === 0) return out;

		const alpha = Math.max(0.01, Math.min(0.99, options?.alpha ?? 0.15));
		const damping = 1 - alpha;
		const iterations = Math.max(1, Math.min(12, Math.trunc(options?.iterations ?? 4)));

		const reset = this.#scratchReset;
		reset.fill(0);
		let resetWeight = 0;

		const queryTokens = extractGraphTokens(query);
		for (const tok of queryTokens) {
			const tLocalIdx = this.#phraseIdxByToken.get(tok);
			if (tLocalIdx === undefined) continue;
			const gIdx = this.#passageCount + tLocalIdx;
			const deg = this.#rowOffsets[gIdx + 1]! - this.#rowOffsets[gIdx]!;
			const w = deg > 0 ? 1 / Math.sqrt(deg) : 0;
			reset[gIdx] = reset[gIdx]! + w;
			resetWeight += w;
		}
		if (options?.seedPassageIds !== undefined) {
			for (const seedId of options.seedPassageIds) {
				const pIdx = this.#passageIdxById.get(seedId);
				if (pIdx === undefined) continue;
				reset[pIdx] = reset[pIdx]! + 0.5;
				resetWeight += 0.5;
			}
		}
		if (resetWeight <= 0) return out;

		for (let i = 0; i < this.#totalNodes; i += 1) {
			if (reset[i]! > 0) reset[i] = reset[i]! / resetWeight;
		}

		let curr = this.#scratchCurr;
		curr.set(reset);
		let next = this.#scratchNext;
		for (let iter = 0; iter < iterations; iter += 1) {
			for (let i = 0; i < this.#totalNodes; i += 1) {
				next[i] = alpha * reset[i]!;
			}
			let danglingMass = 0;
			for (let u = 0; u < this.#totalNodes; u += 1) {
				const mass = curr[u]!;
				if (mass <= 0) continue;
				const start = this.#rowOffsets[u]!;
				const end = this.#rowOffsets[u + 1]!;
				if (start === end) {
					danglingMass += mass;
					continue;
				}
				const pushed = damping * mass;
				for (let e = start; e < end; e += 1) {
					const v = this.#colIndices[e]!;
					next[v] = next[v]! + pushed * this.#edgeWeights[e]!;
				}
			}
			if (danglingMass > 0) {
				const redistributed = damping * danglingMass;
				for (let i = 0; i < this.#totalNodes; i += 1) {
					if (reset[i]! > 0) {
						next[i] = next[i]! + redistributed * reset[i]!;
					}
				}
			}
			const swap = curr;
			curr = next;
			next = swap;
		}

		for (let p = 0; p < this.#passageCount; p += 1) {
			const val = curr[p]!;
			if (val > 0) out.set(this.#passageIdByIdx[p]!, val);
		}
		return out;
	}

	get passageCount(): number {
		return this.#passageCount;
	}

	get phraseCount(): number {
		return this.#totalNodes - this.#passageCount;
	}
}

/**
 * Zep-style incremental Label Propagation community tagger over shared phrase/link tokens.
 * Deterministic ordering with zero full-graph Leiden recomputation.
 */
export function propagateMemoryCommunities(
	passages: readonly PprPassageNode[],
	options?: {
		readonly existingLabels?: ReadonlyMap<string, string> | undefined;
		readonly iterations?: number | undefined;
	},
): Map<string, string> {
	const iterations = Math.max(1, Math.min(8, Math.trunc(options?.iterations ?? 3)));
	const labels = new Map<string, string>();
	const tokenToPassages = new Map<string, string[]>();
	const passageTokens = new Map<string, string[]>();

	for (const passage of passages) {
		labels.set(passage.id, options?.existingLabels?.get(passage.id) ?? passage.id);
		const tokens = extractGraphTokens(passage.text, passage.links);
		passageTokens.set(passage.id, tokens);
		for (const tok of tokens) {
			const list = tokenToPassages.get(tok) ?? [];
			list.push(passage.id);
			tokenToPassages.set(tok, list);
		}
	}

	for (let iter = 0; iter < iterations; iter += 1) {
		let changed = false;
		for (const passage of passages) {
			const tokens = passageTokens.get(passage.id) ?? [];
			const voteWeights = new Map<string, number>();
			for (const tok of tokens) {
				const peers = tokenToPassages.get(tok) ?? [];
				if (peers.length <= 1) continue;
				const edgeW = 1 / Math.sqrt(peers.length);
				for (const peerId of peers) {
					if (peerId === passage.id) continue;
					const peerLabel = labels.get(peerId) ?? peerId;
					voteWeights.set(peerLabel, (voteWeights.get(peerLabel) ?? 0) + edgeW);
				}
			}
			if (voteWeights.size === 0) continue;
			const best = [...voteWeights.entries()].toSorted((a, b) => {
				if (b[1] !== a[1]) return b[1] - a[1];
				return a[0].localeCompare(b[0]);
			})[0]?.[0];
			if (best !== undefined && best !== labels.get(passage.id)) {
				labels.set(passage.id, best);
				changed = true;
			}
		}
		if (!changed) break;
	}

	return labels;
}
