import { createHash } from "node:crypto";
import type { HarnessSession } from "@tanstack/ai-harness";
import type { MetadataStore } from "@tanstack/ai-persistence";
import { NS_META, NS_TOOLS } from "./chat-host-helpers.ts";
import { imRuntimeUpdateRecord } from "./im-records.ts";
import type { ThreadToolAccessState } from "./tool-bridge.ts";

export const HARNESS_RULE_VERSION = "2026-12-17.1";
export const RUNTIME_EPOCH_META_PREFIX = "runtime-epoch:";
const MAX_RENDERED_ITEMS = 16;

export interface RuntimeCapabilityInput {
	readonly appVersion: string;
	readonly capabilityFlags?: Readonly<Record<string, boolean>> | undefined;
	readonly harnessRuleVersion?: string | undefined;
	readonly skillDigests?: Readonly<Record<string, string>> | undefined;
	readonly toolDigests?: Readonly<Record<string, string>> | undefined;
}

export interface RuntimeCapabilitySnapshot {
	readonly appVersion: string;
	readonly capabilityFlags: Readonly<Record<string, boolean>>;
	readonly fingerprint: string;
	readonly harnessRuleVersion: string;
	readonly skillDigests: Readonly<Record<string, string>>;
	readonly toolDigests: Readonly<Record<string, string>>;
}

export interface RuntimeCapabilityDelta {
	readonly addedSkills: readonly string[];
	readonly addedTools: readonly string[];
	readonly appVersionChanged: boolean;
	readonly changedFlags: readonly {
		readonly flag: string;
		readonly from: boolean | undefined;
		readonly to: boolean | undefined;
	}[];
	readonly fromFingerprint: string;
	readonly fromVersion: string;
	readonly harnessRuleChanged: boolean;
	readonly removedSkills: readonly string[];
	readonly removedTools: readonly string[];
	readonly toFingerprint: string;
	readonly toVersion: string;
	readonly updatedSkills: readonly string[];
	readonly updatedTools: readonly string[];
}

export interface ReconcileRuntimeEpochResult {
	readonly changed: boolean;
	readonly delta?: RuntimeCapabilityDelta;
	readonly invalidatedTools: readonly string[];
}

function stableJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, v]) => v !== undefined)
		.toSorted(([a], [b]) => a.localeCompare(b));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

function sortRecord<T>(record?: Readonly<Record<string, T>>): Record<string, T> {
	if (record === undefined) return {};
	const sorted: Record<string, T> = {};
	for (const key of Object.keys(record).toSorted((a, b) => a.localeCompare(b))) {
		const value = record[key];
		if (value !== undefined) sorted[key] = value;
	}
	return sorted;
}

export function hashToolSignature(tool: {
	readonly description?: string | undefined;
	readonly name: string;
	readonly parameters?: unknown;
}): string {
	const payload = stableJson({
		description: tool.description ?? "",
		parameters: tool.parameters ?? null,
	});
	return createHash("sha256").update(payload).digest("hex").slice(0, 12);
}

export function computeRuntimeCapabilitySnapshot(
	input: RuntimeCapabilityInput,
): RuntimeCapabilitySnapshot {
	const harnessRuleVersion = input.harnessRuleVersion ?? HARNESS_RULE_VERSION;
	const capabilityFlags = sortRecord(input.capabilityFlags);
	const skillDigests = sortRecord(input.skillDigests);
	const toolDigests = sortRecord(input.toolDigests);
	const canonical = stableJson({
		appVersion: input.appVersion,
		capabilityFlags,
		harnessRuleVersion,
		skillDigests,
		toolDigests,
	});
	const fingerprint = createHash("sha256").update(canonical).digest("hex").slice(0, 16);
	return {
		appVersion: input.appVersion,
		capabilityFlags,
		fingerprint,
		harnessRuleVersion,
		skillDigests,
		toolDigests,
	};
}

function diffStringMaps(
	prev: Readonly<Record<string, string>>,
	next: Readonly<Record<string, string>>,
): {
	readonly added: string[];
	readonly removed: string[];
	readonly updated: string[];
} {
	const added: string[] = [];
	const removed: string[] = [];
	const updated: string[] = [];
	for (const [key, value] of Object.entries(next)) {
		if (!(key in prev)) {
			added.push(key);
		} else if (prev[key] !== value) {
			updated.push(key);
		}
	}
	for (const key of Object.keys(prev)) {
		if (!(key in next)) removed.push(key);
	}
	added.toSorted((a, b) => a.localeCompare(b));
	removed.toSorted((a, b) => a.localeCompare(b));
	updated.toSorted((a, b) => a.localeCompare(b));
	return { added, removed, updated };
}

export function diffCapabilitySnapshots(
	prev: RuntimeCapabilitySnapshot,
	next: RuntimeCapabilitySnapshot,
): RuntimeCapabilityDelta {
	const tools = diffStringMaps(prev.toolDigests, next.toolDigests);
	const skills = diffStringMaps(prev.skillDigests, next.skillDigests);
	const flagKeys = new Set([
		...Object.keys(prev.capabilityFlags),
		...Object.keys(next.capabilityFlags),
	]);
	const changedFlags = [...flagKeys]
		.toSorted((a, b) => a.localeCompare(b))
		.filter((flag) => prev.capabilityFlags[flag] !== next.capabilityFlags[flag])
		.map((flag) => ({
			flag,
			from: prev.capabilityFlags[flag],
			to: next.capabilityFlags[flag],
		}));
	return {
		addedSkills: skills.added,
		addedTools: tools.added,
		appVersionChanged: prev.appVersion !== next.appVersion,
		changedFlags,
		fromFingerprint: prev.fingerprint,
		fromVersion: prev.appVersion,
		harnessRuleChanged: prev.harnessRuleVersion !== next.harnessRuleVersion,
		removedSkills: skills.removed,
		removedTools: tools.removed,
		toFingerprint: next.fingerprint,
		toVersion: next.appVersion,
		updatedSkills: skills.updated,
		updatedTools: tools.updated,
	};
}

function formatNameList(items: readonly string[]): string {
	if (items.length <= MAX_RENDERED_ITEMS) return items.join(", ");
	const head = items.slice(0, MAX_RENDERED_ITEMS).join(", ");
	return `${head} (+${items.length - MAX_RENDERED_ITEMS} more)`;
}

export function renderRuntimeUpdateBlock(delta: RuntimeCapabilityDelta): string {
	const lines: string[] = [
		`<runtime-update from="${delta.fromVersion}" to="${delta.toVersion}" from-epoch="${delta.fromFingerprint}" to-epoch="${delta.toFingerprint}">`,
		"The Tsukaima runtime upgraded since earlier messages in this conversation. Follow the current system rules and tool schemas below rather than older transcript habits.",
	];
	if (delta.appVersionChanged) {
		lines.push(`- App version: ${delta.fromVersion} -> ${delta.toVersion}`);
	}
	if (delta.harnessRuleChanged) {
		lines.push(
			"- Harness rules updated: Chat turns enforce step-budget wrap-up and multi-step device/game workflows must use goal_start.",
		);
	}
	if (delta.addedTools.length > 0) {
		lines.push(`- Added tools: ${formatNameList(delta.addedTools)}`);
	}
	if (delta.updatedTools.length > 0) {
		lines.push(
			`- Updated tools (cached schemas cleared; call tool_search to reload): ${formatNameList(delta.updatedTools)}`,
		);
	}
	if (delta.removedTools.length > 0) {
		lines.push(`- Removed tools: ${formatNameList(delta.removedTools)}`);
	}
	if (delta.addedSkills.length > 0) {
		lines.push(`- Added skills: ${formatNameList(delta.addedSkills)}`);
	}
	if (delta.updatedSkills.length > 0) {
		lines.push(`- Updated skills: ${formatNameList(delta.updatedSkills)}`);
	}
	if (delta.removedSkills.length > 0) {
		lines.push(`- Removed skills: ${formatNameList(delta.removedSkills)}`);
	}
	if (delta.changedFlags.length > 0) {
		const renderedFlags = delta.changedFlags
			.map((item) => `${item.flag}: ${String(item.from ?? false)} -> ${String(item.to ?? false)}`)
			.join(", ");
		lines.push(`- Capability flags: ${renderedFlags}`);
	}
	lines.push("</runtime-update>");
	return lines.join("\n");
}

function isStoredSnapshot(value: unknown): value is RuntimeCapabilitySnapshot {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { fingerprint?: unknown }).fingerprint === "string" &&
		typeof (value as { appVersion?: unknown }).appVersion === "string"
	);
}

export async function pruneThreadDiscoveredTools(input: {
	readonly conversationId: string;
	readonly discoveredToolsByThread: Map<string, Set<string>>;
	readonly metadata: MetadataStore;
	readonly names: readonly string[];
	readonly toolAccessCache: Map<string, ThreadToolAccessState>;
}): Promise<void> {
	if (input.names.length === 0) return;
	const removeSet = new Set(input.names);
	const mem = input.discoveredToolsByThread.get(input.conversationId);
	if (mem !== undefined) {
		for (const name of removeSet) mem.delete(name);
	}
	const existing = (await input.metadata.get(
		NS_TOOLS,
		input.conversationId,
	)) as ThreadToolAccessState | null;
	if (existing?.discovered === undefined || existing.discovered.length === 0) return;
	const remaining = existing.discovered.filter((name) => !removeSet.has(name));
	if (remaining.length === existing.discovered.length) return;
	const next: ThreadToolAccessState = {
		...(existing.allowlist === undefined ? {} : { allowlist: existing.allowlist }),
		...(remaining.length === 0 ? {} : { discovered: remaining }),
		...(existing.removed === undefined ? {} : { removed: existing.removed }),
	};
	input.toolAccessCache.set(input.conversationId, next);
	await input.metadata.set(NS_TOOLS, input.conversationId, next);
}

export async function reconcileConversationRuntimeEpoch(input: {
	readonly conversationId: string;
	readonly current: RuntimeCapabilitySnapshot;
	readonly invalidateDiscoveredTools: (
		conversationId: string,
		names: readonly string[],
	) => Promise<void>;
	readonly metadata: MetadataStore;
	readonly session: HarnessSession;
}): Promise<ReconcileRuntimeEpochResult> {
	const metaKey = `${RUNTIME_EPOCH_META_PREFIX}${input.conversationId}`;
	const rawPrev = await input.metadata.get(NS_META, metaKey);
	const prev = isStoredSnapshot(rawPrev) ? rawPrev : null;

	if (prev === null) {
		const transcript = await input.session.transcript().catch(() => []);
		await input.metadata.set(NS_META, metaKey, input.current);
		if (transcript.length === 0) {
			return { changed: false, invalidatedTools: [] };
		}
		const legacyBaseline: RuntimeCapabilitySnapshot = {
			appVersion: "legacy",
			capabilityFlags: {},
			fingerprint: "legacy",
			harnessRuleVersion: "legacy",
			skillDigests: {},
			toolDigests: {},
		};
		const delta = diffCapabilitySnapshots(legacyBaseline, input.current);
		await input.session.appendRecords({
			inputId: `runtime-epoch:${input.conversationId}:${input.current.fingerprint}`,
			records: [
				imRuntimeUpdateRecord({
					content: renderRuntimeUpdateBlock(delta),
					id: `runtime-update-${input.current.fingerprint}`,
					metadata: { tsukaima: { runtimeEpoch: input.current.fingerprint } },
					role: "user",
				}),
			],
		});
		return { changed: true, delta, invalidatedTools: [] };
	}

	if (prev.fingerprint === input.current.fingerprint) {
		return { changed: false, invalidatedTools: [] };
	}

	const delta = diffCapabilitySnapshots(prev, input.current);
	const invalidatedTools = [...delta.removedTools, ...delta.updatedTools];
	if (invalidatedTools.length > 0) {
		await input.invalidateDiscoveredTools(input.conversationId, invalidatedTools);
	}
	await input.session.appendRecords({
		inputId: `runtime-epoch:${input.conversationId}:${input.current.fingerprint}`,
		records: [
			imRuntimeUpdateRecord({
				content: renderRuntimeUpdateBlock(delta),
				id: `runtime-update-${input.current.fingerprint}`,
				metadata: { tsukaima: { runtimeEpoch: input.current.fingerprint } },
				role: "user",
			}),
		],
	});
	await input.metadata.set(NS_META, metaKey, input.current);
	return { changed: true, delta, invalidatedTools };
}

export function createDiscoveredToolInvalidator(
	discoveredToolsByThread: Map<string, Set<string>>,
	metadata: MetadataStore,
	toolAccessCache: Map<string, ThreadToolAccessState>,
): (conversationId: string, names: readonly string[]) => Promise<void> {
	return (conversationId, names) =>
		pruneThreadDiscoveredTools({
			conversationId,
			discoveredToolsByThread,
			metadata,
			names,
			toolAccessCache,
		});
}
