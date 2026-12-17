import { goalStepEventPayloadSchema, type DeviceObservationResult } from "@tsukaima/contracts";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import {
	GoalAdapterRegistry,
	type GoalAdapter,
	type GoalStepContext,
	type GoalStepOutcome,
} from "../src/services/goals/goal-adapter.ts";
import type { GoalCallerIdentity } from "../src/services/goals/goal-authorization.ts";
import { GoalNotifier } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner, type GoalModelTurnPort } from "../src/services/goals/goal-runner.ts";
import { GoalService } from "../src/services/goals/goal-service.ts";

export const admin: GoalCallerIdentity = {
	chatKind: "webui",
	isAdmin: true,
	platformId: "admin-auto-recovery",
	sessionId: "chat:parent-auto-recovery",
	userId: "user-admin-auto-recovery",
};

export type ScriptedStep = (
	context: GoalStepContext,
	call: number,
) => GoalStepOutcome | Promise<GoalStepOutcome>;

export class ScriptedGoalAdapter implements GoalAdapter {
	readonly kind = "scripted";
	calls = 0;
	private readonly steps: readonly ScriptedStep[];

	constructor(steps: readonly ScriptedStep[]) {
		this.steps = steps;
	}

	async executeStep(context: GoalStepContext): Promise<GoalStepOutcome> {
		this.calls += 1;
		const step = this.steps[Math.min(this.calls - 1, this.steps.length - 1)];
		if (step === undefined) throw new Error("scripted_adapter_has_no_steps");
		return step(context, this.calls);
	}
}

export async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(5);
	}
	throw new Error("Timed out waiting for condition");
}

export function makeObservation(
	frameData: string | undefined,
	reason?: string,
): DeviceObservationResult {
	return {
		activeApp: { packageName: "com.example.game", title: "Demo Game" },
		capturedAtMs: 1_700_000_000_000,
		compactTree: "btn#1 Play",
		...(frameData === undefined
			? { frameUnavailableReason: reason ?? "waydroid_screencap_timeout" }
			: {
					frame: {
						base64Data: frameData,
						height: 720,
						mimeType: "image/jpeg" as const,
						width: 1_280,
					},
				}),
		resolution: { height: 720, width: 1_280 },
		targetId: "android:demo-device",
	};
}

export function createHarness(
	db: TsukaimaDatabase,
	options: {
		readonly adapter: GoalAdapter;
		readonly modelPort?: GoalModelTurnPort | undefined;
		readonly now?: (() => number) | undefined;
		readonly random?: (() => number) | undefined;
		readonly stepMaxMs?: number | undefined;
		readonly stepTimeoutMs?: number | undefined;
		readonly activeCapabilities?: (() => ReadonlySet<string>) | undefined;
		readonly audit?: ((entry: AuditEntry) => void) | undefined;
	},
) {
	const repo = new GoalRepository(() => db);
	const adapters = new GoalAdapterRegistry();
	adapters.register(options.adapter);
	const notifications: string[] = [];
	const audits: AuditEntry[] = [];
	const notifier = new GoalNotifier({
		port: {
			async notifyParent(input) {
				notifications.push(input.message);
			},
		},
		repo,
	});
	const runner = new GoalRunner({
		adapters,
		audit: (entry) => {
			audits.push(entry);
			options.audit?.(entry);
		},
		...(options.activeCapabilities === undefined
			? {}
			: { activeCapabilities: options.activeCapabilities }),
		heartbeatIntervalMs: 15,
		modelPort: options.modelPort ?? {
			async runGoalTurn() {
				throw new Error("unexpected_model_turn");
			},
		},
		notifier,
		...(options.now === undefined ? {} : { now: options.now }),
		...(options.random === undefined ? {} : { random: options.random }),
		repo,
		...(options.stepMaxMs === undefined ? {} : { stepMaxMs: options.stepMaxMs }),
		...(options.stepTimeoutMs === undefined ? {} : { stepTimeoutMs: options.stepTimeoutMs }),
	});
	const service = new GoalService({
		...(options.activeCapabilities === undefined
			? {}
			: { activeCapabilities: options.activeCapabilities }),
		adapters,
		notifier,
		repo,
		runner,
	});
	return { adapters, audits, notifications, notifier, repo, runner, service };
}

export function recoveryStepPayloads(service: GoalService, goalId: string) {
	return service
		.listStepEvents(admin, goalId, 100)
		.map((event) => goalStepEventPayloadSchema.parse(event.payload))
		.filter((payload) => payload.recovery !== undefined);
}

export async function withTestDb<T>(fn: (db: TsukaimaDatabase) => Promise<T>): Promise<T> {
	const db = await openDomainDatabase(":memory:");
	migrateDomainDatabase(db);
	try {
		const now = new Date().toISOString();
		db.insert(chatObjects)
			.values({
				createdAt: now,
				id: "chat-auto-parent",
				kind: "webui",
				platformConversationId: "parent-auto-recovery",
				status: "active",
				title: "Parent Auto Recovery",
				updatedAt: now,
			})
			.run();
		db.insert(conversations)
			.values({
				chatObjectId: "chat-auto-parent",
				createdAt: now,
				durableConversationId: "chat:parent-auto-recovery",
				id: "chat:parent-auto-recovery",
				isReceiving: 1,
				kind: "webui",
				platformConversationId: "parent-auto-recovery",
				status: "active",
				title: "Parent Auto Recovery",
				updatedAt: now,
			})
			.run();
		return await fn(db);
	} finally {
		db.$client.close();
	}
}
