import {
	isExecHardGatedMode,
	type DeviceActiveApp,
	type SurfaceControlMode,
	type SurfaceExecGateDecision,
} from "@tsukaima/contracts";
import { evaluateGuiBypassSieve } from "./gui-bypass-sieve.ts";

/**
 * [LITERATURE-FIRST] Hard `device_exec` Mode & Bypass Gate (ADR 0018).
 *
 * Enforces:
 * 1. Physical hard-denial of `device_exec` when active mode is `realtime_canvas`
 *    or active foreground app is a known fullscreen game canvas.
 * 2. Static GUI-bypass sieve across all other modes so shell commands cannot
 *    route around visual grounding, InputLeaseWatchdog, or IAP/destructive gates.
 */

const FULLSCREEN_GAME_APP_RE =
	/(?:arknights|hypergryph|gryphline|mihoyo|hoyoverse|genshin|starrail|zenless|kurogame|wuthering|azurlane|bluearchive|yostar|nikke|minecraft|steam_app|unity|unreal|godot|retroarch|tencent\.tmgp|netease\.)/iu;

export interface DeviceExecGateInput {
	readonly activeApp?: DeviceActiveApp | undefined;
	readonly command: string;
	readonly surfaceMode?: SurfaceControlMode | undefined;
}

export function isFullscreenGameApp(activeApp: DeviceActiveApp | undefined): boolean {
	if (activeApp === undefined) return false;
	const label =
		`${activeApp.packageName ?? ""} ${activeApp.appId ?? ""} ${activeApp.title ?? ""}`.trim();
	return label.length > 0 && FULLSCREEN_GAME_APP_RE.test(label);
}

export function evaluateDeviceExecGate(input: DeviceExecGateInput): SurfaceExecGateDecision {
	const effectiveMode: SurfaceControlMode =
		input.surfaceMode ??
		(isFullscreenGameApp(input.activeApp) ? "realtime_canvas" : "gui_transactional");

	if (isExecHardGatedMode(effectiveMode)) {
		return {
			allowed: false,
			code: "EXEC_GATED_IN_REALTIME_CANVAS",
			mode: effectiveMode,
			reason: "device_exec is hard-gated while foreground target is in realtime_canvas mode",
			recoveryHint:
				"Use device_act, continuous motor/touch primitives, or exit/pause the game cleanly before running shell commands.",
		};
	}

	const sieve = evaluateGuiBypassSieve(input.command);
	if (sieve.blocked) {
		return {
			allowed: false,
			code: "GUI_BYPASS_COMMAND_BLOCKED",
			...(sieve.matchedPattern === undefined ? {} : { matchedPattern: sieve.matchedPattern }),
			mode: effectiveMode,
			reason: sieve.reason ?? "gui_bypass_blocked",
			recoveryHint:
				sieve.recoveryHint ??
				"Use device_act or device_observe instead of shell-routed GUI/touch injection.",
		};
	}

	return { allowed: true, mode: effectiveMode };
}
