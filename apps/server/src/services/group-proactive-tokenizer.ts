const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const LATIN_TOKEN_RE = /[a-z0-9]+(?:[._-][a-z0-9]+)*/giu;
const NUMERIC_CODE_RE = /(?:\b\d+(?:[.:/-]\d+)*\b|\b0x[0-9a-f]+\b|\b[a-z]+\d+[a-z0-9_-]*\b)/giu;

const STOP_WORDS = new Set([
	"a",
	"an",
	"and",
	"are",
	"as",
	"at",
	"be",
	"by",
	"for",
	"from",
	"in",
	"is",
	"it",
	"of",
	"on",
	"or",
	"that",
	"the",
	"this",
	"to",
	"was",
	"we",
	"with",
]);

const DISCLAIMER_RE =
	/(?:不知道|不确定|记不清|忘了|不太清楚|没把握|好像是|maybe|not\s+sure|don'?t\s+know|can'?t\s+recall|no\s+idea|unsure)/iu;
const INTERROGATIVE_RE =
	/^(?:谁知道|有人知道|怎么|为啥|为什么|是不是|能不能|对不对|真的吗|what|why|how|when|where|who|is\s+it|are\s+we|do\s+we)\b/iu;

const isQuestionOrDisclaimer = (text: string): boolean => {
	const t = text.trim();
	return (
		t.length === 0 || /[?？]\s*$/u.test(t) || DISCLAIMER_RE.test(t) || INTERROGATIVE_RE.test(t)
	);
};

/** Mixed CJK character-bigram + Latin/alphanumeric word tokenizer. */
export function tokenizeMixedText(text: string): Set<string> {
	const tokens = new Set<string>();
	const lower = text.toLowerCase();
	for (const match of lower.matchAll(CJK_RUN_RE)) {
		const run = match[0];
		if (run.length === 1) tokens.add(run);
		else for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
	}
	for (const match of lower.replace(CJK_RUN_RE, " ").matchAll(LATIN_TOKEN_RE)) {
		const token = match[0];
		if (token.length > 0 && !STOP_WORDS.has(token)) tokens.add(token);
	}
	return tokens;
}

export function extractNumericAndCodeTokens(text: string): Set<string> {
	const out = new Set<string>();
	for (const match of text.toLowerCase().matchAll(NUMERIC_CODE_RE)) {
		if (match[0].length > 0) out.add(match[0]);
	}
	return out;
}

export function computeContentOverlap(
	base: ReadonlySet<string>,
	other: ReadonlySet<string>,
): number {
	if (base.size === 0) return 0;
	let hits = 0;
	for (const token of base) if (other.has(token)) hits += 1;
	return hits / base.size;
}

export function computeTokenSimilarity(aText: string, bText: string): number {
	const a = tokenizeMixedText(aText);
	const b = tokenizeMixedText(bText);
	if (a.size === 0 || b.size === 0) return 0;
	let hits = 0;
	for (const token of a) if (b.has(token)) hits += 1;
	return hits / Math.max(a.size, b.size);
}

/**
 * Returns true when a human follow-up has >= 0.60 content-token overlap with the claim,
 * matches all explicit numeric/code tokens in the claim, and is not a question/disclaimer.
 */
export function verifyHumanSelfRepair(
	claimText: string,
	subsequentHumanTurns: readonly string[],
	overlapThreshold = 0.6,
): boolean {
	const threshold = Number.isFinite(overlapThreshold)
		? Math.min(1, Math.max(0, overlapThreshold))
		: 0.6;
	const claimTokens = tokenizeMixedText(claimText);
	if (claimTokens.size === 0) return false;
	const requiredCodes = extractNumericAndCodeTokens(claimText);
	for (const turn of subsequentHumanTurns) {
		if (isQuestionOrDisclaimer(turn)) continue;
		if (computeContentOverlap(claimTokens, tokenizeMixedText(turn)) < threshold) continue;
		if (requiredCodes.size > 0) {
			const turnCodes = extractNumericAndCodeTokens(turn);
			if ([...requiredCodes].some((code) => !turnCodes.has(code))) continue;
		}
		return true;
	}
	return false;
}
