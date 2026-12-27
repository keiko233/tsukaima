import type { ConversationGatePort, ModelPort } from "@tsukaima/core";
import type { TsukaimaPlugin } from "@tsukaima/sdk";
import type { BackupDrillRunResult } from "../services/backup-drill-scheduler.ts";
import type { DependencyInstaller } from "../services/dependency-installer.ts";
import type { ReplyAsQuoteMode } from "../services/reply-dispatcher.ts";
import type { Logger } from "../logging.ts";

/**
 * Minimum spacing between logged failures for one channel stage and conversation. Detached
 * inbound handlers can fail on every event, so the log needs a floor that still surfaces a
 * breakage immediately.
 */
export const INBOUND_FAILURE_LOG_INTERVAL_MS = 60_000;

/**
 * Submission request prefix for the parent-chat turn that reports a finished workspace or
 * sandbox. The lifecycle registers the verified caller principal under this key so the
 * completion turn can act on the workspace without ambient admin escalation.
 */
export const WORKSPACE_COMPLETION_REQUEST_PREFIX = "workspace-completion:";

export interface WorkspaceCompletionPrincipal {
	readonly forceAdmin: boolean;
	readonly senderId: string;
}

export interface TurnSenderBinding {
	readonly sender: string | null;
	readonly scheduled: boolean;
	readonly taskWakeup?: boolean;
	readonly workspaceCompletionAdmin?: boolean;
	readonly mixedSteerTainted?: boolean;
}

export interface LifecycleOptions {
	/** Optional scheduled backup/restore drill override; disabled unless configured. */
	readonly backupDrill?:
		| {
				readonly intervalMs?: number;
				readonly root?: string;
				readonly run?: () => Promise<BackupDrillRunResult>;
		  }
		| undefined;
	/** Process environment, used for plugin `configEnv` fallbacks. */
	readonly env?: Record<string, string | undefined>;
	/** Optional dependency installer override (used in tests). */
	readonly dependencyInstaller?: DependencyInstaller | undefined;
	/** Optional runtime update preparation override (used in tests). */
	readonly updatePreparer?:
		| {
				prepare(options?: { readonly signal?: AbortSignal | undefined }): Promise<void>;
		  }
		| undefined;
	readonly logger?: Logger;
	/** Test or embedding override for the model catalog and provider. */
	readonly model?: ModelPort | undefined;
	/** Optional pre-model conversation gate override (tests or custom classifier endpoints). */
	readonly conversationGate?: ConversationGatePort | undefined;
	/** Opaque host bindings consumed by built-in plugins in tests or embedders. */
	readonly pluginBindings?: ReadonlyMap<string, unknown>;
	/** Overrides the built-in plugin set (tests and future plugin sources). */
	readonly plugins?: readonly TsukaimaPlugin[];
	/** Reply chunking, quote behavior, delivery reconciliation, and answer recovery timing. */
	readonly reply?: {
		readonly progressNoticeMs?: number;
		readonly pendingGraceMs?: number;
		readonly reconcileIntervalMs?: number;
		readonly reconcileLookbackMs?: number;
		readonly replyAsQuote?: ReplyAsQuoteMode | boolean;
		readonly splitMaxChars?: number;
	};
}

export interface LifecycleState {
	readonly state: "starting" | "degraded" | "ready" | "maintenance" | "failed";
	readonly stage: string;
	readonly startedAtMs: number;
	readonly reason?: string;
}
