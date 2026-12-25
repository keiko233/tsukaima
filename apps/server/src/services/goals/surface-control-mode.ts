import {
	SURFACE_MODE_EXIT_COOLDOWN_MS,
	SurfaceModeTransitionRequestSchema,
	type SurfaceControlMode,
	type SurfaceModeTransitionRequest,
	type SurfaceModeTransitionResult,
} from "@tsukaima/contracts";

/**
 * [LITERATURE-FIRST] 4-Mode Surface Control State Machine & Bilingual Classifier (ADR 0018).
 *
 * Grounded in HybridCUA (2026), WeaveBench (arXiv:2606.09426v3), and Game-TARS (arXiv:2510.23691):
 * - Deterministically classifies CN/EN objectives + target signals into 4 modes.
 * - Enforces sticky exit guards on `realtime_canvas` (zero held inputs, >= 2000ms cooldown,
 *   and explicit exec-unlock or foreground exit) to prevent mode-thrashing & CLI bypass.
 */

export interface SurfaceModeClassifyInput {
	readonly activeAppPackage?: string | undefined;
	readonly activeAppTitle?: string | undefined;
	readonly hasA11yTree: boolean;
	readonly hasExecCapability: boolean;
	readonly isAnimatedCanvas?: boolean | undefined;
	readonly objective: string;
}

export interface SurfaceModeDecision {
	readonly confidence: number;
	readonly mode: SurfaceControlMode;
	readonly reason: string;
}

const REALTIME_GAME_APP_RE =
	/(?:arknights|hypergryph|gryphline|mihoyo|hoyoverse|genshin|starrail|zenless|kurogame|wuthering|azurlane|bluearchive|yostar|nikke|minecraft|steam_app|unity|unreal|godot|sdl|retroarch|ryujinx|yuzu|ppsspp|tencent\.tmgp|netease\.)/iu;

const REALTIME_CANVAS_OBJECTIVE_RE =
	/(?:明日方舟|部署干员|撤退干员|开技能|触屏游戏|手游|音游|动作游戏|连招|走位|闪避|连按|长按|按住|连续按键|拖拽部署|视角转动|\b(?:wasd|strafe|dodge|parry|combo|deploy operator|retreat operator|activate skill|touchscreen game|mobile game|hold key|continuous key|camera look|boss fight|tower defense|arknights|genshin|minecraft)\b)/iu;

const CLI_BATCH_OBJECTIVE_RE =
	/(?:批量重命名|压缩|解压|安装依赖|重启服务|执行脚本|解析日志|查日志|\b(?:csv|json|yaml|sqlite|sql|grep|sed|awk|jq|curl|git|npm|bun|python|bash|shell|systemd|chmod|chown|tar|zip|unzip|docker|podman)\b)/iu;

const OPEN_GUI_APP_RE =
	/(?:libreoffice|calc|writer|excel|gimp|blender|vscode|code|chrome|firefox|edge|browser|obsidian|notion)/iu;

export function classifySurfaceControlMode(input: SurfaceModeClassifyInput): SurfaceModeDecision {
	const appLabel = `${input.activeAppPackage ?? ""} ${input.activeAppTitle ?? ""}`.trim();
	const isGameApp = appLabel.length > 0 && REALTIME_GAME_APP_RE.test(appLabel);
	const isGameObjective = REALTIME_CANVAS_OBJECTIVE_RE.test(input.objective);
	const isZeroA11yAnimated = !input.hasA11yTree && input.isAnimatedCanvas === true;

	if (isGameApp || isGameObjective || isZeroA11yAnimated) {
		return {
			confidence: isGameApp ? 0.96 : 0.9,
			mode: "realtime_canvas",
			reason: isGameApp
				? "realtime_game_app_detected"
				: isGameObjective
					? "realtime_motor_intent_detected"
					: "zero_a11y_animated_canvas",
		};
	}

	if (!input.hasExecCapability) {
		return {
			confidence: 1,
			mode: "gui_transactional",
			reason: "exec_capability_unavailable",
		};
	}

	const isCliBatch = CLI_BATCH_OBJECTIVE_RE.test(input.objective);
	const isGuiAppOpen = appLabel.length > 0 && OPEN_GUI_APP_RE.test(appLabel);

	if (isCliBatch) {
		if (isGuiAppOpen) {
			return {
				confidence: 0.88,
				mode: "hybrid_exec_then_gui_reload",
				reason: "cli_batch_with_open_gui_app",
			};
		}
		return {
			confidence: 0.92,
			mode: "cli_batch",
			reason: "cli_batch_intent_detected",
		};
	}

	return {
		confidence: 0.72,
		mode: "gui_transactional",
		reason: "default_gui_transactional",
	};
}

export function evaluateSurfaceModeTransition(
	rawReq: SurfaceModeTransitionRequest,
): SurfaceModeTransitionResult {
	const req = SurfaceModeTransitionRequestSchema.parse(rawReq);
	if (req.fromMode === req.toMode) {
		return { allowed: true, mode: req.toMode, reason: "no_op_same_mode" };
	}

	if (req.fromMode === "realtime_canvas") {
		if (req.heldInputCount > 0) {
			return {
				allowed: false,
				code: "MODE_EXIT_HELD_INPUTS_ACTIVE",
				mode: req.fromMode,
				reason: `cannot_exit_realtime_canvas_with_${req.heldInputCount}_held_inputs`,
				recoveryHint: "Flush InputLeaseWatchdog.releaseAll() before switching modes.",
			};
		}
		const unlocksExec = req.toMode === "cli_batch" || req.toMode === "hybrid_exec_then_gui_reload";
		if (unlocksExec && req.msSinceLastTransition < SURFACE_MODE_EXIT_COOLDOWN_MS) {
			return {
				allowed: false,
				code: "MODE_EXIT_COOLDOWN_ACTIVE",
				mode: req.fromMode,
				reason: `mode_exit_cooldown_remaining:${SURFACE_MODE_EXIT_COOLDOWN_MS - req.msSinceLastTransition}ms`,
				recoveryHint: `Wait at least ${SURFACE_MODE_EXIT_COOLDOWN_MS}ms before unlocking shell execution.`,
			};
		}
		if (unlocksExec && !req.allowExecUnlock && !req.foregroundAppChanged) {
			return {
				allowed: false,
				code: "MODE_EXIT_EXEC_UNLOCK_REQUIRED",
				mode: req.fromMode,
				reason: "realtime_canvas_sticky_exec_lock",
				recoveryHint:
					"Confirm foreground game paused/exited or obtain explicit policy approval to unlock device_exec.",
			};
		}
	}

	return { allowed: true, mode: req.toMode, reason: req.reason };
}
