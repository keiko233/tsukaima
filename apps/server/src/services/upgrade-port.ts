import type { RestartStatus, UpgradeCheck, UpgradeRecord } from "@tsukaima/contracts";
import type { UpgradeStartOptions, UpgradeStartResult } from "./upgrade-service.ts";

/**
 * What the lifecycle, RPC layer, and restart coordinator need from an upgrade strategy.
 * `UpgradeService` (git checkout inside the container) and `ImageUpgradeService` (published
 * image, applied by the external updater) both satisfy it; `TSUKAIMA_UPGRADE_MODE` picks one.
 */
export interface UpgradePort {
	check(input?: { readonly remote?: string }): Promise<UpgradeCheck>;
	failRestart(restartId: string, reason: string): Promise<void>;
	finalize(input?: {
		readonly requestedBy?: string;
		readonly upgradeId?: string;
	}): Promise<{ restart: RestartStatus; upgrade: UpgradeRecord }>;
	history(limit?: number): Promise<readonly UpgradeRecord[]>;
	recover(): Promise<void>;
	start(input?: UpgradeStartOptions): Promise<UpgradeStartResult>;
	status(): Promise<UpgradeRecord | null>;
}
