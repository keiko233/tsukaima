import type { SocialFamiliarityLevel } from "@tsukaima/contracts";

const MAX_ANCHOR_CHARS = 240;
const MAX_REQUEST_CHARS = 180;
const MAX_PROGRESS_DRAFT_CHARS = 60;

/**
 * Clichés that scream "hardcoded chatbot auto-responder" and must never leak out of either
 * a fast-model progress draft or a fallback line.
 */
const ROBOTIC_PROGRESS_CLICHES: readonly RegExp[] = [
	/我还在处理[，,]?\s*有结果就告诉你/u,
	/已经交给独立工作区处理了/u,
	/正在为您处理/u,
	/请您?耐心等待/u,
	/请稍候(?:片刻)?/u,
	/系统正在处理/u,
	/i am still processing/iu,
	/please wait while i process/iu,
	/delegated to (?:an? )?(?:independent )?workspace/iu,
];

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

const WORKING_FALLBACKS_ZH: readonly string[] = [
	"等我一下，还在看呢",
	"稍等下，这就给你弄",
	"还在查呢，别急",
	"马上就好，等我一小会儿",
];

const WORKING_FALLBACKS_EN: readonly string[] = [
	"Hang on a sec, still checking on this.",
	"One moment, still looking into it.",
	"Give me just a bit, still working on it.",
];

const DELEGATED_FALLBACKS_ZH: readonly string[] = [
	"这个我放后台慢慢弄了，弄完直接来找你",
	"先丢到后台跑着了，有结果了我喊你",
	"这事儿我放后台接着查了，好了告诉你",
];

const DELEGATED_FALLBACKS_EN: readonly string[] = [
	"I put this in the background to work on; I'll ping you once it's done.",
	"Working on this in the background now, I'll follow up when it's ready.",
];

const clip = (value: string, max: number): string => {
	const single = value.replace(/\s+/gu, " ").trim();
	return single.length <= max ? single : `${single.slice(0, max - 1)}…`;
};

function summarizeToolHints(toolNames: readonly string[]): string | undefined {
	const hints = new Set<string>();
	for (const raw of toolNames) {
		const lower = raw.toLocaleLowerCase();
		if (lower.includes("workspace") || lower.includes("sandbox")) {
			hints.add("running a deeper background task");
		} else if (
			lower.includes("search") ||
			lower.includes("browse") ||
			lower.includes("web") ||
			lower.includes("fetch")
		) {
			hints.add("looking up information");
		} else if (
			lower.includes("image") ||
			lower.includes("video") ||
			lower.includes("media") ||
			lower.includes("speech")
		) {
			hints.add("handling media");
		} else if (lower.includes("device") || lower.includes("screen") || lower.includes("click")) {
			hints.add("operating a device");
		} else if (lower.includes("history") || lower.includes("read")) {
			hints.add("reading recent context");
		} else if (lower.trim().length > 0) {
			hints.add("checking something");
		}
	}
	return hints.size === 0 ? undefined : [...hints].slice(0, 2).join(" and ");
}

export interface ProgressPromptInput {
	readonly kind: "working" | "delegated";
	readonly personaAnchor: string;
	readonly relationLevel?: SocialFamiliarityLevel;
	readonly runningRequest?: string;
	readonly toolNames?: readonly string[];
}

export interface ComposedProgressPrompt {
	readonly system: string;
	readonly user: string;
}

/**
 * Compose a minimal, persona-anchored prompt for a single ultra-short, human-sounding IM check-in
 * while a slow turn or background workspace delegation is still underway.
 */
export function composeProgressPrompt(input: ProgressPromptInput): ComposedProgressPrompt {
	const anchor = clip(input.personaAnchor, MAX_ANCHOR_CHARS);
	const relation =
		input.relationLevel === undefined ? "" : ` Familiarity level: ${input.relationLevel}.`;
	const situation =
		input.kind === "delegated"
			? "You just moved a heavier task to run in the background and will follow up once it finishes."
			: "You are still actively working on the user's message and it is taking a little longer than usual.";
	const system = [
		`${anchor}${relation}`,
		situation,
		"Write ONE ultra-short, natural, casual IM line in your own voice (about 4-18 Chinese characters or 3-12 English words).",
		"Match the language of the user's message.",
		"Never use robotic customer-service phrases (such as '我还在处理，有结果就告诉你', '请稍候', or '已经交给独立工作区处理了').",
		"Never mention internal tools, workspaces, models, AI, or systems, never invent results, and never use Unicode emoji.",
	].join("\n");

	const parts: string[] = [];
	if (input.runningRequest !== undefined && input.runningRequest.trim().length > 0) {
		parts.push(`User message: ${clip(input.runningRequest, MAX_REQUEST_CHARS)}`);
	}
	const activity = summarizeToolHints(input.toolNames ?? []);
	if (activity !== undefined) {
		parts.push(`What you are doing: ${activity}`);
	}
	parts.push(
		input.kind === "delegated"
			? "Reply with one short natural line saying you're handling it in the background and will get back to them when done:"
			: "Reply with one short natural line letting them know you're still on it:",
	);
	return { system, user: parts.join("\n") };
}

/**
 * Clean and validate a fast-model progress draft. Rejects empty, overly long, or robotic cliché
 * outputs so the caller can fall back cleanly.
 */
export function sanitizeProgressDraft(raw: string): string | undefined {
	const firstLine = raw
		.replace(/\r\n?/gu, "\n")
		.split("\n")
		.map((line) => line.trim())
		.find((line) => line.length > 0);
	if (firstLine === undefined) return undefined;
	const stripped = firstLine
		.replace(/^["'「『“”]+|["'」』“”]+$/gu, "")
		.replace(/^[-*•]\s+/u, "")
		.trim();
	if (stripped.length < 2 || stripped.length > MAX_PROGRESS_DRAFT_CHARS) return undefined;
	if (ROBOTIC_PROGRESS_CLICHES.some((pattern) => pattern.test(stripped))) return undefined;
	return stripped;
}

/**
 * Pick a natural, non-robotic fallback phrase matching the user's message language while avoiding
 * repeating the previous fallback used in the same conversation.
 */
export function pickFallbackProgressText(input: {
	readonly kind: "working" | "delegated";
	readonly previousText?: string;
	readonly runningRequest?: string;
	readonly seed?: number;
}): string {
	const preferZh =
		input.runningRequest === undefined ||
		input.runningRequest.trim().length === 0 ||
		CJK_CHAR.test(input.runningRequest);
	const pool =
		input.kind === "delegated"
			? preferZh
				? DELEGATED_FALLBACKS_ZH
				: DELEGATED_FALLBACKS_EN
			: preferZh
				? WORKING_FALLBACKS_ZH
				: WORKING_FALLBACKS_EN;
	const candidates = pool.filter((item) => item !== input.previousText);
	const list = candidates.length > 0 ? candidates : pool;
	const index = Math.abs(Math.floor(input.seed ?? 0)) % list.length;
	return list[index] ?? pool[0]!;
}
