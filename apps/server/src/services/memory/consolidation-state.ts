import { uniq } from "es-toolkit";
import {
	emptyWarmState,
	WARM_STATE_SCHEMA_VERSION,
	type MemoryConsolidationOutput,
	type MemoryConsolidationPolicy,
	type WarmStateCommitment,
	type WarmStatePayload,
	type WarmStatePersonCard,
} from "@tsukaima/contracts";
import {
	formatZonedTimestamp,
	isNamePseudoKey,
	type ConsolidationMessage,
} from "./consolidation-parser.ts";

/** Join key that resolves a person-card key/name/alias to its canonical `users.id`. */
export type CanonicalPersonKeyResolver = (
	key: string,
	card: Pick<WarmStatePersonCard, "name">,
) => string | undefined;

/** Bounded existing-memory row rendered into the consolidation prompt for conflict targets. */
export interface ConsolidationPromptMemory {
	readonly dedupeKey: string | null;
	readonly id: string;
	readonly kind: string;
	readonly scope: string;
	readonly subjectUserId: string | null;
	readonly summary: string;
}

function clip(text: string, max: number): string {
	const normalized = text.replace(/\s+/gu, " ").trim();
	return normalized.length <= max ? normalized : `${normalized.slice(0, Math.max(0, max - 1))}…`;
}

function personKey(value: string): string {
	return value.trim().toLowerCase().normalize("NFKC");
}

/**
 * Merge-not-append: the model returns the complete merged state, and this function enforces
 * the invariants regardless of what the model did — keyed de-duplication, bounds, expiry of
 * commitments, and carrying forward person cards the model forgot to repeat.
 */
export function mergeWarmState(input: {
	readonly canonicalizePersonKey?: CanonicalPersonKeyResolver;
	readonly previous: WarmStatePayload | undefined;
	readonly next: MemoryConsolidationOutput["state"];
	readonly nowIso: string;
	readonly policy: Pick<MemoryConsolidationPolicy, "maxPersonCards" | "summaryMaxChars">;
}): WarmStatePayload {
	const previous = input.previous ?? emptyWarmState;
	const people = new Map<string, WarmStatePersonCard>();
	const canonicalCard = (card: WarmStatePersonCard): WarmStatePersonCard | undefined => {
		if (isNamePseudoKey(card.key)) return undefined;
		const canonical =
			input.canonicalizePersonKey === undefined
				? card.key.trim()
				: input.canonicalizePersonKey(card.key, card);
		if (canonical === undefined || canonical.length === 0) return undefined;
		return { ...card, key: canonical };
	};
	for (const card of previous.people) {
		const canonical = canonicalCard(card);
		if (canonical !== undefined) people.set(personKey(canonical.key), canonical);
	}
	for (const card of input.next.people) {
		const canonical = canonicalCard(card);
		if (canonical === undefined) continue;
		const key = personKey(canonical.key);
		const prior = people.get(key);
		people.set(key, {
			...canonical,
			aliases: uniq([...(prior?.aliases ?? []), ...canonical.aliases]).slice(0, 8),
			notes: canonical.notes.slice(0, 8),
			...(canonical.lastSeenAt === undefined && prior?.lastSeenAt !== undefined
				? { lastSeenAt: prior.lastSeenAt }
				: {}),
		});
	}
	const now = Date.parse(input.nowIso);
	const commitments = new Map<string, WarmStateCommitment>();
	for (const item of [...previous.commitments, ...input.next.commitments]) {
		const owner =
			item.owner === undefined || item.owner === "self" || input.canonicalizePersonKey === undefined
				? item.owner
				: input.canonicalizePersonKey(item.owner, { name: item.owner });
		commitments.set(item.key, { ...item, ...(owner === undefined ? {} : { owner }) });
	}
	const openCommitments = [...commitments.values()].filter((item) => {
		if (item.status !== "open") return false;
		if (item.expiresAt === undefined) return true;
		const expires = Date.parse(item.expiresAt);
		return !Number.isFinite(expires) || expires > now;
	});
	const answers = new Map(previous.answers.map((item) => [item.key, item]));
	for (const item of input.next.answers) answers.set(item.key, item);
	const glossary = new Map(previous.glossary.map((item) => [personKey(item.term), item]));
	for (const item of input.next.glossary) glossary.set(personKey(item.term), item);
	const orderedPeople = [...people.values()].toSorted((left, right) => {
		const leftAt = left.lastSeenAt === undefined ? 0 : Date.parse(left.lastSeenAt);
		const rightAt = right.lastSeenAt === undefined ? 0 : Date.parse(right.lastSeenAt);
		const delta = (Number.isFinite(rightAt) ? rightAt : 0) - (Number.isFinite(leftAt) ? leftAt : 0);
		return delta === 0 ? left.key.localeCompare(right.key) : delta;
	});
	return {
		answers: [...answers.values()].slice(-30),
		atmosphere: clip(input.next.atmosphere || previous.atmosphere, 400),
		commitments: openCommitments.slice(-20),
		glossary: [...glossary.values()].slice(-30),
		people: orderedPeople.slice(0, input.policy.maxPersonCards),
		summary: clip(input.next.summary || previous.summary, input.policy.summaryMaxChars),
		topics: input.next.topics.slice(0, 6),
		version: WARM_STATE_SCHEMA_VERSION,
	};
}

/**
 * Deterministic fallback when no consolidation model is available. It deliberately does not
 * guess topics, decisions, or todos from keywords; it only refreshes who was present.
 */
export function deterministicWarmState(input: {
	readonly canonicalizePersonKey?: CanonicalPersonKeyResolver;
	readonly delta: readonly ConsolidationMessage[];
	readonly previous: WarmStatePayload | undefined;
	readonly policy: Pick<MemoryConsolidationPolicy, "maxPersonCards">;
}): WarmStatePayload {
	const previous = input.previous ?? emptyWarmState;
	const people = new Map<string, WarmStatePersonCard>();
	for (const card of previous.people) {
		if (isNamePseudoKey(card.key)) continue;
		const canonical =
			input.canonicalizePersonKey === undefined
				? card.key.trim()
				: input.canonicalizePersonKey(card.key, card);
		if (canonical === undefined || canonical.length === 0) continue;
		people.set(personKey(canonical), { ...card, key: canonical });
	}
	for (const message of input.delta) {
		if (message.direction !== "inbound") continue;
		const name = message.senderDisplayName?.trim();
		const key = message.senderUserId?.trim() || message.senderExternalId?.trim() || undefined;
		if (key === undefined || key.length === 0) continue;
		const displayName = name && name.length > 0 ? name : key;
		const canonical =
			input.canonicalizePersonKey === undefined
				? key.trim()
				: input.canonicalizePersonKey(key, { name: displayName });
		if (canonical === undefined || canonical.length === 0 || isNamePseudoKey(canonical)) continue;
		const prior = people.get(personKey(canonical));
		people.set(personKey(canonical), {
			aliases: uniq([
				...(prior?.aliases ?? []),
				...(prior?.name === displayName ? [] : [displayName]),
			])
				.filter((alias) => alias !== displayName)
				.slice(0, 8),
			key: canonical,
			lastSeenAt: message.occurredAt,
			name: displayName,
			notes: prior?.notes ?? [],
		});
	}
	return {
		...previous,
		people: [...people.values()].slice(-input.policy.maxPersonCards),
		version: WARM_STATE_SCHEMA_VERSION,
	};
}

/**
 * Model input for one consolidation pass. The editable instructions come first; the output
 * contract is appended by the host so prompt edits cannot break parsing.
 */
export function renderConsolidationPrompt(input: {
	readonly existingMemories?: readonly ConsolidationPromptMemory[] | undefined;
	readonly chatKind: string;
	readonly delta: readonly ConsolidationMessage[];
	readonly instructions: string;
	readonly nowIso: string;
	readonly openTodos?: readonly ConsolidationPromptMemory[] | undefined;
	readonly personaName?: string | undefined;
	readonly previous: WarmStatePayload | undefined;
	readonly policy: Pick<MemoryConsolidationPolicy, "maxPersonCards" | "summaryMaxChars">;
	readonly timeZone?: string | undefined;
}): string {
	const selfLabel = input.personaName?.trim() || "(assistant)";
	const transcript = input.delta
		.filter((message) => message.text.trim().length > 0)
		.map((message) => {
			const id = message.senderUserId?.trim() || message.senderExternalId?.trim() || null;
			const speaker =
				message.direction === "outbound"
					? selfLabel
					: `${message.senderDisplayName?.trim() || "Unknown"}${id === null ? "" : ` <${id}>`}`;
			return `[${formatZonedTimestamp(message.occurredAt, input.timeZone)}] ${speaker}: ${clip(message.text, 500)}`;
		})
		.join("\n");
	const renderMemoryRef = (memory: ConsolidationPromptMemory): string =>
		`- [id:${memory.id}] [${memory.scope}/${memory.kind}]${memory.dedupeKey === null ? "" : ` [key:${memory.dedupeKey}]`}${memory.subjectUserId === null ? "" : ` [subject:${memory.subjectUserId}]`} ${clip(memory.summary, 300)}`;
	const existingMemories = (input.existingMemories ?? []).map(renderMemoryRef).join("\n");
	const openTodos = (input.openTodos ?? []).map(renderMemoryRef).join("\n");
	const previousState = { ...(input.previous ?? emptyWarmState), version: undefined };
	return [
		input.instructions.trim(),
		"",
		"Output contract:",
		'Return ONLY one JSON object: {"state": {...}, "memories": [...]}.',
		`- state is the COMPLETE merged state (not a diff) with: summary (<= ${input.policy.summaryMaxChars} chars), topics (<= 6 short strings), people (<= ${input.policy.maxPersonCards} cards: key, name, aliases, notes, lastSeenAt), atmosphere, glossary (term, meaning), commitments (key, text, owner, status open|done|cancelled, expiresAt ISO), answers (key, question, answer, answeredAt).`,
		"- glossary is the room's shared vocabulary: memes, slang, abbreviations, inside jokes, and recurring catchphrases. Keep every term from <previous-state> that is still in use, and add terms the new messages introduced, explained, or clearly reused. meaning must say what the term actually refers to and how it is used here, not just repeat the term. A term first seen inside a joke still belongs in glossary; what stays out is the joke's literal content.",
		"- Person card keys: use the unique canonical <id> shown after a speaker name (the users.id value, or a platform id the host can resolve to it). Never use a display name or nickname as a key; never use name:<display name>. If no <id> is present, do not create a person card. Never invent keys.",
		"- memories: durable facts worth remembering beyond this chat window: kind (fact|preference|person|relationship|event|todo|glossary|style), summary, optional content, optional subject (unique <id> of the person, NEVER a nickname or display name), confidence 0..1, importance 0..1, optional expiresAt.",
		'- Conflict resolution: set operation to ADD for a genuinely new memory, UPDATE (with targetMemoryId or targetKey from the lists below) to rewrite an existing memory in place when it is a duplicate or a newer version of the same fact/preference, RESOLVE (target a todo) when a todo was completed or cancelled (state "completed" or "cancelled" in content/summary), and DELETE when the user explicitly asks to forget/remove an existing memory.',
		"- For UPDATE/RESOLVE/DELETE, copy targetMemoryId or targetKey exactly from the existing lists below; never invent ids. If no target is listed, use ADD. Low-confidence ambiguous conflicts are held for review.",
		`- Never rewrite or record the bot's (${selfLabel}) own persona, identity, aliases, reply-style/punctuation/sticker-frequency promises, or playful fictional boasts as facts or open commitments. Brief teasing/banter is not a fact either, but the slang or meme it runs on is glossary.`,
		"- Use kind='glossary' memories for terms worth recalling outside this window (widely used internet slang, memes the room keeps referencing). Do not duplicate a term that state.glossary already carries.",
		"- Return an empty memories array when nothing durable was said.",
		"",
		`Chat kind: ${input.chatKind}. Current time: ${formatZonedTimestamp(input.nowIso, input.timeZone)}.`,
		"<previous-state>",
		JSON.stringify(previousState),
		"</previous-state>",
		"<existing-memories>",
		existingMemories,
		"</existing-memories>",
		"<open-todos>",
		openTodos,
		"</open-todos>",
		"<new-messages>",
		transcript,
		"</new-messages>",
	].join("\n");
}

/**
 * Compact, model-facing rendering of the warm state for the ephemeral turn context. Lines are
 * clipped and capped so one stale note or glossary list cannot eat the turn budget; person
 * cards of the current speakers come first, then the rest by most recent activity.
 */
export function renderWarmStateLines(
	state: WarmStatePayload,
	options: {
		readonly maxLineChars?: number;
		readonly preferredPersonKeys?: readonly string[];
	} = {},
): string[] {
	const maxLineChars = Math.max(40, options.maxLineChars ?? 600);
	const lines: string[] = [];
	const add = (line: string) => {
		lines.push(clip(line, maxLineChars));
	};
	if (state.summary.length > 0) add(`- So far: ${state.summary}`);
	if (state.topics.length > 0) add(`- Topics: ${state.topics.join(", ")}`);
	if (state.atmosphere.length > 0) add(`- Room: ${state.atmosphere}`);
	const preferred = new Set((options.preferredPersonKeys ?? []).map(personKey));
	const people = state.people.toSorted((left, right) => {
		const leftPreferred =
			preferred.has(personKey(left.key)) || preferred.has(personKey(left.name)) ? 1 : 0;
		const rightPreferred =
			preferred.has(personKey(right.key)) || preferred.has(personKey(right.name)) ? 1 : 0;
		if (leftPreferred !== rightPreferred) return rightPreferred - leftPreferred;
		const leftAt = left.lastSeenAt === undefined ? 0 : Date.parse(left.lastSeenAt);
		const rightAt = right.lastSeenAt === undefined ? 0 : Date.parse(right.lastSeenAt);
		const delta = (Number.isFinite(rightAt) ? rightAt : 0) - (Number.isFinite(leftAt) ? leftAt : 0);
		return delta === 0 ? left.key.localeCompare(right.key) : delta;
	});
	for (const card of people) {
		if (card.notes.length === 0) continue;
		const idSuffix =
			card.key && card.key !== card.name && !card.key.startsWith("name:") ? ` (${card.key})` : "";
		add(`- ${card.name}${idSuffix}: ${card.notes.join("; ")}`);
	}
	const open = state.commitments.filter((item) => item.status === "open");
	if (open.length > 0) {
		add(`- Open commitments: ${open.map((item) => item.text).join("; ")}`);
	}
	if (state.glossary.length > 0) {
		add(`- Glossary: ${state.glossary.map((item) => `${item.term} = ${item.meaning}`).join("; ")}`);
	}
	return lines;
}
