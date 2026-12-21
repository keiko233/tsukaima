import { createHash } from "node:crypto";
import { estimateTextTokens } from "@tsukaima/core";
import type { ToolCompressionSettings, ToolSourceKind } from "@tsukaima/contracts";

export const MAX_PARAMETERS_SUMMARY_CHARS = 800;

export interface RuntimeMetaState {
	hookEventsCount: number;
	lastCheckedAtMs: number | null;
	lastSpawnedAtMs: number | null;
	lastSpawnedSessionId: string | null;
	scheduleNextRunAtMs: number | null;
}

export interface DiscoveredTool {
	readonly deferred: boolean;
	readonly modelName: string;
	readonly name: string;
	readonly originalDescription: string;
	readonly originalHash: string;
	readonly parametersSummary: string | undefined;
	readonly sourceId: string;
	readonly sourceKind: ToolSourceKind;
	readonly sourceLabel: string;
	readonly surface: "chat" | "coding" | "both" | "goal";
}

export function defaultRuntimeMeta(): RuntimeMetaState {
	return {
		hookEventsCount: 0,
		lastCheckedAtMs: null,
		lastSpawnedAtMs: null,
		lastSpawnedSessionId: null,
		scheduleNextRunAtMs: null,
	};
}

export function hashText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

export function estimateTokens(text: string): number {
	return text.length === 0 ? 0 : estimateTextTokens(text);
}

export function summarizeParameters(parameters: unknown): string | undefined {
	if (typeof parameters !== "object" || parameters === null || Array.isArray(parameters)) {
		return undefined;
	}
	const record = parameters as {
		readonly properties?: unknown;
		readonly required?: unknown;
	};
	if (typeof record.properties !== "object" || record.properties === null) {
		return undefined;
	}
	const requiredSet = new Set(
		Array.isArray(record.required)
			? record.required.filter((entry): entry is string => typeof entry === "string")
			: [],
	);
	const lines: string[] = [];
	for (const [key, value] of Object.entries(record.properties as Record<string, unknown>)) {
		const prop =
			typeof value === "object" && value !== null
				? (value as { readonly description?: unknown; readonly type?: unknown })
				: {};
		const typeLabel = typeof prop.type === "string" ? prop.type : "unknown";
		const reqMarker = requiredSet.has(key) ? "*" : "";
		const desc =
			typeof prop.description === "string" && prop.description.trim().length > 0
				? `: ${prop.description.replace(/\s+/gu, " ").trim().slice(0, 120)}`
				: "";
		lines.push(`${key}${reqMarker} (${typeLabel})${desc}`);
	}
	if (lines.length === 0) return undefined;
	const summary = lines.join("; ");
	return summary.length <= MAX_PARAMETERS_SUMMARY_CHARS
		? summary
		: `${summary.slice(0, MAX_PARAMETERS_SUMMARY_CHARS - 1)}…`;
}

export function isInScope(
	sourceKind: ToolSourceKind,
	scope: ToolCompressionSettings["scope"],
): boolean {
	if (scope === "all") return true;
	if (scope === "plugin") return sourceKind === "mcp" || sourceKind === "plugin";
	return sourceKind === "mcp";
}

export function parseJsonObject<T>(raw: string | undefined): T | undefined {
	if (raw === undefined) return undefined;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return undefined;
	}
}

export function isoOrNull(ms: number | null): string | null {
	return ms === null ? null : new Date(ms).toISOString();
}
