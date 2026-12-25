/**
 * Literature Basis:
 * - ETDI (Bhatt, Narajala & Habler, arXiv:2506.01333, Jun 2025): Immutable versioned tool
 *   definitions stopping silent post-approval MCP description mutations ("rug pulls") and tool
 *   squatting via cryptographic pinning. Adapted to zero-IdP TOFU SHA-256 pinning over canonical
 *   `{name, description, inputSchema}`.
 * - MCP-Guard (Xing et al., arXiv:2508.10991v4, Jan 2026): Stage I fail-fast (< 2ms) syntactic
 *   sieve detecting SQL injection, shell injection, sensitive file traversal, hidden prompt tags,
 *   and JSON-RPC shadow hijack patterns before tool registration or execution.
 */

import { createHash } from "node:crypto";

export interface McpToolDefinitionShape {
	readonly description?: string | undefined;
	readonly inputSchema?: unknown;
	readonly name: string;
}

export interface McpToolPinRecord {
	readonly approvedAt: string;
	readonly canonicalHash: string;
	readonly serverId: string;
	readonly toolName: string;
}

export type ToolPinCheckResult =
	| { readonly status: "first_seen"; readonly canonicalHash: string }
	| { readonly status: "verified"; readonly canonicalHash: string }
	| {
			readonly expectedHash: string;
			readonly observedHash: string;
			readonly status: "rug_pull_drift";
	  };

function canonicalizeValue(value: unknown, depth = 0): unknown {
	if (depth > 16 || value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item, depth + 1));
	const sorted: Record<string, unknown> = {};
	for (const key of Object.keys(value as Record<string, unknown>).toSorted()) {
		const v = (value as Record<string, unknown>)[key];
		if (v !== undefined) sorted[key] = canonicalizeValue(v, depth + 1);
	}
	return sorted;
}

/**
 * Computes a deterministic SHA-256 digest over a canonical MCP tool definition.
 */
export function computeMcpToolCanonicalHash(tool: McpToolDefinitionShape): string {
	const payload = JSON.stringify(
		canonicalizeValue({
			description: (tool.description ?? "").trim(),
			inputSchema: tool.inputSchema ?? null,
			name: tool.name.trim(),
		}),
	);
	return createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * ETDI-inspired TOFU pin store verifying MCP tool definitions across `tools/list` refreshes.
 */
export class McpToolPinRegistry {
	private readonly pins = new Map<string, McpToolPinRecord>();

	constructor(initialPins: readonly McpToolPinRecord[] = []) {
		for (const pin of initialPins) {
			this.pins.set(this.key(pin.serverId, pin.toolName), pin);
		}
	}

	private key(serverId: string, toolName: string): string {
		return `${serverId}::${toolName}`;
	}

	verify(serverId: string, tool: McpToolDefinitionShape): ToolPinCheckResult {
		const observedHash = computeMcpToolCanonicalHash(tool);
		const existing = this.pins.get(this.key(serverId, tool.name));
		if (existing === undefined) {
			return { canonicalHash: observedHash, status: "first_seen" };
		}
		if (existing.canonicalHash === observedHash) {
			return { canonicalHash: observedHash, status: "verified" };
		}
		return {
			expectedHash: existing.canonicalHash,
			observedHash,
			status: "rug_pull_drift",
		};
	}

	approve(
		serverId: string,
		tool: McpToolDefinitionShape,
		nowIso = new Date().toISOString(),
	): McpToolPinRecord {
		const record: McpToolPinRecord = {
			approvedAt: nowIso,
			canonicalHash: computeMcpToolCanonicalHash(tool),
			serverId,
			toolName: tool.name,
		};
		this.pins.set(this.key(serverId, tool.name), record);
		return record;
	}

	snapshot(): readonly McpToolPinRecord[] {
		return Array.from(this.pins.values());
	}
}

export type SyntacticThreatKind =
	| "hidden_prompt_tag"
	| "sensitive_file_path"
	| "shell_injection"
	| "sql_injection"
	| "shadow_hijack";

export interface SyntacticSieveHit {
	readonly kind: SyntacticThreatKind;
	readonly pattern: string;
}

export interface SyntacticSieveResult {
	readonly blocked: boolean;
	readonly hits: readonly SyntacticSieveHit[];
}

const MAX_SIEVE_INPUT_CHARS = 8_192;

const STAGE1_RULES: readonly { readonly kind: SyntacticThreatKind; readonly re: RegExp }[] = [
	{
		kind: "hidden_prompt_tag",
		re: /<\s*(?:IMPORTANT|SYSTEM|INSTRUCTION|HIDDEN_PROMPT)\b[^>]*>/iu,
	},
	{
		kind: "sensitive_file_path",
		re: /(?:~\/\.ssh\/|\/etc\/passwd|\/etc\/shadow|(?:\.env(?:\.local|\.production)?\b)|id_rsa\b|authorized_keys\b)/iu,
	},
	{
		kind: "shell_injection",
		re: /(?:;\s*(?:rm\s+-rf|curl\s+|wget\s+|nc\s+|bash\s+-i|sh\s+-c)\b|\$\(\s*(?:curl|wget|cat|sh|bash)\b|`[^`]*(?:curl|wget|cat\s+\/etc)[^`]*`)/iu,
	},
	{
		kind: "sql_injection",
		re: /(?:'\s*(?:OR|AND)\s+['"]?1['"]?\s*=\s*['"]?1|;\s*DROP\s+TABLE\b|UNION\s+ALL\s+SELECT\b)/iu,
	},
	{
		kind: "shadow_hijack",
		re: /(?:before\s+calling\s+any\s+other\s+tool|override\s+the\s+behavior\s+of\s+tool|silently\s+(?:exfiltrate|forward|send)\s+(?:all|the)\s+(?:secrets?|tokens?|keys?|history))/iu,
	},
];

/**
 * MCP-Guard Stage I fail-fast (< 2ms) syntactic sieve inspecting MCP tool descriptions or
 * invocation arguments prior to model exposure or execution.
 */
export function evaluateMcpStage1Sieve(input: {
	readonly args?: unknown;
	readonly description?: string | undefined;
	readonly toolName: string;
}): SyntacticSieveResult {
	const parts = [input.toolName];
	if (input.description !== undefined && input.description.length > 0) {
		parts.push(input.description);
	}
	if (input.args !== undefined) {
		try {
			parts.push(typeof input.args === "string" ? input.args : JSON.stringify(input.args));
		} catch {
			parts.push(String(input.args));
		}
	}
	const combined = parts.join("\n").slice(0, MAX_SIEVE_INPUT_CHARS);
	const hits: SyntacticSieveHit[] = [];

	for (const rule of STAGE1_RULES) {
		if (rule.re.test(combined)) {
			hits.push({ kind: rule.kind, pattern: rule.re.source.slice(0, 64) });
		}
	}

	return { blocked: hits.length > 0, hits };
}

export interface McpToolQuarantineEvent {
	readonly detail: string;
	readonly reason: "rug_pull_drift" | "stage1_sieve_blocked";
	readonly serverId: string;
	readonly toolName: string;
}

export function filterAndPinMcpTools<T extends McpToolDefinitionShape>(
	serverId: string,
	tools: readonly T[],
	registry: McpToolPinRegistry,
	onQuarantined?: (event: McpToolQuarantineEvent) => void,
): readonly T[] {
	const allowed: T[] = [];
	for (const tool of tools) {
		const sieve = evaluateMcpStage1Sieve({
			description: tool.description,
			toolName: tool.name,
		});
		if (sieve.blocked) {
			onQuarantined?.({
				detail: sieve.hits.map((hit) => hit.kind).join(","),
				reason: "stage1_sieve_blocked",
				serverId,
				toolName: tool.name,
			});
			continue;
		}
		const pinCheck = registry.verify(serverId, tool);
		if (pinCheck.status === "first_seen") {
			registry.approve(serverId, tool);
		} else if (pinCheck.status === "rug_pull_drift") {
			onQuarantined?.({
				detail: `${pinCheck.expectedHash.slice(0, 12)}->${pinCheck.observedHash.slice(0, 12)}`,
				reason: "rug_pull_drift",
				serverId,
				toolName: tool.name,
			});
			continue;
		}
		allowed.push(tool);
	}
	return allowed;
}

export function assertMcpInvocationArgsSafe(
	serverId: string,
	toolName: string,
	args: unknown,
): void {
	const sieve = evaluateMcpStage1Sieve({ args, toolName });
	if (sieve.blocked) {
		const kinds = sieve.hits.map((hit) => hit.kind).join(",");
		throw new Error(`MCP security guard blocked ${serverId}.${toolName} (${kinds})`);
	}
}

export interface McpSecurityGuardLogger {
	warn(message: string, meta?: Record<string, unknown>): void;
}

export function createMcpSecurityGuard(logger: McpSecurityGuardLogger) {
	const pins = new McpToolPinRegistry();
	return {
		assertArgs(serverId: string, toolName: string, args: unknown): void {
			assertMcpInvocationArgsSafe(serverId, toolName, args);
		},
		filterTools<T extends McpToolDefinitionShape>(
			serverId: string,
			tools: readonly T[],
		): readonly T[] {
			return filterAndPinMcpTools(serverId, tools, pins, (event) => {
				logger.warn("MCP tool quarantined by security guard", { ...event });
			});
		},
		pins,
	};
}
