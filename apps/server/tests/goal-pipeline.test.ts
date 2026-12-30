import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	goalPipelineSpecSchema,
	type GoalPipelineSpec,
	type GoalRecord,
} from "@tsukaima/contracts";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
} from "@tsukaima/db";
import { GoalAdapterRegistry } from "../src/services/goals/goal-adapter.ts";
import type { GoalCallerIdentity } from "../src/services/goals/goal-authorization.ts";
import { GoalNotifier } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner, type GoalModelTurnPort } from "../src/services/goals/goal-runner.ts";
import { GoalService, GoalServiceError } from "../src/services/goals/goal-service.ts";
import {
	PipelineGoalAdapter,
	type GoalPipelineToolPort,
} from "../src/services/goals/pipeline/pipeline-adapter.ts";
import {
	evaluatePipelineCondition,
	getPipelinePath,
	mapPipelinePathPrefix,
	parseApprovalDecision,
	renderPipelineTemplate,
} from "../src/services/goals/pipeline/pipeline-expressions.ts";

const webuiAdmin: GoalCallerIdentity = {
	chatKind: "webui",
	isAdmin: true,
	isSystem: false,
	platformId: "admin-1",
	sessionId: "chat:parent-pipe-1",
	userId: "user-admin-1",
};

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { force: true, recursive: true });
	}
});

async function createSeededDb() {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goal-pipeline-"));
	tempDirs.push(dir);
	const db = await openDomainDatabase(join(dir, "domain.sqlite"));
	await migrateDomainDatabase(db);
	const now = new Date().toISOString();
	db.insert(chatObjects)
		.values({
			createdAt: now,
			id: "chat-obj-pipe-1",
			kind: "webui",
			platformConversationId: "parent-pipe-1",
			status: "active",
			title: "Parent Pipe Chat",
			updatedAt: now,
		})
		.run();
	db.insert(conversations)
		.values({
			chatObjectId: "chat-obj-pipe-1",
			createdAt: now,
			durableConversationId: "chat:parent-pipe-1",
			id: "chat:parent-pipe-1",
			isReceiving: 1,
			kind: "webui",
			platformConversationId: "parent-pipe-1",
			status: "active",
			title: "Parent Pipe Chat",
			updatedAt: now,
		})
		.run();
	return db;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(15);
	}
	throw new Error("Timed out waiting for condition");
}

function buildPipelineRuntime(
	db: Awaited<ReturnType<typeof createSeededDb>>,
	toolPort: GoalPipelineToolPort,
	modelPort: GoalModelTurnPort,
) {
	const repo = new GoalRepository(() => db);
	const adapters = new GoalAdapterRegistry();
	adapters.register(new PipelineGoalAdapter({ toolPort }));
	const notifier = new GoalNotifier({
		port: {
			async notifyParent() {
				// No-op for unit runtime.
			},
		},
		repo,
	});
	const runner = new GoalRunner({ adapters, modelPort, notifier, repo });
	const service = new GoalService({ adapters, notifier, repo, runner });
	return { repo, service };
}

describe("pipeline expressions and validation", () => {
	test("blocks prototype traversal, maps exact prefixes, and preserves typed placeholders", () => {
		const scope = {
			inputs: { duration: 8, src: "/container/out/clip.mp4" },
			steps: { s1: { output: { ok: true } } },
			vars: { tag: "v1" },
		};
		expect(getPipelinePath(scope, "__proto__.polluted")).toBeUndefined();
		expect(getPipelinePath(scope, "constructor.prototype")).toBeUndefined();
		expect(renderPipelineTemplate("{{inputs.duration}}", scope)).toBe(8);
		expect(renderPipelineTemplate("clip-{{vars.tag}}.mp4", scope)).toBe("clip-v1.mp4");
		expect(
			mapPipelinePathPrefix("/container/out/clip.mp4", [
				{ from: "/container/out/", name: "media", to: "/host/out/" },
			]),
		).toBe("/host/out/clip.mp4");
		expect(
			mapPipelinePathPrefix(
				"/host/out/clip.mp4",
				[{ from: "/container/out/", name: "media", to: "/host/out/" }],
				{ direction: "reverse", mappingName: "media" },
			),
		).toBe("/container/out/clip.mp4");
		expect(evaluatePipelineCondition({ gt: 5, path: "inputs.duration" }, scope)).toBe(true);
		expect(parseApprovalDecision("[steer] approve looks good").decision).toBe("approved");
		expect(parseApprovalDecision('[steer] {"approved":false,"feedback":"fix subs"}')).toEqual({
			decision: "rejected",
			feedback: "fix subs",
		});
		expect(parseApprovalDecision("[steer] maybe later").decision).toBe("unclear");
	});

	test("rejects duplicate node ids and dangling target edges", () => {
		expect(
			goalPipelineSpecSchema.safeParse({
				nodes: [
					{ id: "a", next: "missing", tool: "mcp.demo.run", type: "tool" },
					{ id: "a", tool: "mcp.demo.run", type: "tool" },
				],
			}).success,
		).toBe(false);
	});
});

describe("PipelineGoalAdapter runtime", () => {
	test("runs transform -> tool -> poll -> approval -> llm(json) -> branch with only one LLM turn", async () => {
		const db = await createSeededDb();
		try {
			const invokedTools: Array<{ args: Record<string, unknown>; toolName: string }> = [];
			let pollCount = 0;
			let llmCalls = 0;
			const spec: GoalPipelineSpec = goalPipelineSpecSchema.parse({
				inputs: { duration: 6, sourcePath: "/container/out/raw.mp4" },
				pathMappings: [{ from: "/container/out/", name: "media", to: "/host/out/" }],
				nodes: [
					{
						id: "map_src",
						next: "submit",
						operations: [
							{
								direction: "forward",
								from: "inputs.sourcePath",
								kind: "map_path",
								mappingName: "media",
								target: "hostSource",
							},
						],
						type: "transform",
					},
					{
						args: { duration: "{{inputs.duration}}", source: "{{vars.hostSource}}" },
						assign: { jobId: "jobId" },
						id: "submit",
						next: "wait_job",
						tool: "mcp.synthetic.submit",
						type: "tool",
					},
					{
						args: { jobId: "{{vars.jobId}}" },
						id: "wait_job",
						intervalMs: 25,
						maxAttempts: 5,
						next: "gate",
						tool: "mcp.synthetic.check",
						type: "poll",
						until: { equals: "ready", path: "status" },
					},
					{
						id: "gate",
						next: "qc",
						onReject: "rejected_end",
						prompt: "Approve job {{vars.jobId}}?",
						type: "approval",
					},
					{
						expectJson: true,
						id: "qc",
						next: "check_qc",
						prompt: "Inspect output for {{vars.jobId}}",
						type: "llm",
					},
					{
						condition: { equals: true, path: "steps.qc.output.passed" },
						id: "check_qc",
						onFalse: "rejected_end",
						onTrue: "deliver",
						type: "branch",
					},
					{
						args: { jobId: "{{vars.jobId}}" },
						id: "deliver",
						tool: "mcp.synthetic.deliver",
						type: "tool",
					},
					{
						args: { reason: "rejected" },
						id: "rejected_end",
						tool: "mcp.synthetic.cancel",
						type: "tool",
					},
				],
			});

			const { service } = buildPipelineRuntime(
				db,
				{
					async invokeTool({ args, toolName }) {
						invokedTools.push({ args, toolName });
						if (toolName === "mcp.synthetic.submit") {
							return { ok: true, output: { jobId: "job-42" } };
						}
						if (toolName === "mcp.synthetic.check") {
							pollCount += 1;
							return { ok: true, output: { status: pollCount >= 2 ? "ready" : "pending" } };
						}
						return { ok: true, output: { ok: true } };
					},
				},
				{
					async runGoalTurn() {
						llmCalls += 1;
						return { text: '```json\n{"passed":true}\n```' };
					},
				},
			);

			const started = await service.startGoal(webuiAdmin, {
				adapterKind: "pipeline",
				objective: "Synthetic media pipeline",
				pipeline: spec,
			});

			await waitFor(() => service.getGoal(webuiAdmin, started.goalId).status === "needs_attention");
			expect(pollCount).toBe(2);
			expect(llmCalls).toBe(0);
			expect(service.getGoal(webuiAdmin, started.goalId).failureReason).toBe("Approve job job-42?");

			await service.sendToGoal(webuiAdmin, {
				goalId: started.goalId,
				message: "maybe",
				mode: "steer",
			});
			await waitFor(() =>
				(service.getGoal(webuiAdmin, started.goalId).failureReason ?? "").includes(
					"approve/reject",
				),
			);

			await service.sendToGoal(webuiAdmin, {
				goalId: started.goalId,
				message: "approve",
				mode: "steer",
			});
			await waitFor(() => service.getGoal(webuiAdmin, started.goalId).status === "completed");

			const finished: GoalRecord = service.getGoal(webuiAdmin, started.goalId);
			expect(llmCalls).toBe(1);
			expect(invokedTools[0]).toEqual({
				args: { duration: 6, source: "/host/out/raw.mp4" },
				toolName: "mcp.synthetic.submit",
			});
			expect(invokedTools.at(-1)?.toolName).toBe("mcp.synthetic.deliver");
			expect(finished.checkpoint.pipeline?.state.status).toBe("completed");
			expect(finished.checkpoint.pipeline?.state.lastDecision).toBe("approved");

			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("retries failed tool deterministically and routes to onError when exhausted", async () => {
		const db = await createSeededDb();
		try {
			let attempts = 0;
			let fallbackCalled = false;
			const spec = goalPipelineSpecSchema.parse({
				nodes: [
					{
						id: "flaky",
						onError: "recover",
						retry: { backoffFactor: 1, backoffMs: 20, maxAttempts: 2, maxBackoffMs: 20 },
						tool: "mcp.synthetic.flaky",
						type: "tool",
					},
					{
						args: { err: "{{vars.lastError}}" },
						id: "recover",
						tool: "mcp.synthetic.recover",
						type: "tool",
					},
				],
			});
			const { service } = buildPipelineRuntime(
				db,
				{
					async invokeTool({ toolName }) {
						if (toolName === "mcp.synthetic.flaky") {
							attempts += 1;
							return { error: "upstream_503", ok: false, output: undefined };
						}
						fallbackCalled = true;
						return { ok: true, output: { recovered: true } };
					},
				},
				{
					async runGoalTurn() {
						throw new Error("llm_must_not_run");
					},
				},
			);
			const started = await service.startGoal(webuiAdmin, {
				adapterKind: "pipeline",
				objective: "Retry then recover",
				pipeline: spec,
			});
			await waitFor(() => service.getGoal(webuiAdmin, started.goalId).status === "completed");
			expect(attempts).toBe(2);
			expect(fallbackCalled).toBe(true);
			expect(
				service.getGoal(webuiAdmin, started.goalId).checkpoint.pipeline?.state.vars.lastError,
			).toBe("upstream_503");
			await service.stop();
		} finally {
			db.$client.close();
		}
	});

	test("enforces maxNodeTransitions on cycles and validates pipeline presence by adapterKind", async () => {
		const db = await createSeededDb();
		try {
			const { service } = buildPipelineRuntime(
				db,
				{
					async invokeTool() {
						return { ok: true, output: {} };
					},
				},
				{
					async runGoalTurn() {
						return { text: "unused" };
					},
				},
			);
			await expect(
				service.startGoal(webuiAdmin, {
					adapterKind: "pipeline",
					objective: "Missing spec",
				}),
			).rejects.toBeInstanceOf(GoalServiceError);

			const loopSpec = goalPipelineSpecSchema.parse({
				maxNodeTransitions: 3,
				nodes: [
					{
						id: "n1",
						next: "n2",
						operations: [{ kind: "set", target: "x", value: 1 }],
						type: "transform",
					},
					{
						id: "n2",
						next: "n1",
						operations: [{ kind: "set", target: "x", value: 2 }],
						type: "transform",
					},
				],
			});
			const started = await service.startGoal(webuiAdmin, {
				adapterKind: "pipeline",
				objective: "Cycle guard test",
				pipeline: loopSpec,
			});
			await waitFor(() => service.getGoal(webuiAdmin, started.goalId).status === "failed");
			expect(service.getGoal(webuiAdmin, started.goalId).failureReason).toContain(
				"pipeline_max_transitions_exceeded:3",
			);
			await service.stop();
		} finally {
			db.$client.close();
		}
	});
});
