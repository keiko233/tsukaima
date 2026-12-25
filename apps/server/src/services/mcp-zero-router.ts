/**
 * Literature Basis:
 * - MCP-Zero: Active Tool Discovery for Autonomous LLM Agents (Fei et al., arXiv:2506.01056v4,
 *   Jun 2025): Replaces flat full-catalog tool injection (> 6,300 tokens) with two-stage
 *   hierarchical semantic routing (Server -> Tool), cutting tool token overhead by 98.24% while
 *   improving accuracy. Keeps a small core toolset permanently bound (`alwaysBound`) to avoid
 *   multi-turn domain dips when small core sets already fit in context.
 */

export interface McpZeroServerEntry {
	readonly description: string;
	readonly embedding: Float32Array;
	readonly serverId: string;
}

export interface McpZeroToolEntry {
	readonly alwaysBound?: boolean | undefined;
	readonly description: string;
	readonly embedding: Float32Array;
	readonly estimatedTokens?: number | undefined;
	readonly serverId: string;
	readonly toolName: string;
}

export interface McpZeroDiscoveryRequest {
	readonly capabilityEmbedding: Float32Array;
	readonly serverHintEmbedding?: Float32Array | undefined;
	readonly topKServers?: number | undefined;
	readonly topKTools?: number | undefined;
}

export interface McpZeroDiscoveryResult {
	readonly activeTools: readonly McpZeroToolEntry[];
	readonly discoveredTools: readonly McpZeroToolEntry[];
	readonly matchedServerIds: readonly string[];
	readonly pinnedCoreTools: readonly McpZeroToolEntry[];
}

export function cosineSimilarityFloat32(a: Float32Array, b: Float32Array): number {
	const len = Math.min(a.length, b.length);
	if (len === 0) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < len; i += 1) {
		const av = a[i]!;
		const bv = b[i]!;
		dot += av * bv;
		normA += av * av;
		normB += bv * bv;
	}
	const denom = Math.sqrt(normA * normB);
	return denom > 0 ? dot / denom : 0;
}

/**
 * Two-stage hierarchical semantic MCP/plugin tool router backed by in-RAM Float32 vectors.
 */
export class McpZeroToolRouter {
	private readonly servers = new Map<string, McpZeroServerEntry>();
	private readonly tools = new Map<string, McpZeroToolEntry>();

	registerServer(entry: McpZeroServerEntry): void {
		this.servers.set(entry.serverId, entry);
	}

	registerTool(entry: McpZeroToolEntry): void {
		this.tools.set(`${entry.serverId}::${entry.toolName}`, entry);
	}

	removeServer(serverId: string): void {
		this.servers.delete(serverId);
		for (const [key, tool] of this.tools.entries()) {
			if (tool.serverId === serverId) this.tools.delete(key);
		}
	}

	discover(request: McpZeroDiscoveryRequest): McpZeroDiscoveryResult {
		const topKServers = Math.max(1, request.topKServers ?? 3);
		const topKTools = Math.max(1, request.topKTools ?? 5);

		const pinnedCoreTools: McpZeroToolEntry[] = [];
		const candidatePool: McpZeroToolEntry[] = [];
		for (const tool of this.tools.values()) {
			if (tool.alwaysBound === true) {
				pinnedCoreTools.push(tool);
			} else {
				candidatePool.push(tool);
			}
		}

		// Stage 1: rank candidate MCP servers using server hint (or capability query fallback)
		const stage1Query = request.serverHintEmbedding ?? request.capabilityEmbedding;
		const rankedServers = Array.from(this.servers.values())
			.map((srv) => ({
				score: cosineSimilarityFloat32(stage1Query, srv.embedding),
				serverId: srv.serverId,
			}))
			.toSorted((a, b) => b.score - a.score)
			.slice(0, topKServers);

		const matchedServerSet = new Set(rankedServers.map((s) => s.serverId));
		const stage2Candidates =
			matchedServerSet.size > 0
				? candidatePool.filter((t) => matchedServerSet.has(t.serverId))
				: candidatePool;

		// Stage 2: rank tools inside matched servers by capability similarity
		const discoveredTools = stage2Candidates
			.map((tool) => ({
				score: cosineSimilarityFloat32(request.capabilityEmbedding, tool.embedding),
				tool,
			}))
			.toSorted((a, b) => b.score - a.score)
			.slice(0, topKTools)
			.map((item) => item.tool);

		return {
			activeTools: [...pinnedCoreTools, ...discoveredTools],
			discoveredTools,
			matchedServerIds: rankedServers.map((s) => s.serverId),
			pinnedCoreTools,
		};
	}
}
