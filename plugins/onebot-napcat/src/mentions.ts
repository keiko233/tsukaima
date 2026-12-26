import type { MessagePart } from "@tsukaima/contracts";

const toTrimmedString = (value: unknown): string | undefined => {
	if (typeof value === "string" && value.trim().length > 0) return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
	return undefined;
};

/** Normalize provider-style aliases on a candidate `mention` message part. */
export function normalizeMentionPart(record: Record<string, unknown>): Record<string, unknown> {
	const next = { ...record };
	if (next.userId === undefined) {
		const id =
			toTrimmedString(next.qq) ?? toTrimmedString(next.id) ?? toTrimmedString(next.user_id);
		if (id !== undefined) next.userId = id;
	}
	if (next.label === undefined) {
		const label = toTrimmedString(next.name) ?? toTrimmedString(next.displayName);
		if (label !== undefined) next.label = label;
	}
	if (next.all === true || next.userId === "all") {
		next.all = true;
		delete next.userId;
	}
	delete next.qq;
	delete next.id;
	delete next.user_id;
	delete next.name;
	delete next.displayName;
	return next;
}

function parseMentionEntry(entry: unknown): Extract<MessagePart, { type: "mention" }> | undefined {
	if (typeof entry === "string" || typeof entry === "number") {
		const raw = toTrimmedString(entry);
		if (raw === undefined) return undefined;
		return raw === "all" ? { all: true, type: "mention" } : { type: "mention", userId: raw };
	}
	if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
	const norm = normalizeMentionPart(entry as Record<string, unknown>);
	if (norm.all === true) return { all: true, type: "mention" };
	const userId = toTrimmedString(norm.userId);
	if (userId === undefined) return undefined;
	const label = toTrimmedString(norm.label);
	return { ...(label === undefined ? {} : { label }), type: "mention", userId };
}

/**
 * Prepend shorthand `mentions` onto parsed `parts`, skipping duplicates already present and
 * separating a trailing mention from an adjacent text part that lacks leading whitespace.
 */
export function prependSendMentions(
	parts: readonly MessagePart[],
	rawMentions: unknown,
): MessagePart[] {
	if (rawMentions === undefined || rawMentions === null) return [...parts];
	const list = Array.isArray(rawMentions) ? rawMentions : [rawMentions];
	const existing = new Set<string>();
	for (const part of parts) {
		if (part.type !== "mention") continue;
		existing.add(part.all === true ? "all" : (part.userId ?? ""));
	}
	const added: Extract<MessagePart, { type: "mention" }>[] = [];
	for (const entry of list) {
		const mention = parseMentionEntry(entry);
		if (mention === undefined) continue;
		const key = mention.all === true ? "all" : (mention.userId ?? "");
		if (key.length === 0 || existing.has(key)) continue;
		existing.add(key);
		added.push(mention);
	}
	if (added.length === 0) return [...parts];
	const out: MessagePart[] = [...parts];
	const first = out[0];
	if (first?.type === "text" && first.text.length > 0 && !/^\s/u.test(first.text)) {
		out[0] = { ...first, text: ` ${first.text}` };
	}
	return [...added, ...out];
}
