import type { DuplexBehaviorPreset, DuplexKnobLevel } from "@tsukaima/contracts";

/**
 * The harness only distinguishes the duplex model, because the `custom` preset is supported on
 * `gemini-live-duplex-1` exclusively. On any other model (notably `gemini-live-1`) a `custom`
 * preset contributes no behavior blocks at all.
 */
const DUPLEX_MODEL_ID = "gemini-live-duplex-1";

type KnobLevels = {
	readonly backchannel: DuplexKnobLevel;
	readonly interruption: DuplexKnobLevel;
};

/**
 * Preset -> explicit knob levels, mirroring the "Verbatim Duplex Presets" table in the Realtime
 * Co-Pilot spec. The `custom` row is a placeholder; it is resolved from caller-provided levels by
 * `resolveLevels` instead of this table.
 */
const PRESET_LEVELS: Record<DuplexBehaviorPreset, KnobLevels> = {
	balanced: { backchannel: "omit", interruption: "omit" },
	custom: { backchannel: "omit", interruption: "omit" },
	live_coach: { backchannel: "high", interruption: "high" },
	quiet_listener: { backchannel: "low", interruption: "low" },
	warm_listener: { backchannel: "high", interruption: "low" },
};

/**
 * Byte-exact behavior blocks from the spec. Do not reflow or reword these strings: downstream
 * model behavior depends on their exact wording, including the U+2014 em dash in the LOW
 * interruption block.
 */
const BACKCHANNEL_LOW = `Model backchannel frequency: LOW.
- Do not emit mid-turn backchannels (e.g., "mm-hmm", "yeah", "right") while the user is speaking; remain completely silent until the user finishes their turn (unless explicitly asked to echo or confirm).`;

const BACKCHANNEL_HIGH = `Model backchannel frequency: HIGH.
- Actively emit ultra-brief (1-3 words, <= 800ms), context-relevant verbal backchannels (e.g., "mm-hmm", "yeah", "got it", "oh nice") at natural clause boundaries while the user is speaking without spilling over into multi-word sentences or hijacking the floor.`;

const INTERRUPTION_LOW = `Model interruption frequency: LOW.
- Never interrupt the user mid-turn, finish their sentences, or chime in during pauses or stalls—even if they state a factual error, planning contradiction, or safety hazard. Always wait until the user completely finishes their turn before responding (unless the user explicitly instructs you to interrupt or count down together).`;

const INTERRUPTION_HIGH = `Model interruption frequency: HIGH.
- Engage as an active, collaborative partner while the user is speaking: proactively chime in to flag factual, math, scheduling, or safety issues early, help finish a stalled word, offer brief encouragement, or join countdowns and unison phrases.`;

/**
 * Prompt instruction appended when `greetFirst` is enabled. This instructs the model to open with a
 * greeting; it is not a hardcoded spoken line, so the model still adapts to the persona and locale.
 */
const GREET_FIRST_INSTRUCTION =
	"Greet the user first: before responding to anything else, open with a brief, natural, spoken greeting that fits the persona, then continue with the conversation.";

/**
 * Substrings (matched case-insensitively) that mark a persona sentence as incompatible with the
 * backchannel / interruption policy we append. A persona that explicitly forbids interrupting,
 * chiming in, filler words, or backchannels would contradict an injected `Model ... frequency`
 * block, so the whole sentence containing such a phrase is dropped. The list stays deliberately
 * narrow (only unambiguous prohibitions) so ordinary persona style text survives verbatim.
 */
const CONFLICTING_PERSONA_PHRASES: readonly string[] = [
	"never interrupt",
	"do not interrupt",
	"don't interrupt",
	"never chime in",
	"do not chime in",
	"don't chime in",
	"never interject",
	"do not interject",
	"don't interject",
	"never backchannel",
	"do not backchannel",
	"don't backchannel",
	"no backchannel",
	"avoid backchannel",
	"filler backchannel",
	"no filler",
	"avoid filler",
	"do not use filler",
	"don't use filler",
];

/** Sentence boundary: terminal punctuation followed by whitespace, or any run of newlines. */
const SENTENCE_BOUNDARY = /(?<=[.!?])\s+|\n+/u;

export type DuplexSystemInstructionInput = {
	readonly baseInstruction: string;
	readonly modelId: string;
	readonly preset: DuplexBehaviorPreset;
	readonly backchannelLevel: DuplexKnobLevel;
	readonly interruptionLevel: DuplexKnobLevel;
	readonly greetFirst: boolean;
	readonly memorySnapshotXml?: string | undefined;
};

function splitSentences(text: string): string[] {
	return text
		.split(SENTENCE_BOUNDARY)
		.map((sentence) => sentence.trim())
		.filter((sentence) => sentence.length > 0);
}

/**
 * Removes whole sentences whose lowercased text contains a conflicting phrase. When nothing is
 * removed the original text is returned untouched (preserving its internal whitespace); when a
 * removal happens the retained sentences are re-joined with single spaces.
 */
function sanitizePersona(baseInstruction: string): string {
	const sentences = splitSentences(baseInstruction);
	const kept = sentences.filter((sentence) => {
		const lower = sentence.toLowerCase();
		return !CONFLICTING_PERSONA_PHRASES.some((phrase) => lower.includes(phrase));
	});
	if (kept.length === sentences.length) return baseInstruction.trim();
	return kept.join(" ");
}

function resolveLevels(input: DuplexSystemInstructionInput): KnobLevels | null {
	if (input.preset === "custom") {
		if (input.modelId !== DUPLEX_MODEL_ID) return null;
		return { backchannel: input.backchannelLevel, interruption: input.interruptionLevel };
	}
	return PRESET_LEVELS[input.preset];
}

function backchannelBlock(level: DuplexKnobLevel): string | null {
	if (level === "low") return BACKCHANNEL_LOW;
	if (level === "high") return BACKCHANNEL_HIGH;
	return null;
}

function interruptionBlock(level: DuplexKnobLevel): string | null {
	if (level === "low") return INTERRUPTION_LOW;
	if (level === "high") return INTERRUPTION_HIGH;
	return null;
}

/**
 * Builds the final duplex system instruction: sanitized persona, optional greet-first instruction,
 * then the backchannel and interruption behavior blocks (`\n\n`-separated, backchannel first).
 * Pure and deterministic: no I/O, clocks, or randomness.
 */
export function buildDuplexSystemInstruction(input: DuplexSystemInstructionInput): string {
	const sections: string[] = [];

	const sanitized = sanitizePersona(input.baseInstruction);
	if (sanitized.length > 0) sections.push(sanitized);
	if (input.greetFirst) sections.push(GREET_FIRST_INSTRUCTION);
	const snapshot = input.memorySnapshotXml?.trim();
	if (snapshot !== undefined && snapshot.length > 0) sections.push(snapshot);

	const levels = resolveLevels(input);
	if (levels !== null) {
		const backchannel = backchannelBlock(levels.backchannel);
		if (backchannel !== null) sections.push(backchannel);
		const interruption = interruptionBlock(levels.interruption);
		if (interruption !== null) sections.push(interruption);
	}

	return sections.join("\n\n");
}
