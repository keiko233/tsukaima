import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { IterationTask, IterationTaskPatch } from "@tsukaima/coding";
import { GitCli } from "@tsukaima/coding";
import type {
	MessageDeliveryMode,
	ThinkingLevel,
	WorkspaceKind,
	WorkspaceListProposal,
	WorkspaceDetail,
	WorkspaceProposalSummary,
	WorkspaceSummary,
	WorkspaceTaskStatus,
	WorkspaceTodo,
} from "@tsukaima/contracts";
import type { ConversationHostLike } from "@tsukaima/core";
import {
	chatObjects,
	codingProposals,
	codingTasks,
	conversationRuns,
	conversations,
	messages,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import type { ConversationPolicyService } from "./conversation-policy.ts";
import type { SessionMessagingService } from "./session-messaging.ts";
import type { WorkspaceReferenceService } from "./workspace-references.ts";
import type { WorkspaceTodoService } from "./workspace-todos.ts";
import {
	collectSandboxOutputs,
	describeStagedInputs,
	durableConversationIdOf,
	stageSandboxInputs,
	type SandboxOutputFile,
	type SandboxStagedInput,
} from "./sandbox-files.ts";
import type { MediaService } from "./media-service.ts";
import { inspectWorkspaceGit } from "./workspace-git.ts";
import { WorkspaceProposalError, resolveTargetBranch } from "./workspace-proposal-git.ts";
import { latestProposalsByTaskIds } from "./workspace-proposals.ts";
import {
	SANDBOX_MAX_ACTIVE_PER_PARENT,
	normalizeTags,
	parseTags,
	titleFromGoal,
	type CreateWorkspaceResult,
	type SandboxRequester,
	type WorkspaceModelSelection,
} from "./workspace-types.ts";

const WORKSPACE_CAPABILITIES = ["coding"];
const SANDBOX_CAPABILITIES = ["sandbox"];
const MAINTENANCE_CAPABILITIES = ["maintenance"];
const DEFAULT_WORKSPACE_TITLE = "New workspace";

/** Governed proposal/deployment statuses owned by UpgradeService and deployment reconciliation. */
const PROTECTED_GOVERNED_STATUSES = new Set<WorkspaceTaskStatus>([
	"awaiting_approval",
	"approved",
	"deploying",
]);

/** Terminal task statuses that no longer consume active workspace/sandbox capacity. */

export interface WorkspaceTaskStorePort {
	getTask(id: string): Promise<IterationTask | null>;
	updateTask(id: string, patch: IterationTaskPatch): Promise<IterationTask>;
}

export interface WorkspaceStatusChangedEvent {
	readonly sessionId: string;
	readonly taskId: string | null;
	readonly taskStatus: WorkspaceTaskStatus | null;
}

export interface WorkspaceServiceOptions {
	readonly applyToolPolicy?: (sessionId: string, durableConversationId: string) => Promise<void>;
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly coding?: WorkspaceTaskStorePort;
	readonly createTask: (input: {
		readonly baseRef: string;
		readonly goal: string;
		readonly sandbox?: boolean;
		readonly sourceConversationId: string;
	}) => Promise<string>;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly dataDir: string;
	readonly host: () => ConversationHostLike | undefined;
	readonly isRunning?: (sessionId: string) => boolean;
	readonly logger: Logger;
	readonly messaging: SessionMessagingService;
	readonly media: MediaService;
	readonly onStatusChanged?: (event: WorkspaceStatusChangedEvent) => void;
	readonly policy: ConversationPolicyService;
	readonly references: WorkspaceReferenceService;
	readonly repositoryRoot: string;
	/**
	 * Optional workspace-aware model reference resolver. Falls back to `host.resolveModelRef`
	 * when omitted; allows resolving non-chat providers such as pure-media ACP profiles.
	 */
	readonly resolveModelRef?: (
		ref: WorkspaceModelSelection,
	) =>
		| Promise<{ readonly modelId: string; readonly providerId: string } | undefined>
		| { readonly modelId: string; readonly providerId: string }
		| undefined;
	readonly todos: WorkspaceTodoService;
}

export interface CreateWorkspaceInput {
	readonly baseRef?: string;
	readonly goal?: string;
	readonly model?: WorkspaceModelSelection;
	readonly parentSessionId?: string;
	readonly requestedBy?: string;
	readonly tags?: readonly string[];
	readonly thinking?: ThinkingLevel;
	readonly workspaceKind?: WorkspaceKind;
}

/** A workspace model may omit the provider (active default) or omit modelId when provider is given. */
export type { CreateWorkspaceResult, SandboxRequester, WorkspaceModelSelection };

export interface StartWorkspaceTaskInput {
	readonly goal: string;
	readonly references?: readonly {
		readonly messageId?: string | undefined;
		readonly sessionId: string;
	}[];
}

type WorkspaceRow = typeof workspaceSessions.$inferSelect;
type ChatRow = typeof chatObjects.$inferSelect;
type ConversationRow = typeof conversations.$inferSelect;

/**
 * Owns workspace sessions and their coding-task metadata.
 *
 * A workspace starts as a draft: it has a durable conversation and policy but no coding task and
 * no model turn. The first user message atomically starts the task, derives its title and tags,
 * and injects the workspace brief into that same turn.
 */
export class WorkspaceService {
	readonly #applyToolPolicy: WorkspaceServiceOptions["applyToolPolicy"];
	readonly #audit: WorkspaceServiceOptions["audit"];
	readonly #coding: WorkspaceServiceOptions["coding"];
	readonly #createTask: WorkspaceServiceOptions["createTask"];
	readonly #database: WorkspaceServiceOptions["database"];
	readonly #dataDir: string;
	readonly #host: WorkspaceServiceOptions["host"];
	readonly #isRunning: WorkspaceServiceOptions["isRunning"];
	readonly #logger: Logger;
	readonly #media: MediaService;
	readonly #messaging: SessionMessagingService;
	readonly #onStatusChanged: WorkspaceServiceOptions["onStatusChanged"];
	readonly #policy: ConversationPolicyService;
	readonly #references: WorkspaceReferenceService;
	readonly #repositoryRoot: string;
	readonly #resolveModelRef: WorkspaceServiceOptions["resolveModelRef"];
	readonly #todos: WorkspaceTodoService;
	readonly #starting = new Map<string, Promise<string>>();

	constructor(options: WorkspaceServiceOptions) {
		this.#applyToolPolicy = options.applyToolPolicy;
		this.#audit = options.audit;
		this.#coding = options.coding;
		this.#createTask = options.createTask;
		this.#database = options.database;
		this.#dataDir = options.dataDir;
		this.#host = options.host;
		this.#isRunning = options.isRunning;
		this.#logger = options.logger.child("tsukaima::server::workspace");
		this.#media = options.media;
		this.#messaging = options.messaging;
		this.#onStatusChanged = options.onStatusChanged;
		this.#policy = options.policy;
		this.#references = options.references;
		this.#repositoryRoot = options.repositoryRoot;
		this.#resolveModelRef = options.resolveModelRef;
		this.#todos = options.todos;
	}

	#db(): TsukaimaDatabase {
		const database = this.#database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}

	#hostRequired(): ConversationHostLike {
		const host = this.#host();
		if (host === undefined) throw new Error("Conversation host is not ready");
		return host;
	}

	async create(
		input: CreateWorkspaceInput,
		options: { readonly start?: boolean } = {},
	): Promise<CreateWorkspaceResult> {
		const database = this.#db();
		const host = this.#hostRequired();
		const workspaceKind = input.workspaceKind ?? "coding";
		const goal = input.goal?.trim() || undefined;
		// Workspaces are the full-authority coding surface: there is no graded mode to select.
		const mode = "maintenance";
		const baseRef = input.baseRef?.trim() || "HEAD";
		const requestedBy = input.requestedBy ?? "webui-admin";
		const tags = normalizeTags(input.tags);
		const ownerUserId =
			workspaceKind === "sandbox" && requestedBy.startsWith("im:")
				? requestedBy.slice("im:".length)
				: workspaceKind === "coding" && requestedBy.startsWith("im-admin:")
					? requestedBy.slice("im-admin:".length)
					: undefined;
		const sandboxPath =
			workspaceKind === "sandbox"
				? join(this.#dataDir, "sandbox-workspaces", randomUUID())
				: undefined;
		const model =
			input.model === undefined
				? undefined
				: this.#resolveModelRef !== undefined
					? await this.#resolveModelRef(input.model)
					: input.model.modelId !== undefined
						? host.resolveModelRef({
								modelId: input.model.modelId,
								...(input.model.providerId === undefined
									? {}
									: { providerId: input.model.providerId }),
							})
						: undefined;
		if (input.model !== undefined && model === undefined) {
			throw new Error(
				`Model ${input.model.modelId ?? "(default)"} is not available${
					input.model.providerId === undefined ? "" : ` on provider ${input.model.providerId}`
				}`,
			);
		}
		let parentSessionId = input.parentSessionId;
		if (parentSessionId !== undefined) {
			const [parent] = await database
				.select({ id: conversations.id })
				.from(conversations)
				.where(eq(conversations.id, parentSessionId))
				.limit(1);
			if (parent === undefined) throw new Error("Parent session not found");
		} else {
			parentSessionId = undefined;
		}

		const chatId = randomUUID();
		const sessionId = randomUUID();
		const durableConversationId = await host.createConversation();
		const nowMs = Date.now();
		const now = new Date(nowMs).toISOString();
		const title = goal === undefined ? DEFAULT_WORKSPACE_TITLE : titleFromGoal(goal);
		await database.transaction((tx) => {
			tx.insert(chatObjects)
				.values({
					createdAt: now,
					id: chatId,
					kind: "workspace",
					title,
					updatedAt: now,
				})
				.run();
			tx.insert(conversations)
				.values({
					chatObjectId: chatId,
					createdAt: now,
					durableConversationId,
					id: sessionId,
					isReceiving: 1,
					kind: "workspace",
					title,
					updatedAt: now,
				})
				.run();
			tx.insert(workspaceSessions)
				.values({
					baseRef,
					chatObjectId: chatId,
					createdAtMs: nowMs,
					goal: goal ?? null,
					id: sessionId,
					mode,
					parentSessionId: parentSessionId ?? null,
					repositoryRoot: this.#repositoryRoot,
					...(sandboxPath === undefined ? {} : { sandboxPath }),
					tagsJson: JSON.stringify(tags),
					taskId: null,
					updatedAtMs: nowMs,
					workspaceKind,
					...(ownerUserId === undefined ? {} : { ownerUserId }),
				})
				.run();
		});
		if (sandboxPath !== undefined) {
			await mkdir(join(sandboxPath, "inputs"), { recursive: true });
			await mkdir(join(sandboxPath, "output"), { recursive: true });
		}
		await this.#policy.update({
			conversationId: sessionId,
			policy: {
				capabilities:
					workspaceKind === "sandbox"
						? SANDBOX_CAPABILITIES
						: workspaceKind === "maintenance"
							? MAINTENANCE_CAPABILITIES
							: WORKSPACE_CAPABILITIES,
				...(model === undefined ? {} : { model }),
				...(input.thinking === undefined ? {} : { thinking: input.thinking }),
			},
			scope: "conversation",
		});
		await this.#applyToolPolicy?.(sessionId, durableConversationId);
		await this.#audit?.({
			action: "workspace.create",
			actorId: requestedBy,
			actorKind: "user",
			payload: {
				baseRef,
				goal: goal ?? null,
				model: model ?? null,
				mode,
				parentSessionId: parentSessionId ?? null,
				sessionId,
				tags,
				taskId: null,
				workspaceKind,
			},
			result: "ok",
			targetId: sessionId,
			targetKind: "workspace",
		});
		this.#logger.info("workspace created", {
			baseRef,
			chatId,
			mode,
			sessionId,
			taskId: null,
		});
		// Maintenance workspaces are internal service/DB surfaces: they have no coding task and
		// no worktree, so the first goal is delivered by the caller's own send/dispatch path.
		if (goal !== undefined && options.start !== false && workspaceKind !== "maintenance") {
			const taskId = await this.startTask(sessionId, { goal });
			return { chatId, sessionId, taskId, workspaceKind };
		}
		return { chatId, sessionId, taskId: null, workspaceKind };
	}

	/**
	 * Start the coding task for a draft workspace. Idempotent under concurrent first messages:
	 * callers are serialized per session, then re-read the row before creating the task.
	 */
	async startTask(sessionId: string, input: StartWorkspaceTaskInput): Promise<string> {
		const existing = this.#starting.get(sessionId);
		if (existing !== undefined) return existing;
		const starting = this.#startTaskInner(sessionId, input).finally(() => {
			this.#starting.delete(sessionId);
		});
		this.#starting.set(sessionId, starting);
		return starting;
	}

	async #startTaskInner(sessionId: string, input: StartWorkspaceTaskInput): Promise<string> {
		const database = this.#db();
		const goal = input.goal.trim();
		if (goal.length === 0) throw new Error("Workspace goal is required");
		const [workspace] = await database
			.select()
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, sessionId))
			.limit(1);
		if (workspace === undefined) throw new Error("workspace_not_found");
		if (workspace.workspaceKind === "maintenance") {
			throw new Error("maintenance_workspace_has_no_task");
		}
		if (workspace.taskId !== null) return workspace.taskId;
		const taskId =
			workspace.workspaceKind === "sandbox"
				? await this.#createSandboxTask(sessionId, workspace, goal)
				: await this.#createTask({
						baseRef: workspace.baseRef,
						goal,
						sourceConversationId: workspace.parentSessionId ?? "workspace:webui",
					});
		const title = titleFromGoal(goal);
		const now = new Date().toISOString();
		const tags = normalizeTags(parseTags(workspace.tagsJson));
		const updated = await database.transaction((tx) => {
			const result = tx
				.update(workspaceSessions)
				.set({
					goal,
					tagsJson: JSON.stringify(tags),
					taskId,
					updatedAtMs: Date.now(),
				})
				.where(and(eq(workspaceSessions.id, sessionId), isNull(workspaceSessions.taskId)))
				.returning({ id: workspaceSessions.id })
				.all();
			if (result.length === 0) return false;
			tx.update(chatObjects)
				.set({ title, updatedAt: now })
				.where(eq(chatObjects.id, workspace.chatObjectId))
				.run();
			tx.update(conversations)
				.set({ title, updatedAt: now })
				.where(eq(conversations.id, sessionId))
				.run();
			return true;
		});
		if (!updated) {
			const [current] = await database
				.select({ taskId: workspaceSessions.taskId })
				.from(workspaceSessions)
				.where(eq(workspaceSessions.id, sessionId))
				.limit(1);
			if (current?.taskId === null || current?.taskId === undefined) {
				throw new Error("Workspace task was not persisted");
			}
			return current.taskId;
		}
		await this.#audit?.({
			action: "workspace.start",
			actorKind: "user",
			payload: {
				goal,
				references: input.references?.length ?? 0,
				sessionId,
				taskId,
			},
			result: "ok",
			targetId: sessionId,
			targetKind: "workspace",
		});
		this.#logger.info("workspace task started", { sessionId, taskId });
		return taskId;
	}

	async #createSandboxTask(
		sessionId: string,
		workspace: WorkspaceRow,
		goal: string,
	): Promise<string> {
		return await this.#createTask({
			baseRef: "sandbox",
			goal,
			sandbox: true,
			sourceConversationId: workspace.parentSessionId ?? `sandbox:${sessionId}`,
		});
	}

	/**
	 * Prompt context for the turn that starts a draft. It carries the task contract without
	 * becoming a second user message in the transcript.
	 */
	/** Start the task and record references, returning only bounded per-turn reference context. */
	async prepareNativeTurn(
		sessionId: string,
		input: StartWorkspaceTaskInput,
	): Promise<{ readonly context: string | undefined; readonly taskId: string | null }> {
		const [workspace] = await this.#db()
			.select({ workspaceKind: workspaceSessions.workspaceKind })
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, sessionId))
			.limit(1);
		if (workspace === undefined) throw new Error("workspace_not_found");
		const taskId =
			workspace.workspaceKind === "maintenance" ? null : await this.startTask(sessionId, input);
		if (input.references !== undefined && input.references.length > 0) {
			await this.#references.record(sessionId, input.references);
		}
		const context = await this.#references.render(sessionId, input.references ?? []);
		return { context, taskId };
	}

	async spawnFromSession(
		sourceSessionId: string,
		input: {
			readonly autoStageRecentFiles?: boolean;
			readonly baseRef?: string;
			readonly fileNames?: readonly string[];
			readonly goal?: string;
			readonly model?: WorkspaceModelSelection;
			readonly requestedBy?: string;
			readonly tags?: readonly string[];
			readonly thinking?: ThinkingLevel;
			readonly mediaIds?: readonly string[];
			readonly workspaceKind?: WorkspaceKind;
		},
	): Promise<CreateWorkspaceResult> {
		const source = await this.#messaging.session(sourceSessionId);
		const workspaceKind = input.workspaceKind ?? "coding";
		const isImChat = source.chat.kind === "private" || source.chat.kind === "group";
		if (workspaceKind === "sandbox") {
			const effectivePolicy = await this.#policy.effectivePolicy(sourceSessionId);
			if (effectivePolicy.sandboxWorkspaceEnabled !== true) {
				throw new Error("Sandbox workspace is not enabled for this conversation");
			}
			if (
				source.chat.kind !== "webui" &&
				source.chat.kind !== "private" &&
				source.chat.kind !== "group"
			) {
				throw new Error("Sandbox workspace is not available from this conversation");
			}
			if (isImChat) {
				const active = await this.#activeSandboxCount(sourceSessionId);
				if (active >= SANDBOX_MAX_ACTIVE_PER_PARENT) {
					throw new Error("sandbox_quota_exceeded");
				}
			}
		} else if (source.chat.kind !== "webui" && source.chat.kind !== "workspace") {
			if (!isImChat) {
				throw new Error(
					"Workspace spawn is only available to authorized chat or workspace sessions",
				);
			}
			const effectivePolicy = await this.#policy.effectivePolicy(sourceSessionId);
			if (effectivePolicy.workspaceDelegationEnabled !== true) {
				throw new Error("Workspace delegation is not enabled for this conversation");
			}
		}
		const created = await this.create({
			...(input.baseRef === undefined ? {} : { baseRef: input.baseRef }),
			...(input.goal === undefined ? {} : { goal: input.goal }),
			...(input.model === undefined ? {} : { model: input.model }),
			parentSessionId: sourceSessionId,
			requestedBy: input.requestedBy ?? "chat-agent",
			...(input.tags === undefined ? {} : { tags: input.tags }),
			...(input.thinking === undefined ? {} : { thinking: input.thinking }),
			workspaceKind,
		});
		if (workspaceKind === "sandbox") {
			const staged = await this.#stageSandboxMedia(
				sourceSessionId,
				created.sessionId,
				input.mediaIds ?? [],
				{
					autoStageRecentFiles: input.autoStageRecentFiles === true,
					...(input.fileNames === undefined ? {} : { fileNames: input.fileNames }),
					...(input.requestedBy !== undefined && input.requestedBy.startsWith("im:")
						? { senderPlatformId: input.requestedBy.slice("im:".length) }
						: {}),
				},
			);
			if (staged.length > 0) {
				const context = describeStagedInputs(staged);
				await this.#db()
					.update(workspaceSessions)
					.set({
						goal: [input.goal?.trim(), context]
							.filter((entry): entry is string => entry !== undefined && entry.length > 0)
							.join("\n\n"),
					})
					.where(eq(workspaceSessions.id, created.sessionId));
			}
		}
		const goal = input.goal?.trim();
		if (goal !== undefined && goal.length > 0 && created.taskId !== null) {
			await this.sendToWorkspace({
				deliveryMode: "steer",
				sessionId: created.sessionId,
				text: goal,
			});
		}
		return created;
	}

	async #activeSandboxCount(parentSessionId: string): Promise<number> {
		const rows = await this.#db()
			.select({ id: workspaceSessions.id })
			.from(workspaceSessions)
			.innerJoin(conversations, eq(conversations.id, workspaceSessions.id))
			.where(
				and(
					eq(workspaceSessions.parentSessionId, parentSessionId),
					eq(workspaceSessions.workspaceKind, "sandbox"),
					eq(conversations.status, "active"),
				),
			);
		return rows.length;
	}

	async markRunStarted(input: {
		readonly runId?: string;
		readonly sessionId: string;
		readonly taskId: string;
		readonly workspaceKind: WorkspaceKind;
	}): Promise<WorkspaceTaskStatus | null> {
		if (input.workspaceKind === "maintenance" || input.taskId.length === 0) {
			this.#emitStatusChanged(input.sessionId, null, "in_progress");
			return "in_progress";
		}
		const coding = this.#coding;
		if (coding === undefined) {
			this.#emitStatusChanged(input.sessionId, input.taskId, "in_progress");
			return "in_progress";
		}
		const task = await coding.getTask(input.taskId);
		if (task === null) return null;
		if (PROTECTED_GOVERNED_STATUSES.has(task.status)) {
			return task.status;
		}
		if (task.status !== "in_progress") {
			await coding.updateTask(task.id, {
				status: "in_progress",
				timeline: [
					...task.timeline,
					{
						atMs: Date.now(),
						...(input.runId === undefined ? {} : { detail: input.runId }),
						outcome: "success",
						tool: "workspace.native.run.start",
					},
				],
			});
		}
		await this.#touchWorkspace(input.sessionId);
		this.#emitStatusChanged(input.sessionId, task.id, "in_progress");
		return "in_progress";
	}

	async markRunFinished(input: {
		readonly aborted: boolean;
		readonly failure?: string;
		readonly hasPendingFollowUp?: boolean;
		readonly recoverable?: boolean;
		readonly sessionId: string;
		readonly taskId: string;
		readonly workspaceKind: WorkspaceKind;
	}): Promise<WorkspaceTaskStatus | null> {
		if (input.recoverable === true || input.hasPendingFollowUp === true) {
			return "in_progress";
		}
		const nextStatus: WorkspaceTaskStatus = input.aborted
			? "cancelled"
			: input.failure !== undefined
				? "failed"
				: "completed";
		if (input.workspaceKind === "maintenance" || input.taskId.length === 0) {
			await this.#touchWorkspace(input.sessionId);
			this.#emitStatusChanged(input.sessionId, null, nextStatus);
			return nextStatus;
		}
		const coding = this.#coding;
		if (coding === undefined) {
			this.#emitStatusChanged(input.sessionId, input.taskId, nextStatus);
			return nextStatus;
		}
		const task = await coding.getTask(input.taskId);
		if (task === null) return null;
		if (PROTECTED_GOVERNED_STATUSES.has(task.status)) {
			return task.status;
		}
		await coding.updateTask(task.id, {
			status: nextStatus,
			timeline: [
				...task.timeline,
				{
					atMs: Date.now(),
					detail: input.failure ?? nextStatus,
					outcome: nextStatus === "completed" ? "success" : "failure",
					tool: "workspace.native.run",
				},
			],
		});
		await this.#touchWorkspace(input.sessionId);
		this.#emitStatusChanged(input.sessionId, task.id, nextStatus);
		return nextStatus;
	}

	/**
	 * Reconcile stale in-progress or pending workspace tasks left behind by a prior process or
	 * crash. Governed proposal/deployment statuses are never overwritten.
	 */
	async recover(): Promise<{
		readonly reconciled: number;
		readonly recovered: readonly {
			readonly from: WorkspaceTaskStatus;
			readonly sessionId: string;
			readonly taskId: string;
			readonly to: WorkspaceTaskStatus;
		}[];
	}> {
		const coding = this.#coding;
		const database = this.#database();
		if (coding === undefined || database === undefined) {
			return { reconciled: 0, recovered: [] };
		}
		const rows = await database
			.select({
				sessionId: workspaceSessions.id,
				taskId: codingTasks.id,
				taskStatus: codingTasks.status,
			})
			.from(workspaceSessions)
			.innerJoin(codingTasks, eq(codingTasks.id, workspaceSessions.taskId))
			.where(inArray(codingTasks.status, ["in_progress", "pending"]));
		const recovered: {
			readonly from: WorkspaceTaskStatus;
			readonly sessionId: string;
			readonly taskId: string;
			readonly to: WorkspaceTaskStatus;
		}[] = [];
		const nowIso = new Date().toISOString();
		for (const row of rows) {
			if (this.#isRunning?.(row.sessionId) === true) continue;
			const [latestRun] = await database
				.select({
					id: conversationRuns.id,
					status: conversationRuns.status,
				})
				.from(conversationRuns)
				.where(eq(conversationRuns.conversationId, row.sessionId))
				.orderBy(desc(conversationRuns.seq), desc(conversationRuns.startedAt))
				.limit(1);
			let targetStatus: WorkspaceTaskStatus | undefined;
			if (latestRun !== undefined) {
				if (latestRun.status === "completed" || latestRun.status === "suppressed") {
					targetStatus = "completed";
				} else if (latestRun.status === "interrupted") {
					targetStatus = "cancelled";
				} else if (latestRun.status === "failed") {
					targetStatus = "failed";
				} else if (latestRun.status === "running") {
					await database
						.update(conversationRuns)
						.set({
							endedAt: nowIso,
							failureDetail: "interrupted by server restart",
							status: "interrupted",
							updatedAt: nowIso,
						})
						.where(eq(conversationRuns.id, latestRun.id));
					targetStatus = "failed";
				}
			} else {
				const [outbound] = await database
					.select({ id: messages.id })
					.from(messages)
					.where(
						and(eq(messages.conversationId, row.sessionId), eq(messages.direction, "outbound")),
					)
					.limit(1);
				if (outbound !== undefined) {
					targetStatus = "completed";
				} else if (row.taskStatus === "in_progress") {
					targetStatus = "failed";
				}
			}
			if (targetStatus === undefined || targetStatus === row.taskStatus) continue;
			const task = await coding.getTask(row.taskId);
			if (task === null || PROTECTED_GOVERNED_STATUSES.has(task.status)) continue;
			await coding.updateTask(task.id, {
				status: targetStatus,
				timeline: [
					...task.timeline,
					{
						atMs: Date.now(),
						detail: `reconciled ${row.taskStatus} -> ${targetStatus} on startup`,
						outcome: targetStatus === "completed" ? "success" : "failure",
						tool: "workspace.recovery",
					},
				],
			});
			recovered.push({
				from: row.taskStatus,
				sessionId: row.sessionId,
				taskId: row.taskId,
				to: targetStatus,
			});
		}
		if (recovered.length > 0) {
			this.#logger.info("workspace status recovery completed", {
				reconciled: recovered.length,
			});
		}
		return { reconciled: recovered.length, recovered };
	}

	async #touchWorkspace(sessionId: string): Promise<void> {
		const database = this.#database();
		if (database === undefined) return;
		await database
			.update(workspaceSessions)
			.set({ updatedAtMs: Date.now() })
			.where(eq(workspaceSessions.id, sessionId));
	}

	#emitStatusChanged(
		sessionId: string,
		taskId: string | null,
		taskStatus: WorkspaceTaskStatus | null,
	): void {
		this.#onStatusChanged?.({ sessionId, taskId, taskStatus });
	}

	async #resolveEffectiveTaskStatus(input: {
		readonly sessionId: string;
		readonly taskStatus: WorkspaceTaskStatus | null;
		readonly workspaceKind: WorkspaceKind;
	}): Promise<WorkspaceTaskStatus | null> {
		if (this.#isRunning?.(input.sessionId) === true) {
			if (input.taskStatus !== null && PROTECTED_GOVERNED_STATUSES.has(input.taskStatus)) {
				return input.taskStatus;
			}
			return "in_progress";
		}
		if (input.taskStatus !== null) return input.taskStatus;
		if (input.workspaceKind !== "maintenance") return null;
		const [latestRun] = await this.#db()
			.select({ status: conversationRuns.status })
			.from(conversationRuns)
			.where(eq(conversationRuns.conversationId, input.sessionId))
			.orderBy(desc(conversationRuns.seq), desc(conversationRuns.startedAt))
			.limit(1);
		if (latestRun === undefined) return null;
		switch (latestRun.status) {
			case "running":
				return "in_progress";
			case "completed":
			case "suppressed":
				return "completed";
			case "failed":
				return "failed";
			case "interrupted":
				return "cancelled";
		}
	}

	async #stageSandboxMedia(
		sourceSessionId: string,
		targetSessionId: string,
		mediaIds: readonly string[],
		options: {
			readonly autoStageRecentFiles?: boolean;
			readonly fileNames?: readonly string[];
			readonly senderPlatformId?: string;
		} = {},
	): Promise<readonly SandboxStagedInput[]> {
		const [workspace] = await this.#db()
			.select()
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, targetSessionId))
			.limit(1);
		if (workspace?.sandboxPath === null || workspace?.sandboxPath === undefined) return [];
		return await stageSandboxInputs({
			...(options.autoStageRecentFiles === undefined
				? {}
				: { autoStageRecentFiles: options.autoStageRecentFiles }),
			database: this.#db(),
			...(options.fileNames === undefined ? {} : { fileNames: options.fileNames }),
			logger: this.#logger,
			media: this.#media,
			mediaIds,
			sandboxPath: workspace.sandboxPath,
			...(options.senderPlatformId === undefined
				? {}
				: { senderPlatformId: options.senderPlatformId }),
			sourceSessionId,
		});
	}

	async list(options: { readonly includeArchived?: boolean } = {}): Promise<WorkspaceSummary[]> {
		const database = this.#db();
		const rows = await database
			.select({
				chat: chatObjects,
				session: conversations,
				taskStatus: codingTasks.status,
				workspace: workspaceSessions,
			})
			.from(workspaceSessions)
			.innerJoin(conversations, eq(conversations.id, workspaceSessions.id))
			.innerJoin(chatObjects, eq(chatObjects.id, workspaceSessions.chatObjectId))
			.leftJoin(codingTasks, eq(codingTasks.id, workspaceSessions.taskId))
			.where(
				options.includeArchived === true
					? undefined
					: and(eq(chatObjects.status, "active"), eq(conversations.status, "active")),
			)
			.orderBy(desc(workspaceSessions.updatedAtMs));
		const proposalsByTask = await latestProposalsByTaskIds(
			database,
			rows.flatMap((row) => (row.workspace.taskId === null ? [] : [row.workspace.taskId])),
		);
		const summaries: WorkspaceSummary[] = [];
		for (const row of rows) {
			const [latest] = await database
				.select()
				.from(messages)
				.where(eq(messages.conversationId, row.session.id))
				.orderBy(desc(messages.occurredAt), desc(messages.id))
				.limit(1);
			const effectiveTaskStatus = await this.#resolveEffectiveTaskStatus({
				sessionId: row.workspace.id,
				taskStatus: row.taskStatus,
				workspaceKind: row.workspace.workspaceKind,
			});
			const proposal =
				row.workspace.taskId === null ? undefined : proposalsByTask.get(row.workspace.taskId);
			summaries.push(
				this.#summary({
					chat: row.chat,
					latest: latest ?? null,
					...(proposal === undefined ? {} : { proposal }),
					session: row.session,
					taskStatus: effectiveTaskStatus,
					workspace: row.workspace,
				}),
			);
		}
		return summaries;
	}

	async get(sessionId: string): Promise<WorkspaceDetail | null> {
		const database = this.#db();
		const [row] = await database
			.select({
				chat: chatObjects,
				session: conversations,
				taskStatus: codingTasks.status,
				workspace: workspaceSessions,
			})
			.from(workspaceSessions)
			.innerJoin(conversations, eq(conversations.id, workspaceSessions.id))
			.innerJoin(chatObjects, eq(chatObjects.id, workspaceSessions.chatObjectId))
			.leftJoin(codingTasks, eq(codingTasks.id, workspaceSessions.taskId))
			.where(eq(workspaceSessions.id, sessionId))
			.limit(1);
		if (row === undefined) return null;
		const [latest] = await database
			.select()
			.from(messages)
			.where(eq(messages.conversationId, sessionId))
			.orderBy(desc(messages.occurredAt), desc(messages.id))
			.limit(1);
		const proposals = await this.#proposals(row.workspace.taskId);
		const targetBranch =
			row.workspace.workspaceKind === "coding" && row.workspace.repositoryRoot.length > 0
				? await resolveTargetBranch(
						new GitCli({ repositoryPath: row.workspace.repositoryRoot }),
						row.workspace.repositoryRoot,
						row.workspace.baseRef,
					).catch(() => null)
				: null;
		const effectiveTaskStatus = await this.#resolveEffectiveTaskStatus({
			sessionId: row.workspace.id,
			taskStatus: row.taskStatus,
			workspaceKind: row.workspace.workspaceKind,
		});
		return {
			proposals,
			references: await this.#references.list(sessionId),
			session: {
				channelId: row.chat.channelId,
				chat: {
					id: row.chat.id,
					kind: "workspace",
					platformConversationId: row.chat.platformConversationId,
					status: row.chat.status,
					title: row.chat.title,
				},
				createdAt: row.session.createdAt,
				id: row.session.id,
				isReceiving: row.session.isReceiving === 1,
				kind: row.session.kind,
				status: row.session.status,
				title: row.session.title ?? row.chat.title,
				updatedAt: row.session.updatedAt,
			},
			targetBranch,
			todos: await this.#todos.list(sessionId),
			workspace: this.#summary({
				chat: row.chat,
				latest: latest ?? null,
				session: row.session,
				taskStatus: effectiveTaskStatus,
				workspace: row.workspace,
			}),
		};
	}

	async status(input: {
		readonly sessionId?: string;
		readonly taskId?: string;
	}): Promise<Record<string, unknown>> {
		const database = this.#db();
		if (input.sessionId === undefined && input.taskId === undefined) {
			throw new Error("sessionId or taskId is required");
		}
		const [task] =
			input.taskId === undefined
				? []
				: await database
						.select()
						.from(codingTasks)
						.where(eq(codingTasks.id, input.taskId))
						.limit(1);
		const [workspace] =
			input.sessionId === undefined
				? []
				: await database
						.select()
						.from(workspaceSessions)
						.where(eq(workspaceSessions.id, input.sessionId))
						.limit(1);
		const resolvedTaskId = task?.id ?? workspace?.taskId ?? undefined;
		if (resolvedTaskId === undefined) {
			if (workspace === undefined) throw new Error("workspace_not_found");
			const outputFiles =
				workspace.workspaceKind === "sandbox" && workspace.sandboxPath !== null
					? await collectSandboxOutputs({
							logger: this.#logger,
							media: this.#media,
							ownerConversationId: await this.#durableId(workspace.parentSessionId),
							sandboxPath: workspace.sandboxPath,
							sandboxSessionId: workspace.id,
						})
					: [];
			const effectiveTaskStatus = await this.#resolveEffectiveTaskStatus({
				sessionId: workspace.id,
				taskStatus: null,
				workspaceKind: workspace.workspaceKind,
			});
			return {
				baseRef: workspace.baseRef,
				goal: workspace.goal,
				outputFiles,
				parentSessionId: workspace.parentSessionId,
				proposals: [],
				repositoryRoot: workspace.workspaceKind === "sandbox" ? "" : workspace.repositoryRoot,
				running: this.#isRunning?.(workspace.id) ?? false,
				sessionId: workspace.id,
				status: effectiveTaskStatus ?? "draft",
				tags: parseTags(workspace.tagsJson),
				taskId: null,
				timeline: [],
				workspaceKind: workspace.workspaceKind,
			};
		}
		const [resolvedTask] =
			task === undefined
				? await database
						.select()
						.from(codingTasks)
						.where(eq(codingTasks.id, resolvedTaskId))
						.limit(1)
				: [task];
		if (resolvedTask === undefined) throw new Error("workspace_task_not_found");
		const resolvedWorkspace =
			workspace ??
			(
				await database
					.select()
					.from(workspaceSessions)
					.where(eq(workspaceSessions.taskId, resolvedTaskId))
					.limit(1)
			)[0];
		if (resolvedWorkspace === undefined) {
			return {
				running: false,
				status: resolvedTask.status,
				taskId: resolvedTask.id,
				timeline: JSON.parse(resolvedTask.timelineJson) as unknown,
			};
		}
		const [latestReply] = await database
			.select({ contentText: messages.contentText })
			.from(messages)
			.where(
				and(eq(messages.conversationId, resolvedWorkspace.id), eq(messages.direction, "outbound")),
			)
			.orderBy(desc(messages.occurredAt), desc(messages.id))
			.limit(1);
		return {
			baseRef: resolvedWorkspace.baseRef,
			goal: resolvedWorkspace.goal,
			latestReply: latestReply?.contentText ?? null,
			outputFiles:
				resolvedWorkspace.workspaceKind === "sandbox" && resolvedWorkspace.sandboxPath !== null
					? await collectSandboxOutputs({
							logger: this.#logger,
							media: this.#media,
							ownerConversationId: await this.#durableId(resolvedWorkspace.parentSessionId),
							sandboxPath: resolvedWorkspace.sandboxPath,
							sandboxSessionId: resolvedWorkspace.id,
						})
					: [],
			parentSessionId: resolvedWorkspace.parentSessionId,
			proposals: await this.#proposals(resolvedTaskId),
			repositoryRoot:
				resolvedWorkspace.workspaceKind === "sandbox" ? "" : resolvedWorkspace.repositoryRoot,
			running: this.#isRunning?.(resolvedWorkspace.id) ?? false,
			sessionId: resolvedWorkspace.id,
			status:
				(await this.#resolveEffectiveTaskStatus({
					sessionId: resolvedWorkspace.id,
					taskStatus: resolvedTask.status,
					workspaceKind: resolvedWorkspace.workspaceKind,
				})) ?? resolvedTask.status,
			tags: parseTags(resolvedWorkspace.tagsJson),
			taskId: resolvedTask.id,
			timeline: JSON.parse(resolvedTask.timelineJson) as unknown,
			workspaceKind: resolvedWorkspace.workspaceKind,
			worktreePath:
				resolvedWorkspace.workspaceKind === "sandbox" ? undefined : resolvedTask.worktreePath,
		};
	}

	async update(input: {
		readonly sessionId: string;
		readonly tags?: readonly string[];
		readonly title?: string;
	}): Promise<WorkspaceSummary> {
		const database = this.#db();
		const [workspace] = await database
			.select()
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, input.sessionId))
			.limit(1);
		if (workspace === undefined) throw new Error("workspace_not_found");
		const now = new Date().toISOString();
		const tags =
			input.tags === undefined ? parseTags(workspace.tagsJson) : normalizeTags(input.tags);
		await database.transaction((tx) => {
			tx.update(workspaceSessions)
				.set({ tagsJson: JSON.stringify(tags), updatedAtMs: Date.now() })
				.where(eq(workspaceSessions.id, input.sessionId))
				.run();
			if (input.title !== undefined) {
				tx.update(chatObjects)
					.set({ title: input.title, updatedAt: now })
					.where(eq(chatObjects.id, workspace.chatObjectId))
					.run();
				tx.update(conversations)
					.set({ title: input.title, updatedAt: now })
					.where(eq(conversations.id, input.sessionId))
					.run();
			}
		});
		const detail = await this.get(input.sessionId);
		if (detail === null) throw new Error("workspace_not_found");
		return detail.workspace;
	}

	async sendToWorkspace(input: {
		readonly deliveryMode?: MessageDeliveryMode;
		readonly fileNames?: readonly string[];
		readonly mediaIds?: readonly string[];
		readonly sourceSessionId?: string;
		readonly sessionId: string;
		readonly text: string;
	}): Promise<Record<string, unknown>> {
		const [workspace] = await this.#db()
			.select({
				ownerUserId: workspaceSessions.ownerUserId,
				workspaceKind: workspaceSessions.workspaceKind,
			})
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, input.sessionId))
			.limit(1);
		if (workspace === undefined) throw new Error("workspace_not_found");
		const staged =
			workspace.workspaceKind === "sandbox" &&
			input.sourceSessionId !== undefined &&
			(input.mediaIds !== undefined || input.fileNames !== undefined)
				? await this.stageInputsForSandbox({
						...(input.fileNames === undefined ? {} : { fileNames: input.fileNames }),
						mediaIds: input.mediaIds ?? [],
						sandboxSessionId: input.sessionId,
						...(workspace.ownerUserId === null ? {} : { senderPlatformId: workspace.ownerUserId }),
						sourceSessionId: input.sourceSessionId,
					})
				: [];
		const stagedContext = describeStagedInputs(staged);
		const text = stagedContext.length === 0 ? input.text : `${input.text}\n\n${stagedContext}`;
		const result = await this.#messaging.sendAgentMessage({
			deliveryMode: input.deliveryMode ?? "steer",
			sessionId: input.sessionId,
			source: "session-tool",
			text,
		});
		return {
			deliveryMode: result.mode,
			messageId: result.messageId,
			sessionId: input.sessionId,
			ok: true,
		};
	}

	async sandboxStatus(input: {
		readonly requester: SandboxRequester;
		readonly sessionId: string;
		readonly sourceSessionId: string;
	}): Promise<Record<string, unknown>> {
		const workspace = await this.#sandboxTarget(input.sessionId, input.sourceSessionId);
		const requester = input.requester;
		if (
			workspace.ownerUserId !== null &&
			requester.isAdmin !== true &&
			requester.senderPlatformId !== workspace.ownerUserId
		) {
			throw new Error("sandbox_owner_mismatch");
		}
		return await this.status({ sessionId: workspace.id });
	}

	async sandboxSend(input: {
		readonly deliveryMode?: MessageDeliveryMode;
		readonly fileNames?: readonly string[];
		readonly mediaIds?: readonly string[];
		readonly requester: SandboxRequester;
		readonly sessionId: string;
		readonly sourceSessionId: string;
		readonly text: string;
	}): Promise<Record<string, unknown>> {
		const workspace = await this.#sandboxTarget(input.sessionId, input.sourceSessionId);
		if (
			workspace.ownerUserId !== null &&
			input.requester.isAdmin !== true &&
			input.requester.senderPlatformId !== workspace.ownerUserId
		) {
			throw new Error("sandbox_owner_mismatch");
		}
		return await this.sendToWorkspace({
			...(input.deliveryMode === undefined ? {} : { deliveryMode: input.deliveryMode }),
			...(input.fileNames === undefined ? {} : { fileNames: input.fileNames }),
			...(input.mediaIds === undefined ? {} : { mediaIds: input.mediaIds }),
			sessionId: workspace.id,
			sourceSessionId: input.sourceSessionId,
			text: input.text,
		});
	}

	async #sandboxTarget(sessionId: string, sourceSessionId: string): Promise<WorkspaceRow> {
		const [workspace] = await this.#db()
			.select()
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, sessionId))
			.limit(1);
		if (workspace === undefined || workspace.workspaceKind !== "sandbox") {
			throw new Error("sandbox_workspace_not_found");
		}
		if (workspace.parentSessionId !== sourceSessionId) {
			throw new Error("sandbox_scope_mismatch");
		}
		return workspace;
	}

	async stageInputsForSandbox(input: {
		readonly fileNames?: readonly string[];
		readonly mediaIds: readonly string[];
		readonly sandboxSessionId: string;
		readonly senderPlatformId?: string;
		readonly sourceSessionId: string;
	}): Promise<readonly SandboxStagedInput[]> {
		const [workspace] = await this.#db()
			.select({ workspaceKind: workspaceSessions.workspaceKind })
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, input.sandboxSessionId))
			.limit(1);
		if (workspace?.workspaceKind !== "sandbox") throw new Error("sandbox_workspace_not_found");
		return await this.#stageSandboxMedia(
			input.sourceSessionId,
			input.sandboxSessionId,
			input.mediaIds,
			{
				...(input.fileNames === undefined ? {} : { fileNames: input.fileNames }),
				...(input.senderPlatformId === undefined
					? {}
					: { senderPlatformId: input.senderPlatformId }),
			},
		);
	}

	#durableId = (sessionId: string | null) => durableConversationIdOf(this.#db(), sessionId);

	async collectSandboxOutputs(sandboxSessionId: string): Promise<readonly SandboxOutputFile[]> {
		const [workspace] = await this.#db()
			.select({
				parentSessionId: workspaceSessions.parentSessionId,
				sandboxPath: workspaceSessions.sandboxPath,
				workspaceKind: workspaceSessions.workspaceKind,
			})
			.from(workspaceSessions)
			.where(eq(workspaceSessions.id, sandboxSessionId))
			.limit(1);
		if (workspace?.workspaceKind !== "sandbox" || workspace.sandboxPath === null) return [];
		return await collectSandboxOutputs({
			logger: this.#logger,
			media: this.#media,
			ownerConversationId: await this.#durableId(workspace.parentSessionId),
			sandboxPath: workspace.sandboxPath,
			sandboxSessionId,
		});
	}

	async listTodos(sessionId: string): Promise<WorkspaceTodo[]> {
		return this.#todos.list(sessionId);
	}

	async git(sessionId: string, path?: string, proposalId?: string) {
		const database = this.#db();
		const [row] = await database
			.select({
				baseRef: codingTasks.baseRef,
				repositoryRoot: workspaceSessions.repositoryRoot,
				taskId: codingTasks.id,
				workspaceBaseRef: workspaceSessions.baseRef,
				workspaceKind: workspaceSessions.workspaceKind,
				worktree: codingTasks.worktreePath,
			})
			.from(workspaceSessions)
			.leftJoin(codingTasks, eq(codingTasks.id, workspaceSessions.taskId))
			.where(eq(workspaceSessions.id, sessionId))
			.limit(1);
		if (row === undefined || row.workspaceKind !== "coding") {
			if (proposalId !== undefined) {
				throw new WorkspaceProposalError(
					"NOT_FOUND",
					"proposal_not_found",
					"Proposal does not belong to this workspace session",
				);
			}
			return null;
		}
		const repositoryRoot = row.repositoryRoot || this.#repositoryRoot;
		const baseRef = row.baseRef ?? row.workspaceBaseRef;
		if (proposalId !== undefined) {
			if (row.taskId === null) {
				throw new WorkspaceProposalError(
					"NOT_FOUND",
					"proposal_not_found",
					"Proposal does not belong to this workspace session",
				);
			}
			const [proposalRow] = await database
				.select({
					evidenceJson: codingProposals.evidenceJson,
					id: codingProposals.id,
					sourceRevision: codingProposals.sourceRevision,
					taskId: codingProposals.taskId,
				})
				.from(codingProposals)
				.where(and(eq(codingProposals.id, proposalId), eq(codingProposals.taskId, row.taskId)))
				.limit(1);
			if (proposalRow === undefined) {
				throw new WorkspaceProposalError(
					"NOT_FOUND",
					"proposal_not_found",
					"Proposal does not belong to this workspace session",
				);
			}
			let baseCommit: string | null = null;
			if (proposalRow.evidenceJson !== null) {
				try {
					const parsed = JSON.parse(proposalRow.evidenceJson) as { baseCommit?: unknown };
					if (typeof parsed.baseCommit === "string" && parsed.baseCommit.length > 0) {
						baseCommit = parsed.baseCommit;
					}
				} catch {
					baseCommit = null;
				}
			}
			return inspectWorkspaceGit({
				baseRef,
				...(path === undefined ? {} : { path }),
				proposal: {
					baseCommit,
					id: proposalRow.id,
					sourceRevision: proposalRow.sourceRevision,
				},
				repositoryRoot,
				worktree: row.worktree ?? repositoryRoot,
			});
		}
		return row.worktree
			? inspectWorkspaceGit({
					baseRef,
					...(path === undefined ? {} : { path }),
					repositoryRoot,
					worktree: row.worktree,
				})
			: null;
	}

	async #proposals(taskId: string | null): Promise<WorkspaceProposalSummary[]> {
		if (taskId === null) return [];
		const rows = await this.#db()
			.select()
			.from(codingProposals)
			.where(eq(codingProposals.taskId, taskId))
			.orderBy(desc(codingProposals.updatedAtMs));
		return rows.map((row) => ({
			changedFiles: JSON.parse(row.changedFilesJson) as string[],
			diffChecksum: row.diffChecksum,
			id: row.id,
			requiresRestart: row.requiresRestart === 1,
			sourceRevision: row.sourceRevision,
			status: row.status,
			title: row.title,
		}));
	}

	#summary(input: {
		readonly chat: ChatRow;
		readonly latest: typeof messages.$inferSelect | null;
		readonly proposal?: WorkspaceListProposal;
		readonly session: ConversationRow;
		readonly taskStatus: WorkspaceTaskStatus | null;
		readonly workspace: WorkspaceRow;
	}): WorkspaceSummary {
		const latest = input.latest;
		return {
			baseRef: input.workspace.baseRef,
			chatObjectId: input.workspace.chatObjectId,
			createdAt: input.session.createdAt,
			goal: input.workspace.goal,
			id: input.workspace.id,
			latestMessage:
				latest === null
					? null
					: {
							contentText: latest.contentText ?? "",
							deliveryMode: latest.deliveryMode,
							direction: latest.direction,
							deliveryStatus: latest.deliveryStatus,
							durableEntryId: latest.durableEntryId,
							id: latest.id,
							kind: latest.kind,
							occurredAt: latest.occurredAt,
							parts: [],
							platformMessageId: latest.platformMessageId,
							replyToMessageId: latest.replyToMessageId,
							runId: latest.runId,
							segmentIndex: latest.segmentIndex,
							seq: latest.seq,
							senderDisplayName: latest.senderDisplayName ?? "Unknown",
							senderExternalId: latest.senderExternalId,
							senderKind:
								latest.kind === "assistant"
									? "assistant"
									: latest.senderExternalId === "webui-admin"
										? "system"
										: "human",
							triggerClassification: latest.triggerClassification,
						},
			parentSessionId: input.workspace.parentSessionId,
			...(input.proposal === undefined ? {} : { proposal: input.proposal }),
			repositoryRoot:
				input.workspace.workspaceKind === "sandbox" ? "" : input.workspace.repositoryRoot,
			tags: parseTags(input.workspace.tagsJson),
			taskId: input.workspace.taskId,
			taskStatus: input.taskStatus,
			title: input.chat.title,
			updatedAt: input.session.updatedAt,
			workspaceKind: input.workspace.workspaceKind,
		};
	}
}
