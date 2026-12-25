/**
 * [LITERATURE-FIRST] Flat Hybrid Action Routing Policy (ADR 0017).
 *
 * Grounded in CoAct-1 (arXiv:2508.03923) and UFO 2 (arXiv:2504.14603):
 * keeps a flat orchestrator that routes programmatic file/data/system tasks
 * to `device_exec` (CLI/API) while routing visual UI, rendered web forms, and
 * game interactions to `device_act` / `device_ground_and_act`.
 */

import { classifySurfaceControlMode } from "./surface-control-mode.ts";

export type HybridActionChannel = "exec_cli" | "gui_act" | "hybrid_exec_then_gui_reload";

export interface HybridRouteInput {
	readonly activeAppPackage?: string | undefined;
	readonly activeAppTitle?: string | undefined;
	readonly hasExecCapability: boolean;
	readonly objective: string;
	readonly stagnantCount?: number | undefined;
}

export interface HybridRouteDecision {
	readonly channel: HybridActionChannel;
	readonly confidence: number;
	readonly guidanceLine: string;
	readonly reason: string;
}

const EXEC_PREFERRED_PATTERNS: readonly RegExp[] = [
	/\b(csv|json|yaml|yml|xml|sqlite|sql|parquet|grep|sed|awk|jq|curl|git|npm|bun|python|bash|shell)\b/i,
	/\b(rename|move|copy|archive|zip|unzip|compress|convert|batch|bulk)\b.*\b(files?|folders?|directories|images|pdfs?)\b/i,
	/\b(install|uninstall|upgrade|configure|restart|service|daemon|cron|systemd|chmod|chown)\b/i,
	/\b(spreadsheet|workbook|table)\b.*\b(parse|aggregate|filter|merge|transform|export)\b/i,
];

const GUI_REQUIRED_PATTERNS: readonly RegExp[] = [
	/\b(click|tap|drag|swipe|scroll|hover|draw|deploy|game|tutorial|button|dialog|popup|modal|captcha|login|sign in)\b/i,
	/\b(browser|webpage|checkout|form|dropdown|slider|canvas|video player)\b/i,
];

const OPEN_GUI_APP_PATTERNS: readonly RegExp[] = [
	/libreoffice|calc|writer|excel|gimp|blender|vscode|code|chrome|firefox|edge|browser|obsidian|notion/i,
];

export function evaluateHybridActionRoute(input: HybridRouteInput): HybridRouteDecision {
	const surface = classifySurfaceControlMode({
		activeAppPackage: input.activeAppPackage,
		activeAppTitle: input.activeAppTitle,
		hasA11yTree: true,
		hasExecCapability: input.hasExecCapability,
		objective: input.objective,
	});
	if (surface.mode === "realtime_canvas") {
		return {
			channel: "gui_act",
			confidence: surface.confidence,
			guidanceLine:
				"Surface policy (ADR 0018 realtime_canvas): device_exec is hard-gated; use continuous motor/touch primitives and local reflex rules instead of shell commands.",
			reason: surface.reason,
		};
	}
	if (!input.hasExecCapability) {
		return {
			channel: "gui_act",
			confidence: 1,
			guidanceLine:
				"Hybrid policy: GUI-only target (no exec capability); use device_act({ observeAfter: true }) and device_observe({ roi }) for small targets.",
			reason: "exec_capability_unavailable",
		};
	}

	const text = input.objective;
	const execMatch = EXEC_PREFERRED_PATTERNS.some((re) => re.test(text));
	const guiMatch = GUI_REQUIRED_PATTERNS.some((re) => re.test(text));
	const appLabel = `${input.activeAppPackage ?? ""} ${input.activeAppTitle ?? ""}`.trim();
	const guiAppOpen = appLabel.length > 0 && OPEN_GUI_APP_PATTERNS.some((re) => re.test(appLabel));

	if (execMatch && !guiMatch) {
		if (guiAppOpen) {
			return {
				channel: "hybrid_exec_then_gui_reload",
				confidence: 0.88,
				guidanceLine:
					"Hybrid policy (CoAct-1): prefer device_exec for bulk file/data edits, then reload or re-verify the open GUI app before concluding.",
				reason: "programmatic_task_with_open_gui_app",
			};
		}
		return {
			channel: "exec_cli",
			confidence: 0.92,
			guidanceLine:
				"Hybrid policy (CoAct-1): prefer device_exec (CLI/API) over GUI clicking for file, data, or system operations.",
			reason: "programmatic_task_detected",
		};
	}

	if ((input.stagnantCount ?? 0) >= 2 && !guiMatch) {
		return {
			channel: "hybrid_exec_then_gui_reload",
			confidence: 0.72,
			guidanceLine:
				"Hybrid policy: GUI progress has stalled; consider device_exec if the step can be completed programmatically, then reload the GUI view.",
			reason: "gui_stagnation_exec_fallback",
		};
	}

	return {
		channel: "gui_act",
		confidence: guiMatch ? 0.9 : 0.65,
		guidanceLine:
			"Hybrid policy (UFO 2): use semantic #ref or cloud precision grounding on GUI elements; switch to device_exec for bulk file/data steps.",
		reason: guiMatch ? "visual_gui_task_detected" : "default_gui_channel",
	};
}

export function buildDeviceVisionInstruction(input: {
	readonly frameAvailable: boolean;
	readonly routeDecision: HybridRouteDecision;
	readonly unavailableReason?: string | undefined;
}): string {
	if (!input.frameAvailable) {
		const reason = input.unavailableReason ?? "frame_missing";
		return `WARNING: Live screenshot frame is unavailable (${reason}). Do NOT assume the app or game is still running; call device_observe to re-check or reply with GOAL_ATTENTION if the target is frozen or exited.`;
	}

	return [
		"A fresh SoM [0, 1000] screenshot of the current screen is attached to this turn. Inspect the attached frame directly before acting.",
		"Use device_act({ observeAfter: true }) to receive the post-action SoM screenshot directly in the same tool call instead of issuing redundant device_observe calls after every action.",
		"Use the [0, 1000] SoM grid lines and intersection labels on the image (never raw image pixel dimensions) to pick targets, and call device_observe({ roi: { x, y, width, height } }) with global [0, 1000] coordinates to zoom in whenever clicking small buttons or tiles.",
		"On Android/Waydroid, use touch swipe (a fast flick) for scrolling and paging, and pointer/touch drag or path with holdStartMs/holdEndMs (or waypoint holdMs) for unit deployment and dragging.",
		input.routeDecision.guidanceLine,
	].join(" ");
}
