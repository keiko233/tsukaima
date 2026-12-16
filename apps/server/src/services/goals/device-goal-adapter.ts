import { createHash } from "node:crypto";
import type {
	DeviceActionPolicyRequest,
	DeviceActionPolicyState,
	DeviceObservationResult,
	GoalRecord,
} from "@tsukaima/contracts";
import type {
	GoalAdapter,
	GoalStepContext,
	GoalStepOutcome,
	GoalTurnImage,
} from "./goal-adapter.ts";

export type DeviceGoalObservationResult = DeviceObservationResult & {
	readonly mediaId?: string;
};

/** Narrow structural port bridging Goal execution with device-control without coupling to lifecycle. */
export interface DeviceGoalPort {
	emergencyStop(targetId?: string): Promise<void>;
	hasTarget(targetId: string): boolean | Promise<boolean>;
	observe(
		targetId: string,
		signal?: AbortSignal,
		conversationId?: string,
	): Promise<DeviceGoalObservationResult>;
	stopActionPolicy(
		targetId: string,
		executionId?: string,
	): Promise<DeviceActionPolicyState | undefined>;
	startActionPolicy?(
		request: DeviceActionPolicyRequest,
		signal?: AbortSignal,
	): Promise<DeviceActionPolicyState>;
}

const MAX_STAGNANT_OBSERVATIONS = 3;
const MAX_FRAME_UNAVAILABLE_OBSERVATIONS = 2;

export function computeObservationFingerprint(obs: DeviceObservationResult): string {
	const hash = createHash("sha256");
	hash.update(obs.activeApp?.packageName ?? "");
	hash.update("|");
	hash.update(obs.activeApp?.title ?? "");
	hash.update("|");
	hash.update(obs.frameUnavailableReason ?? "");
	hash.update("|");
	hash.update(obs.compactTree ?? "");
	hash.update("|");
	const base64 = obs.frame?.base64Data;
	if (base64 !== undefined && base64.length > 0) {
		const mid = Math.floor(base64.length / 2);
		hash.update(String(base64.length));
		hash.update("|");
		hash.update(base64.slice(0, 1_024));
		hash.update("|");
		hash.update(base64.slice(mid, mid + 2_048));
		hash.update("|");
		hash.update(base64.slice(-2_048));
	}
	return hash.digest("hex").slice(0, 24);
}

function resolveActiveAppId(obs: DeviceObservationResult): string {
	return obs.activeApp?.packageName ?? obs.activeApp?.appId ?? obs.activeApp?.title ?? "unknown";
}

/**
 * Embodied Device & Game Goal adapter:
 * Observe -> Decide (short act / local action policy / wait watcher) -> Verify -> Yield on human takeover.
 * Never creates coding worktrees, proposals, or repository edits.
 */
export class DeviceGoalAdapter implements GoalAdapter {
	readonly kind = "device";
	private readonly port: () => DeviceGoalPort | undefined;

	constructor(port: () => DeviceGoalPort | undefined) {
		this.port = port;
	}

	async executeStep(context: GoalStepContext): Promise<GoalStepOutcome> {
		const devicePort = this.port();
		const targetId = context.goal.targetId;
		if (devicePort === undefined) {
			return { kind: "needs_attention", reason: "device_control_unavailable" };
		}
		if (targetId !== null && !(await devicePort.hasTarget(targetId))) {
			return { kind: "needs_attention", reason: `device_target_offline:${targetId}` };
		}

		let observationSummary = "No target bound.";
		let frameHash: string | undefined;
		let currentAppId: string | undefined;
		let lastMediaId: string | undefined;
		let processChangedWarning: string | undefined;
		let visionInstruction: string | undefined;
		let turnImages: readonly GoalTurnImage[] | undefined;
		let stagnantCount = context.goal.usage.stagnantObservations;

		if (targetId !== null) {
			const obs = await devicePort.observe(
				targetId,
				context.signal,
				context.goal.durableConversationId,
			);
			frameHash = computeObservationFingerprint(obs);
			currentAppId = resolveActiveAppId(obs);
			lastMediaId = obs.mediaId;
			const frameUnavailable = obs.frameUnavailableReason !== undefined || obs.frame === undefined;
			const unavailableReason = obs.frameUnavailableReason ?? "frame_missing";

			if (frameUnavailable) {
				stagnantCount += 1;
				if (stagnantCount >= MAX_FRAME_UNAVAILABLE_OBSERVATIONS) {
					const reason = `frame_unavailable:${unavailableReason}`;
					return {
						checkpoint: {
							...context.goal.checkpoint,
							lastActiveApp: currentAppId,
							lastFrameHash: frameHash,
							lastReason: reason,
							sideEffectPending: false,
							updatedAt: new Date().toISOString(),
						},
						kind: "needs_attention",
						reason,
						stagnantObservations: stagnantCount,
					};
				}
			} else if (
				context.goal.checkpoint.lastFrameHash !== undefined &&
				context.goal.checkpoint.lastFrameHash === frameHash
			) {
				stagnantCount += 1;
				if (stagnantCount >= MAX_STAGNANT_OBSERVATIONS) {
					return {
						checkpoint: {
							...context.goal.checkpoint,
							lastActiveApp: currentAppId,
							lastFrameHash: frameHash,
							...(lastMediaId === undefined ? {} : { lastMediaId }),
							lastReason: "stagnant_screen_detected",
							sideEffectPending: false,
							updatedAt: new Date().toISOString(),
						},
						kind: "needs_attention",
						reason: `stagnant_screen_detected:${stagnantCount}`,
						stagnantObservations: stagnantCount,
					};
				}
			} else {
				stagnantCount = 0;
			}

			const previousAppId = context.goal.checkpoint.lastActiveApp;
			if (previousAppId !== undefined && previousAppId !== currentAppId) {
				processChangedWarning = `[PROCESS_CHANGED: previous=${previousAppId} -> current=${currentAppId}] Foreground app changed; verify whether the target app exited or crashed before acting.`;
			}

			const appTitle = obs.activeApp?.title ?? obs.activeApp?.packageName ?? "unknown";
			const summaryParts = [
				`target=${targetId}`,
				`app="${appTitle}"`,
				`resolution=${obs.resolution.width}x${obs.resolution.height}`,
				`uiTreeChars=${obs.compactTree?.length ?? 0}`,
				...(lastMediaId === undefined ? [] : [`mediaId=${lastMediaId}`]),
				...(frameUnavailable ? [`frameUnavailableReason=${unavailableReason}`] : []),
			];
			observationSummary = summaryParts.join(", ");

			if (!frameUnavailable && obs.frame !== undefined) {
				turnImages = [{ data: obs.frame.base64Data, mimeType: obs.frame.mimeType }];
				visionInstruction =
					"A fresh SoM [0, 1000] screenshot of the current screen is attached to this turn. Inspect the attached frame directly before acting, and call device_observe whenever you need updated visual grounding after an action.";
			} else {
				visionInstruction = `WARNING: Live screenshot frame is unavailable (${unavailableReason}). Do NOT assume the app or game is still running; call device_observe to re-check or reply with GOAL_ATTENTION if the target is frozen or exited.`;
			}
		}

		const steerBlock =
			context.pendingMessages.length === 0
				? ""
				: `\nUser guidance:\n${context.pendingMessages.map((m) => `- ${m}`).join("\n")}`;
		const constraintsBlock =
			context.goal.constraints.length === 0
				? ""
				: `\nConstraints:\n${context.goal.constraints.map((c) => `- ${c}`).join("\n")}`;

		const prompt = [
			`You are operating a Tsukaima Device Goal (id=${context.goal.id}, target=${targetId ?? "none"}).`,
			`Follow the operational loop: observe -> act (short micro-macro or local action policy) -> verify -> wait on watcher -> yield on human takeover.`,
			`Do NOT treat this as a coding repository task.`,
			`Objective: ${context.goal.objective}`,
			`Stage: ${context.goal.stage}`,
			`Observation: ${observationSummary}`,
			...(processChangedWarning === undefined ? [] : [processChangedWarning]),
			...(visionInstruction === undefined ? [] : [visionInstruction]),
			`Budget usage: turns=${context.goal.usage.modelTurns + 1}/${context.goal.budget.maxModelTurns}, actions=${context.goal.usage.actions}/${context.goal.budget.maxActions}`,
			constraintsBlock,
			steerBlock,
			`Prefix your reply with:`,
			`- "GOAL_DONE:" when the objective is achieved,`,
			`- "GOAL_WAIT:" when waiting for a watcher or external event,`,
			`- "GOAL_ATTENTION:" when human takeover, verification, or help is needed,`,
			`- "GOAL_CONTINUE:" to proceed to the next bounded step.`,
			`When registering a device_watch watcher for this Goal, pass goalId="${context.goal.id}" so its trigger wakes this Goal.`,
		]
			.filter((part) => part.length > 0)
			.join("\n");

		const reply = await context.runModelTurn(
			prompt,
			turnImages === undefined ? undefined : { images: turnImages },
		);
		const text = reply.text.trim();
		const checkpoint = {
			...context.goal.checkpoint,
			...(currentAppId === undefined ? {} : { lastActiveApp: currentAppId }),
			...(frameHash === undefined ? {} : { lastFrameHash: frameHash }),
			...(lastMediaId === undefined ? {} : { lastMediaId }),
			lastReason: text.slice(0, 256),
			sideEffectPending: false,
			updatedAt: new Date().toISOString(),
		};

		if (text.startsWith("GOAL_DONE:")) {
			return {
				actionsDelta: 1,
				checkpoint,
				kind: "complete",
				summary: text.slice("GOAL_DONE:".length).trim() || text,
			};
		}
		if (text.startsWith("GOAL_ATTENTION:")) {
			return {
				actionsDelta: 1,
				checkpoint,
				kind: "needs_attention",
				reason: text.slice("GOAL_ATTENTION:".length).trim() || text,
				stagnantObservations: stagnantCount,
			};
		}
		if (text.startsWith("GOAL_WAIT:")) {
			return {
				actionsDelta: 1,
				checkpoint,
				kind: "wait",
				reason: text.slice("GOAL_WAIT:".length).trim() || "waiting_for_watcher",
				stage: "waiting",
				stagnantObservations: stagnantCount,
			};
		}
		if (text.startsWith("GOAL_CONTINUE:")) {
			return {
				actionsDelta: 1,
				checkpoint,
				kind: "continue",
				nextRunAfterMs: 500,
				stage: "operating",
				stagnantObservations: stagnantCount,
				summary: text.slice("GOAL_CONTINUE:".length).trim(),
			};
		}
		if (context.goal.stopPolicy.mode === "open_ended") {
			return {
				actionsDelta: 1,
				checkpoint,
				kind: "continue",
				nextRunAfterMs: 1_000,
				stage: "operating",
				stagnantObservations: stagnantCount,
				summary: text.slice(0, 256),
			};
		}
		return {
			actionsDelta: 1,
			checkpoint,
			kind: "complete",
			summary: text.slice(0, 512) || "completed",
		};
	}

	async onPause(goal: GoalRecord): Promise<void> {
		const devicePort = this.port();
		if (devicePort === undefined || goal.targetId === null) return;
		await devicePort.stopActionPolicy(goal.targetId, goal.activeExecutionId ?? undefined);
	}

	async onStop(goal: GoalRecord, emergency: boolean): Promise<void> {
		const devicePort = this.port();
		if (devicePort === undefined) return;
		if (emergency) {
			await devicePort.emergencyStop(goal.targetId ?? undefined);
			return;
		}
		if (goal.targetId !== null) {
			await devicePort.stopActionPolicy(goal.targetId, goal.activeExecutionId ?? undefined);
		}
	}
}
