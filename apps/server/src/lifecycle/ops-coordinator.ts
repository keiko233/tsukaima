import { join } from "node:path";
import {
	DomainCodingStore,
	reconcileRestartDeployment,
	type DeploymentApplicationVerification,
	type DeploymentIdentity,
	type DeploymentProposal,
	type DeploymentRecord,
} from "@tsukaima/coding";
import type { TanStackConversationHost } from "@tsukaima/core";
import { runBackupDrill as executeBackupDrill, type BackupDrillReport } from "@tsukaima/migration";
import type { Logger } from "../logging.ts";
import type { BackupDrillScheduler } from "../services/backup-drill-scheduler.ts";
import type { PromptHookService } from "../services/prompt-hooks.ts";
import type { ReplyDispatcher } from "../services/reply-dispatcher.ts";
import type { RestartMode, RestartStatus } from "@tsukaima/contracts";
import type {
	RestartCoordinator,
	RestartIntent,
	RestartSettlementOutcome,
} from "../services/restart-coordinator.ts";
import type { ScheduleService } from "../services/schedule-service.ts";
import type { SessionMessagingService } from "../services/session-messaging.ts";
import type { UpgradeService } from "../services/upgrade-service.ts";

/**
 * Report the exact artifact this process runs.
 *
 * Without both `TSUKAIMA_COMMIT` and `TSUKAIMA_PATCH_SHA256`, reconciliation fails closed so a
 * source checkout or restarted stale image never falsely settles a deployment as applied.
 */
export function runningDeploymentIdentity(): DeploymentIdentity | undefined {
	const revision = (process.env.TSUKAIMA_COMMIT ?? "").trim();
	const diffChecksum = (process.env.TSUKAIMA_PATCH_SHA256 ?? "").trim().toLowerCase();
	if (revision.length === 0 || diffChecksum.length === 0) return undefined;
	return { diffChecksum, revision };
}

export function verifyDeploymentApplication(input: {
	readonly deployment: DeploymentRecord;
	readonly proposal: DeploymentProposal | null;
	readonly rollback: boolean;
}): DeploymentApplicationVerification {
	const identity = runningDeploymentIdentity();
	if (identity === undefined) {
		return {
			detail:
				"running process reports no image revision and approved-patch checksum; the applied artifact cannot be verified",
			verified: false,
		};
	}
	const expected = input.deployment.appliedIdentity;
	if (expected === null) {
		return {
			detail: "deployment has no recorded artifact identity; the approved patch cannot be verified",
			identity,
			verified: false,
		};
	}
	return {
		detail: `running artifact ${identity.revision} (patch ${identity.diffChecksum})`,
		identity,
		verified: true,
	};
}

export async function reconcileLifecycleRestartSettlement(input: {
	readonly codingStore: DomainCodingStore;
	readonly intent: RestartIntent;
	readonly outcome: RestartSettlementOutcome;
	readonly runtimeLog: Logger;
	readonly upgrades: UpgradeService | undefined;
}): Promise<void> {
	const deploymentId = input.intent.metadata.deploymentId;
	if (typeof deploymentId === "string" && deploymentId.length > 0) {
		const result = await reconcileRestartDeployment(input.codingStore, {
			atMs: Date.now(),
			deploymentId,
			outcome: input.outcome,
			verify: (verificationInput) => verifyDeploymentApplication(verificationInput),
		});
		input.runtimeLog.info("restart settlement reconciled", {
			deploymentId,
			outcome: input.outcome,
			proposalId: result?.proposal?.id,
			restartId: input.intent.id,
			status: result?.deployment.status ?? "missing",
			updated: result?.updated ?? false,
		});
	}
	if (input.outcome === "interrupted") {
		await input.upgrades?.failRestart(input.intent.id, input.intent.reason);
	}
}

export async function executeLifecycleBackupDrill(input: {
	readonly backupDrillRoot?: string | undefined;
	readonly dataDir: string;
	readonly runId?: string | undefined;
}): Promise<BackupDrillReport> {
	return executeBackupDrill({
		dataDir: input.dataDir,
		mediaDir: join(input.dataDir, "blobs"),
		...(input.runId === undefined ? {} : { runId: input.runId }),
		...(input.backupDrillRoot === undefined ? {} : { root: input.backupDrillRoot }),
	});
}

export async function reconcileStartupDeliveriesAndRuns(input: {
	readonly backupDrills: BackupDrillScheduler;
	readonly beforeReadyCallback: (() => Promise<void>) | undefined;
	readonly conversationHost: TanStackConversationHost | undefined;
	readonly replyDispatcher: ReplyDispatcher;
	readonly runtimeLog: Logger;
}): Promise<void> {
	if (input.conversationHost !== undefined) {
		try {
			await input.conversationHost.resumePendingRuns();
		} catch (error) {
			input.runtimeLog.warn("startup pending-run resume failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	try {
		await input.replyDispatcher.reconcilePendingDeliveries();
	} catch (error) {
		input.runtimeLog.warn("startup pending-delivery reconciliation failed", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	try {
		await input.replyDispatcher.recoverUndispatchedAnswers();
	} catch (error) {
		input.runtimeLog.warn("startup answer recovery failed", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	input.replyDispatcher.startPendingReconciliation();
	input.backupDrills.start();
	if (input.beforeReadyCallback !== undefined) {
		await input.beforeReadyCallback();
	}
}

export async function startPostReadyBackgroundRunners(input: {
	readonly promptHooks: PromptHookService;
	readonly runtimeLog: Logger;
	readonly schedules: ScheduleService;
	readonly sessionMessaging: SessionMessagingService;
}): Promise<void> {
	try {
		await input.schedules.recover();
		input.schedules.start();
	} catch (error) {
		input.runtimeLog.warn("schedule runner startup failed", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	try {
		const dispatch = (hook: Parameters<SessionMessagingService["dispatchResumeHook"]>[0]) =>
			input.sessionMessaging.dispatchResumeHook(hook);
		const resumed = await input.promptHooks.dispatchStartupResumes(dispatch);
		const armed = await input.promptHooks.resumeTimers(dispatch);
		if (resumed > 0 || armed > 0) {
			input.runtimeLog.info("restored reserved work", { armed, resumed });
		}
	} catch (error) {
		input.runtimeLog.warn("failed to restore reserved work", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

export async function scheduleLifecycleRestart(
	coordinator: RestartCoordinator,
	input: {
		readonly delaySeconds?: number;
		readonly mode?: RestartMode;
		readonly reason?: string;
		readonly requestedBy?: string;
	} = {},
): Promise<RestartStatus> {
	return coordinator.schedule({
		...(input.delaySeconds === undefined
			? {}
			: { delayMs: Math.max(1, input.delaySeconds) * 1_000 }),
		...(input.mode === undefined ? {} : { mode: input.mode }),
		...(input.reason === undefined ? {} : { reason: input.reason }),
		...(input.requestedBy === undefined ? {} : { requestedBy: input.requestedBy }),
	});
}
