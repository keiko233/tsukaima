export type PreparedSpeechSkipReason = "code_heavy" | "empty" | "too_long";

export type PreparedSpeechScript =
	| {
			readonly emotion?: string | undefined;
			readonly skipped: false;
			readonly text: string;
	  }
	| {
			readonly reason: PreparedSpeechSkipReason;
			readonly skipped: true;
	  };

const EMOTION_SYNONYMS: Readonly<Record<string, string>> = {
	afraid: "afraid",
	angry: "angry",
	calm: "calm",
	cheerful: "happy",
	chuckling: "happy",
	cry: "sad",
	crying: "sad",
	disgusted: "disgusted",
	excited: "excited",
	fearful: "afraid",
	furious: "angry",
	gasp: "surprised",
	giggle: "happy",
	giggling: "happy",
	happy: "happy",
	joyful: "happy",
	laugh: "happy",
	laughing: "happy",
	laughs: "happy",
	melancholic: "melancholic",
	melancholy: "melancholic",
	neutral: "neutral",
	sad: "sad",
	scared: "afraid",
	shout: "angry",
	sigh: "melancholic",
	sighing: "melancholic",
	sighs: "melancholic",
	smile: "happy",
	smiling: "happy",
	sob: "sad",
	sobbing: "sad",
	softly: "whisper",
	surprised: "surprised",
	whisper: "whisper",
	whispering: "whisper",
	whispers: "whisper",
	低声: "whisper",
	叹气: "melancholic",
	哭: "sad",
	喜悦: "happy",
	开心: "happy",
	微笑: "happy",
	惊讶: "surprised",
	愤怒: "angry",
	悲伤: "sad",
	平静: "calm",
	激动: "excited",
	生气: "angry",
	笑: "happy",
	轻声: "whisper",
	难过: "sad",
};

const FISH_INLINE_TAG_BY_EMOTION: Readonly<Record<string, string>> = {
	afraid: "scared",
	angry: "angry",
	calm: "calm",
	disgusted: "disgusted",
	excited: "excited",
	happy: "happy",
	melancholic: "sigh",
	sad: "sad",
	surprised: "surprised",
	whisper: "whisper",
};

const ALLOWED_FISH_INLINE_TAGS = new Set([
	"angry",
	"calm",
	"chuckling",
	"crying",
	"disgusted",
	"excited",
	"gasp",
	"happy",
	"laughing",
	"sad",
	"scared",
	"sigh",
	"sob",
	"surprised",
	"whisper",
]);

function mapCueToEmotion(rawCue: string): string | undefined {
	const cleaned = rawCue.trim().toLowerCase();
	if (cleaned.length === 0) return undefined;
	if (cleaned in EMOTION_SYNONYMS) return EMOTION_SYNONYMS[cleaned];
	for (const [token, mapped] of Object.entries(EMOTION_SYNONYMS)) {
		if (token.length >= 2 && cleaned.includes(token)) return mapped;
	}
	return undefined;
}

/**
 * Deterministically sanitize Markdown, fenced code blocks, bare URLs, roleplay action markers, and
 * inline expression tags into natural spoken text while compiling emotion cues per driver capability.
 */
export function prepareSpeechScript(input: {
	readonly explicitEmotion?: string | undefined;
	readonly isAutoReply?: boolean | undefined;
	readonly maxChars: number;
	readonly supportsInlineTags: boolean;
	readonly text: string;
}): PreparedSpeechScript {
	const withoutThink = input.text.replace(/<think>[\s\S]*?<\/think>/giu, " ").trim();
	if (withoutThink.length === 0) {
		return { reason: "empty", skipped: true };
	}

	let codeBlockChars = 0;
	const withoutCodeFences = withoutThink.replace(/```[\s\S]*?```/gu, (match) => {
		codeBlockChars += match.length;
		return " ";
	});
	if (input.isAutoReply === true && codeBlockChars > withoutThink.length * 0.4) {
		return { reason: "code_heavy", skipped: true };
	}

	let inferredEmotion: string | undefined;
	let earliestCueOffset = Number.POSITIVE_INFINITY;
	const rememberCue = (cue: string, offset: number): void => {
		if (offset >= earliestCueOffset) return;
		const mapped = mapCueToEmotion(cue);
		if (mapped !== undefined) {
			inferredEmotion = mapped;
			earliestCueOffset = offset;
		}
	};

	let working = withoutCodeFences;

	// Harvest [bracket] emotion/expression tags before link cleanup.
	working = working.replace(
		/\[([a-zA-Z\u4e00-\u9fff_-]{2,24})\](?!\()/gu,
		(full, rawTag: string, offset: number) => {
			const lower = rawTag.toLowerCase();
			rememberCue(lower, offset);
			if (input.supportsInlineTags) {
				if (ALLOWED_FISH_INLINE_TAGS.has(lower)) return `[${lower}]`;
				const mappedEmotion = mapCueToEmotion(lower);
				const fishTag =
					mappedEmotion === undefined ? undefined : FISH_INLINE_TAG_BY_EMOTION[mappedEmotion];
				if (fishTag !== undefined) return `[${fishTag}]`;
			}
			if (mapCueToEmotion(lower) !== undefined || ALLOWED_FISH_INLINE_TAGS.has(lower)) {
				return " ";
			}
			return full;
		},
	);

	// Replace Markdown links [label](https://...) with label; drop Markdown images ![alt](url).
	working = working.replace(/!\[([^\]]*)\]\([^)]+\)/gu, " ");
	working = working.replace(/\[([^\]]+)\]\((?:https?:\/\/|mailto:)[^)]+\)/giu, "$1");

	// Drop bare HTTP(S) URLs so TTS never spells out query strings.
	working = working.replace(/https?:\/\/\S+/giu, " ");

	// Strip asterisk roleplay actions (*sighs*, *laughs softly*) while harvesting emotion cues.
	working = working.replace(
		/(^|\s)\*([^*\n]{1,40})\*(?=\s|$|[，。！？,.!?])/gu,
		(_m, lead, cue, offset: number) => {
			rememberCue(String(cue), offset);
			return String(lead);
		},
	);

	// Strip short Chinese/English parenthetical stage directions such as （轻声） or (sighs) when they match emotion cues.
	working = working.replace(/[（(]([^）)\n]{1,16})[）)]/gu, (full, cue: string, offset: number) => {
		const mapped = mapCueToEmotion(cue);
		if (mapped !== undefined) {
			rememberCue(cue, offset);
			return " ";
		}
		return full;
	});

	// Strip Markdown structural syntax while keeping natural punctuation and words.
	working = working
		.replace(/^\s{0,3}#{1,6}\s+/gmu, "")
		.replace(/^\s{0,3}>\s?/gmu, "")
		.replace(/^\s*[-*+]\s+/gmu, "")
		.replace(/^\s*\|[-:\s|]+\|\s*$/gmu, " ")
		.replace(/\*\*([^*]+)\*\*/gu, "$1")
		.replace(/__([^_]+)__/gu, "$1")
		.replace(/~~([^~]+)~~/gu, "$1")
		.replace(/`([^`\n]{1,60})`/gu, "$1")
		.replace(/`+/gu, " ");

	// Normalize whitespace.
	working = working
		.replace(/[ \t]+/gu, " ")
		.replace(/\s*\n+\s*/gu, " ")
		.trim();

	if (working.length === 0 || !/[\p{L}\p{N}]/u.test(working)) {
		return { reason: "empty", skipped: true };
	}

	if (input.isAutoReply === true && working.length > input.maxChars) {
		return { reason: "too_long", skipped: true };
	}

	const trimmedText =
		working.length > input.maxChars ? working.slice(0, input.maxChars).trim() : working;

	const rawExplicit = input.explicitEmotion?.trim();
	const resolvedEmotion =
		rawExplicit && rawExplicit.length > 0
			? (mapCueToEmotion(rawExplicit) ?? rawExplicit.toLowerCase())
			: inferredEmotion;

	if (
		input.supportsInlineTags &&
		resolvedEmotion !== undefined &&
		resolvedEmotion !== "neutral" &&
		!/^\[[a-z_-]+\]/iu.test(trimmedText)
	) {
		const fishTag = FISH_INLINE_TAG_BY_EMOTION[resolvedEmotion];
		if (fishTag !== undefined) {
			const tagged = `[${fishTag}] ${trimmedText}`;
			return {
				emotion: resolvedEmotion,
				skipped: false,
				text: tagged.length > input.maxChars ? trimmedText : tagged,
			};
		}
	}

	return {
		...(resolvedEmotion === undefined ? {} : { emotion: resolvedEmotion }),
		skipped: false,
		text: trimmedText,
	};
}
