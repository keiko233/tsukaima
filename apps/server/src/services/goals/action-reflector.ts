/**
 * [LITERATURE-FIRST] BacktrackAgent-style Action Reflector & Loop Detector (ADR 0017).
 *
 * Grounded in BacktrackAgent (arXiv:2505.20660): tracks recent observation
 * fingerprints per goal, detects both direct stagnation (A -> A) and 2-cycle
 * oscillation loops (A -> B -> A -> B), and emits structured recovery guidance
 * (ROI zoom, Back/Escape backtrack, exec fallback, or human escalation).
 */

export type ReflectionClassification =
	| "progress"
	| "stagnant_repeat"
	| "oscillation_loop"
	| "app_changed";

export type BacktrackAction =
	| "continue"
	| "roi_zoom"
	| "backtrack_escape"
	| "switch_to_exec"
	| "escalate_human";

export interface ReflectionAssessment {
	readonly action: BacktrackAction;
	readonly classification: ReflectionClassification;
	readonly guidance?: string | undefined;
	readonly oscillationDetected: boolean;
}

interface GoalHistoryEntry {
	readonly activeApp: string;
	readonly frameHash: string;
}

const MAX_HISTORY_ENTRIES = 8;

export class ActionReflector {
	private readonly historyByGoal = new Map<string, GoalHistoryEntry[]>();

	recordAndAssess(input: {
		readonly activeApp: string;
		readonly frameHash: string;
		readonly goalId: string;
		readonly hasExecCapability?: boolean | undefined;
		readonly previousApp?: string | undefined;
		readonly stagnantCount: number;
	}): ReflectionAssessment {
		const list = this.historyByGoal.get(input.goalId) ?? [];
		list.push({ activeApp: input.activeApp, frameHash: input.frameHash });
		if (list.length > MAX_HISTORY_ENTRIES) {
			list.splice(0, list.length - MAX_HISTORY_ENTRIES);
		}
		this.historyByGoal.set(input.goalId, list);

		const oscillationDetected = this.detectTwoCycleOscillation(list);
		if (oscillationDetected) {
			return {
				action: input.hasExecCapability ? "switch_to_exec" : "backtrack_escape",
				classification: "oscillation_loop",
				guidance:
					"[BACKTRACK_REFLECTOR: oscillation_loop] Screen is alternating between two repeated states (A <-> B). Stop repeating the toggle; press Back/Escape to backtrack to a clean parent view, or switch strategy (e.g. device_exec or ROI zoom).",
				oscillationDetected: true,
			};
		}

		if (input.stagnantCount >= 2) {
			return {
				action: input.hasExecCapability ? "switch_to_exec" : "backtrack_escape",
				classification: "stagnant_repeat",
				guidance: `[STAGNANT_SCREEN_WARNING: stagnantCount=${input.stagnantCount}] Screen did not visually change after the last step. Backtrack or zoom in with device_observe({ roi }) instead of repeating the same coordinates; if the task is programmatic, switch to device_exec.`,
				oscillationDetected: false,
			};
		}

		if (input.stagnantCount === 1) {
			return {
				action: "roi_zoom",
				classification: "stagnant_repeat",
				guidance: `[STAGNANT_SCREEN_WARNING: stagnantCount=${input.stagnantCount}] Screen did not visually change after the last step. Check the previous action marker on the screenshot, zoom in with device_observe({ roi }) or adjust coordinates/gesture type (e.g. touch swipe vs pointer path with holdStartMs) instead of repeating the same coordinates or running pixel-histogram shell scripts.`,
				oscillationDetected: false,
			};
		}

		if (input.previousApp !== undefined && input.previousApp !== input.activeApp) {
			return {
				action: "continue",
				classification: "app_changed",
				oscillationDetected: false,
			};
		}

		return {
			action: "continue",
			classification: "progress",
			oscillationDetected: false,
		};
	}

	clearGoal(goalId: string): void {
		this.historyByGoal.delete(goalId);
	}

	private detectTwoCycleOscillation(list: readonly GoalHistoryEntry[]): boolean {
		if (list.length < 4) return false;
		const n = list.length;
		const h0 = list[n - 4]?.frameHash;
		const h1 = list[n - 3]?.frameHash;
		const h2 = list[n - 2]?.frameHash;
		const h3 = list[n - 1]?.frameHash;
		return h0 !== undefined && h1 !== undefined && h0 !== h1 && h0 === h2 && h1 === h3;
	}
}
