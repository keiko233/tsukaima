import {
	canonicalizeKeyChord,
	canonicalizeKeyToken,
	isForbiddenKeyChord,
	type ActionStep,
	type CandidateElement,
	type DeviceActionStep,
	type GoalControlMode,
	type RiskTag,
} from "@tsukaima/contracts";
import type { FrameFenceEntry } from "./frame-fence-ring.ts";

export const RISK_CONFIRMATION_REQUIRED = "RISK_CONFIRMATION_REQUIRED" as const;

export type RealtimeGoalControlAction = "pause" | "resume" | "start" | "status" | "steer" | "stop";

export type RealtimeGateActionStep = ActionStep | DeviceActionStep;

export interface RealtimeRiskFenceSnapshot {
	readonly activeAppId: string;
	readonly activeAppTitle?: string | undefined;
	readonly highRiskScreen?: boolean | undefined;
	readonly screenIrreversibleRiskProb?: number | undefined;
	readonly suspectRiskTags?: readonly RiskTag[] | undefined;
}

export interface DeviceRiskInput {
	readonly appTokens: readonly string[];
	readonly steps: readonly RealtimeGateActionStep[];
	readonly textSlots?: Readonly<Record<string, string>> | undefined;
}

export interface GoalControlRiskInput {
	readonly action: RealtimeGoalControlAction;
	readonly emergency?: boolean | undefined;
	readonly mode?: GoalControlMode | undefined;
}

export const TERMINAL_APP_PATTERNS = [
	"alacritty",
	"kitty",
	"foot",
	"wezterm",
	"konsole",
	"gnome-terminal",
	"xterm",
	"windowsterminal",
	"com.termux",
] as const;

const PASTE_CHORDS: ReadonlySet<string> = new Set([
	"ctrl+v",
	"ctrl+shift+v",
	"insert+shift",
	"super+v",
]);

const SHELL_RISK_TEXT_RE =
	/(?:\$\(|`|\$\{[^}]*\}|\|\s*(?:sh|bash|zsh|fish)\b)|(?:(?:^|[\s;&|(`])(?:sudo|su|doas|rm|rmdir|dd|mkfs(?:\.[a-z0-9]+)?|format|diskpart|chmod|chown|del|taskkill|reg|curl|wget|nc|ncat|netcat|ssh|scp|rsync|bash|sh|zsh|fish|powershell(?:\.exe)?|cmd(?:\.exe)?|eval|exec|kill|pkill|shutdown|reboot|poweroff|systemctl|crontab|mount|umount|iptables|nft)\b)/iu;

const HIGH_RISK_SCREEN_PROB_THRESHOLD = 0.6;

function normalizePattern(pattern: string): string {
	return pattern
		.trim()
		.toLowerCase()
		.replace(/[_./\s-]+/gu, " ");
}

function canonicalChord(keys: readonly string[]): string {
	return canonicalizeKeyChord(keys.join("+"));
}

function chordTokens(chord: string): string[] {
	return chord
		.split("+")
		.map((token) => canonicalizeKeyToken(token))
		.filter((token) => token.length > 0);
}

function forbiddenChordReason(step: RealtimeGateActionStep): string | undefined {
	if ("kind" in step) {
		if (step.kind !== "keyboard") return undefined;
		if (step.action === "press" && step.key !== undefined) {
			return isForbiddenKeyChord(step.key)
				? `forbidden_key_chord:${canonicalizeKeyToken(step.key)}`
				: undefined;
		}
		if (step.action !== "hotkey") return undefined;
		const keys = step.keys ?? (step.key === undefined ? [] : [step.key]);
		if (keys.length === 0) return undefined;
		const chord = canonicalChord(keys);
		return isForbiddenKeyChord(chord) ? `forbidden_key_chord:${chord}` : undefined;
	}
	if (step.op !== "key") return undefined;
	const chord = canonicalChord([step.chord]);
	return isForbiddenKeyChord(chord) ? `forbidden_key_chord:${chord}` : undefined;
}

function typedText(step: RealtimeGateActionStep, textSlots?: Readonly<Record<string, string>>) {
	if ("kind" in step) {
		if (
			(step.kind === "keyboard" && step.action === "type_text") ||
			(step.kind === "a11y" && step.action === "set_text")
		) {
			return { text: step.text ?? "", type: "text" as const };
		}
		return undefined;
	}
	if (step.op !== "type_slot") return undefined;
	const text = textSlots?.[step.textSlotKey];
	return text === undefined
		? { slotKey: step.textSlotKey, type: "missing_slot" as const }
		: { text, type: "text" as const };
}

function isEnterChord(chord: string): boolean {
	const tokens = chordTokens(chord);
	return tokens.includes("enter") || tokens.includes("return");
}

function isSubmitOrPasteStep(step: RealtimeGateActionStep): boolean {
	if ("kind" in step) {
		if (step.kind === "keyboard") {
			if (step.action === "type_text") return /[\r\n]/u.test(step.text ?? "");
			if (step.action === "hotkey") {
				const keys = step.keys ?? (step.key === undefined ? [] : [step.key]);
				const chord = canonicalChord(keys);
				return PASTE_CHORDS.has(chord) || isEnterChord(chord);
			}
			return (
				step.action === "press" &&
				step.key !== undefined &&
				isEnterChord(canonicalChord([step.key]))
			);
		}
		return step.kind === "a11y" && step.action === "set_text";
	}
	if (step.op === "type_slot") return true;
	if (step.op !== "key") return false;
	const chord = canonicalChord([step.chord]);
	return PASTE_CHORDS.has(chord) || isEnterChord(chord);
}

function isBlindCoordinateClick(step: RealtimeGateActionStep): boolean {
	if ("kind" in step) {
		if (step.kind === "pointer") {
			return (
				step.targetRef === undefined &&
				(step.action === "click" ||
					step.action === "double_click" ||
					step.action === "right_click") &&
				(step.x !== undefined || step.y !== undefined)
			);
		}
		if (step.kind === "touch") {
			return (
				step.targetRef === undefined &&
				(step.action === "tap" || step.action === "long_press") &&
				(step.x !== undefined || step.y !== undefined)
			);
		}
		return false;
	}
	return step.op === "click" && step.targetId === undefined && step.point10k !== undefined;
}

function highRiskScreen(
	live: RealtimeRiskFenceSnapshot,
	frame: FrameFenceEntry,
	selectedCandidates: readonly CandidateElement[],
): boolean {
	return (
		live.highRiskScreen === true ||
		(live.screenIrreversibleRiskProb ?? 0) >= HIGH_RISK_SCREEN_PROB_THRESHOLD ||
		(live.suspectRiskTags?.length ?? 0) > 0 ||
		selectedCandidates.some((candidate) => candidate.suspectRiskTags.length > 0) ||
		frame.resolvedCandidates.some((candidate) => candidate.suspectRiskTags.length > 0)
	);
}

function terminalApp(
	tokens: readonly string[],
	live: RealtimeRiskFenceSnapshot,
): string | undefined {
	const titleTokens =
		live.activeAppTitle === undefined || live.activeAppTitle.trim().length === 0
			? []
			: [live.activeAppTitle.trim().toLowerCase(), normalizePattern(live.activeAppTitle)];
	const allTokens = [...tokens, ...titleTokens];
	return TERMINAL_APP_PATTERNS.find((pattern) => {
		const normalized = normalizePattern(pattern);
		return allTokens.some((token) => token.includes(pattern) || token.includes(normalized));
	});
}

export function classifyDeviceRisk(
	input: DeviceRiskInput,
	frame: FrameFenceEntry,
	live: RealtimeRiskFenceSnapshot,
	selectedCandidates: readonly CandidateElement[],
): string | undefined {
	for (const step of input.steps) {
		const reason = forbiddenChordReason(step);
		if (reason !== undefined) return reason;
	}
	const riskyCandidate = selectedCandidates.find(
		(candidate) => candidate.suspectRiskTags.length > 0,
	);
	if (riskyCandidate !== undefined) {
		return `candidate_risk_tags:${riskyCandidate.id}:${riskyCandidate.suspectRiskTags.join(",")}`;
	}
	for (const step of input.steps) {
		const typed = typedText(step, input.textSlots);
		if (typed === undefined) continue;
		if (typed.type === "missing_slot") return `type_slot_missing_text:${typed.slotKey}`;
		if (SHELL_RISK_TEXT_RE.test(typed.text)) return "typed_shell_risk_pattern";
	}
	const terminal = terminalApp(input.appTokens, live);
	if (terminal !== undefined && input.steps.some(isSubmitOrPasteStep)) {
		return `terminal_emulator_submit_or_paste:${terminal}`;
	}
	if (highRiskScreen(live, frame, selectedCandidates) && input.steps.some(isBlindCoordinateClick)) {
		return "blind_coordinate_click_on_high_risk_screen";
	}
	return undefined;
}

export function classifyGoalControlRisk(input: GoalControlRiskInput): string | undefined {
	if (input.action === "start" || input.action === "resume") {
		return `goal_control_requires_approval:${input.action}`;
	}
	if (input.action === "stop" && input.emergency === true) {
		return "goal_control_requires_approval:stop_emergency";
	}
	if (input.action === "steer") {
		return `goal_control_requires_approval:steer:${input.mode ?? "steer"}`;
	}
	return undefined;
}
