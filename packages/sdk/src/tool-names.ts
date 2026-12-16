/**
 * Legacy hash-suffixed provider-safe name (`<sanitized>_<8hex>`). Kept for backward
 * compatibility with persisted allowlists, transcripts, and collision disambiguation.
 */
export function legacyProviderSafeToolName(toolName: string): string {
	const suffix = `_${fnv1aHex(toolName)}`;
	const base = toolName.replace(/[^a-zA-Z0-9_-]/gu, "_") || "tool";
	return `${base.slice(0, 64 - suffix.length)}${suffix}`;
}

/**
 * OpenAI-compatible providers only accept function names matching `^[a-zA-Z0-9_-]{1,64}$`.
 * Clean `<pluginId>.<tool>` names map directly to `<pluginId>_<tool>` without an opaque 8-char
 * hash suffix unless truncation (`> 64` chars), unusual characters, or explicit collision
 * disambiguation requires the deterministic hash suffix.
 */
export function providerSafeToolName(
	toolName: string,
	options?: { readonly disambiguate?: boolean },
): string {
	const base = toolName.replace(/[^a-zA-Z0-9_-]/gu, "_") || "tool";
	if (
		options?.disambiguate !== true &&
		base.length <= 64 &&
		/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/u.test(toolName)
	) {
		return base;
	}
	return legacyProviderSafeToolName(toolName);
}

export type ModelToolNameEntry =
	| string
	| {
			readonly name: string;
			/** Preferred short name; it wins over an automatically derived action name. */
			readonly shortName?: string;
			/** Explicit model-facing name. Alias for shortName. */
			readonly modelName?: string;
			/** Earlier or alternative model-facing names kept resolvable for this tool. */
			readonly aliases?: readonly string[];
			readonly canonicalName?: string;
	  };

/** Provider function names are `^[a-zA-Z0-9_-]{1,64}$`, shared by OpenAI-compatible APIs. */
const MODEL_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/u;

function modelToolEntryName(entry: ModelToolNameEntry): string {
	return typeof entry === "string" ? entry : entry.name;
}

function safeName(value: string): string {
	return value.replace(/[^a-zA-Z0-9_-]/gu, "_") || "tool";
}

/** A short name that fits the provider limit, or `undefined` when it needs truncation. */
function safeShortName(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	const candidate = safeName(value.trim());
	return MODEL_TOOL_NAME_PATTERN.test(candidate) ? candidate : undefined;
}

/** Last segment of a namespaced id, the natural model-facing shorthand. */
function derivedShortName(canonical: string): string | undefined {
	return safeShortName(canonical.slice(canonical.lastIndexOf(".") + 1));
}

/** All model-facing names that historically resolve to this canonical tool. */
export function providerToolNameAliases(entry: ModelToolNameEntry): readonly string[] {
	const canonical = modelToolEntryName(entry);
	const explicit =
		typeof entry === "string" ? [] : [entry.modelName, entry.shortName, ...(entry.aliases ?? [])];
	return [
		...new Set(
			[
				canonical,
				providerSafeToolName(canonical),
				legacyProviderSafeToolName(canonical),
				...explicit.flatMap((name) =>
					name === undefined || name.trim() === "" ? [] : [name.trim(), safeName(name.trim())],
				),
			].filter((name) => name.length > 0),
		),
	];
}

/**
 * Allocate one provider-safe model-facing name per canonical tool. Clean namespaced names
 * (`providerSafeToolName`) are used by default; an explicit `modelName` or `shortName` is honored
 * when deliberately set. Real collisions fall back to the legacy hash suffix. `reservedNames`
 * (built-in tools such as `tool_search`) and explicit aliases keep their stable names and force
 * fallback.
 *
 * Canonical names never change: they remain the routing, policy, audit, and authorization ids.
 */
export function allocateModelToolNames(
	entries: Iterable<ModelToolNameEntry>,
	options: { readonly reservedNames?: Iterable<string> } = {},
): Map<string, string> {
	const catalog = [...entries].map((entry) => {
		const canonical = modelToolEntryName(entry);
		const rawShort = typeof entry === "string" ? undefined : (entry.modelName ?? entry.shortName);
		const explicitShort = safeShortName(rawShort);
		return { canonical, explicitShort, entry };
	});
	const reserved = new Set<string>();
	for (const name of options.reservedNames ?? []) {
		const trimmed = name.trim();
		if (trimmed !== "") reserved.add(trimmed);
	}
	/** Explicit names belong to their canonical owner; another tool must not take them. */
	const owned = new Map<string, Set<string>>();
	const own = (name: string | undefined, canonical: string): void => {
		if (name === undefined || name === "") return;
		const owners = owned.get(name) ?? new Set<string>();
		owners.add(canonical);
		owned.set(name, owners);
	};
	for (const { canonical, explicitShort, entry } of catalog) {
		own(explicitShort, canonical);
		for (const alias of providerToolNameAliases(entry)) own(alias, canonical);
	}
	const assigned = new Map<string, string>();
	const claimed = new Set<string>();
	const blocked = (name: string, claimants: ReadonlySet<string>): boolean => {
		if (reserved.has(name) || claimed.has(name)) return true;
		const owners = owned.get(name);
		if (owners === undefined) return false;
		for (const owner of owners) if (!claimants.has(owner)) return true;
		return false;
	};
	const remaining = catalog.filter((entry) => entry.canonical.length > 0);
	const assignRound = (
		candidateFor: (entry: (typeof catalog)[number]) => string | undefined,
		priorityFor: (entry: (typeof catalog)[number]) => number = () => 0,
	): void => {
		const groups = new Map<
			string,
			{ readonly priority: number; readonly entries: (typeof catalog)[number][] }
		>();
		for (const entry of remaining) {
			if (assigned.has(entry.canonical)) continue;
			const candidate = candidateFor(entry);
			if (candidate === undefined) continue;
			const group = groups.get(candidate) ?? { entries: [], priority: Number.POSITIVE_INFINITY };
			group.entries.push(entry);
			groups.set(candidate, {
				entries: group.entries,
				priority: Math.min(group.priority, priorityFor(entry)),
			});
		}
		for (const [candidate, group] of groups) {
			const winners = group.entries.filter((entry) => priorityFor(entry) === group.priority);
			if (winners.length !== 1) continue;
			const winner = winners[0]!;
			if (blocked(candidate, new Set(group.entries.map((entry) => entry.canonical)))) continue;
			assigned.set(winner.canonical, candidate);
			claimed.add(candidate);
		}
	};
	assignRound(
		(entry) => entry.explicitShort,
		() => 0,
	);
	assignRound(
		(entry) => providerSafeToolName(entry.canonical),
		() => 1,
	);
	assignRound(
		(entry) => legacyProviderSafeToolName(entry.canonical),
		() => 2,
	);
	// Only a 32-bit hash collision between distinct names can reach this round. Salt the hash
	// until a free name exists rather than failing the whole extension install.
	for (let salt = 2; remaining.some((entry) => !assigned.has(entry.canonical)); salt += 1) {
		assignRound(
			(entry) => legacyProviderSafeToolName(`${entry.canonical}#${salt}`),
			() => 3,
		);
	}
	return assigned;
}

/**
 * Known built-in plugin prefixes. A provider-safe name replaces `.` with `_`, so without a
 * tool catalog a multi-word plugin id (`onebot-napcat_send`) is ambiguous with a tool id that
 * itself contains underscores. Matching known prefixes first keeps the static fallback stable
 * for the built-in tool families while still supporting arbitrary third-party names below.
 */
const STATIC_TOOL_PREFIXES = [
	"proactive-scheduler",
	"speech-generation",
	"openai-compatible",
	"onebot-napcat",
	"sticker-meme",
	"memory",
] as const;

/**
 * Resolve a canonical tool name (`onebot-napcat.send`), clean provider-safe name
 * (`onebot-napcat_send`), double-underscore alias (`onebot_napcat__send`), or legacy
 * hash-suffixed name (`onebot-napcat_send_9fa1ce39`) back to the canonical tool name.
 */
export function resolveToolName(
	name: string,
	tools?: Iterable<ModelToolNameEntry>,
): string | undefined {
	const trimmed = name.trim();
	if (trimmed.length === 0) return undefined;
	if (tools !== undefined) {
		const catalog = [...tools];
		const allocated = allocateModelToolNames(catalog);
		for (const entry of catalog) {
			const canonical = typeof entry === "string" ? entry : entry.name;
			if (canonical === trimmed || allocated.get(canonical) === trimmed) {
				return canonical;
			}
		}
		const matches = new Set<string>();
		for (const entry of catalog) {
			const canonical = typeof entry === "string" ? entry : entry.name;
			if (
				providerToolNameAliases(entry).includes(trimmed) ||
				providerSafeToolName(canonical) === trimmed ||
				legacyProviderSafeToolName(canonical) === trimmed ||
				derivedShortName(canonical) === trimmed ||
				canonical.replace(/\./gu, "__").replace(/-/gu, "_") ===
					trimmed.replace(/\./gu, "__").replace(/-/gu, "_")
			) {
				matches.add(canonical);
			}
		}
		// A historical short name is only safe to resolve while exactly one tool answers to it.
		return matches.size === 1 ? [...matches][0] : undefined;
	}
	const strippedLegacy = trimmed.replace(/_[0-9a-f]{8}$/u, "");
	if (strippedLegacy.includes(".")) return strippedLegacy;
	for (const prefix of STATIC_TOOL_PREFIXES) {
		const variants = [prefix, prefix.replace(/-/gu, "_")];
		for (const variant of variants) {
			for (const delimiter of ["__", "_"]) {
				if (!strippedLegacy.startsWith(`${variant}${delimiter}`)) continue;
				const tool = strippedLegacy.slice(variant.length + delimiter.length);
				if (tool.length > 0) return `${prefix}.${tool}`;
			}
		}
	}
	if (strippedLegacy.includes("__")) {
		const [prefix, ...rest] = strippedLegacy.split("__");
		if (prefix && rest.length > 0) return `${prefix.replace(/_/gu, "-")}.${rest.join("_")}`;
	}
	const underscoreIndex = strippedLegacy.indexOf("_");
	if (underscoreIndex > 0 && !strippedLegacy.includes(".")) {
		return `${strippedLegacy.slice(0, underscoreIndex)}.${strippedLegacy.slice(underscoreIndex + 1)}`;
	}
	return strippedLegacy;
}

function fnv1aHex(value: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < value.length; index += 1) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193);
	}
	return (hash >>> 0).toString(16).padStart(8, "0");
}
