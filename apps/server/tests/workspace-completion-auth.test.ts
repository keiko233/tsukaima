import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { isAdminMcpCaller } from "@tsukaima-plugin/mcp";
import {
	createAdapterBackedModelPort,
	createOpenAICompatibleAdapter,
	type DurableExtension,
} from "@tsukaima/core";
import { auditLog, chatObjects, conversations, workspaceSessions } from "@tsukaima/db";
import { createApp } from "../src/app.ts";
import type { TsukaimaLifecycle } from "../src/lifecycle.ts";

interface WireMessage {
	readonly content?: unknown;
	readonly role: string;
	readonly tool_call_id?: string;
}

interface WireRequest {
	readonly messages?: readonly WireMessage[];
	readonly tools?: readonly {
		readonly function?: { readonly name?: string };
		readonly name?: string;
	}[];
}

interface ScriptedFetch {
	readonly impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

function textResponse(content: string): Response {
	return Response.json({
		choices: [{ finish_reason: "stop", message: { content } }],
		id: `resp-${randomUUID()}`,
		model: "capture-model",
		usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
	});
}

function toolCallResponse(
	name: string,
	args: Record<string, unknown>,
	id: string,
	calls: Map<string, string>,
): Response {
	calls.set(id, name);
	return Response.json({
		choices: [
			{
				finish_reason: "tool_calls",
				message: {
					content: null,
					tool_calls: [
						{ function: { arguments: JSON.stringify(args), name }, id, type: "function" },
					],
				},
			},
		],
		id: `resp-${id}`,
		model: "capture-model",
		usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
	});
}

function lastUserText(request: WireRequest): string {
	for (const message of [...(request.messages ?? [])].toReversed()) {
		if (message.role !== "user") continue;
		return typeof message.content === "string"
			? message.content
			: JSON.stringify(message.content ?? "");
	}
	return "";
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 5_000): Promise<T> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		const value = read();
		if (value !== undefined) return value;
		await Bun.sleep(20);
	}
	throw new Error("Timed out waiting for condition");
}

async function startHarness(directory: string, fetch: ScriptedFetch["impl"]) {
	const model = createAdapterBackedModelPort({
		adapterPort: {
			resolveAdapter: async (input) => ({
				adapter: createOpenAICompatibleAdapter(input.modelId, {
					apiKey: "synthetic-api-key",
					baseURL: "http://capture.invalid/v1",
					fetch: fetch as unknown as typeof globalThis.fetch,
				}),
				modelId: input.modelId,
				providerId: input.providerId,
				supportsReasoning: false,
			}),
		},
		api: "openai-compatible",
		baseUrl: "http://capture.invalid/v1",
		models: [{ capabilities: ["basic-chat", "tool-use"], id: "capture-model" }],
		providerId: "openai-compatible",
	});
	const { lifecycle } = createApp(
		{
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_PORT: "7420",
			TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
		},
		{ model },
	);
	await lifecycle.start();
	return lifecycle;
}

async function beginHarness(fetch: ScriptedFetch["impl"]) {
	const directory = await mkdtemp(join(tmpdir(), "tsukaima-workspace-completion-auth-"));
	const lifecycle = await startHarness(directory, fetch).catch(async (error: unknown) => {
		await rm(directory, { force: true, recursive: true });
		throw error;
	});
	return {
		async dispose() {
			await lifecycle.stop().catch(() => undefined);
			await rm(directory, { force: true, recursive: true });
		},
		lifecycle,
	};
}

async function seedImChat(
	lifecycle: TsukaimaLifecycle,
	kind: "group" | "private",
	platformConversationId: string,
) {
	const database = lifecycle.domainDatabase;
	const host = lifecycle.conversationHost;
	if (database === undefined || host === undefined) throw new Error("Lifecycle not ready");
	const chatId = randomUUID();
	const sessionId = randomUUID();
	const durableConversationId = await host.createConversation();
	const now = new Date().toISOString();
	await database.insert(chatObjects).values({
		channelId: "onebot",
		createdAt: now,
		id: chatId,
		kind,
		platformConversationId,
		title: "Synthetic completion chat",
		updatedAt: now,
	});
	await database.insert(conversations).values({
		channelId: "onebot",
		chatObjectId: chatId,
		createdAt: now,
		durableConversationId,
		id: sessionId,
		isReceiving: 1,
		kind,
		platformConversationId,
		title: "Synthetic completion chat",
		updatedAt: now,
	});
	return { chatId, durableConversationId, platformConversationId, sessionId };
}

function workspaceToolsExtension(lifecycle: TsukaimaLifecycle): DurableExtension {
	const extension = (lifecycle as unknown as { workspaceToolsExtension?: DurableExtension })
		.workspaceToolsExtension;
	if (extension === undefined) throw new Error("workspace tools extension missing");
	return extension;
}

function extensionTool(extension: DurableExtension, name: string) {
	const found = (extension.tools ?? []).find((tool) => tool.name === name);
	if (found === undefined) throw new Error(`Tool ${name} missing from ${extension.name}`);
	return found;
}

async function executeTool(
	extension: DurableExtension,
	name: string,
	args: Record<string, unknown>,
	durableConversationId: string,
) {
	const tool = extensionTool(extension, name);
	return await tool.execute(
		args,
		{ conversationId: Number(durableConversationId) } as unknown as Parameters<
			typeof tool.execute
		>[1],
		undefined as never,
	);
}

function resultText(result: unknown): string {
	const output = (result as { readonly output?: readonly unknown[] }).output;
	for (const part of output ?? []) {
		if (
			typeof part === "object" &&
			part !== null &&
			"text" in part &&
			typeof part.text === "string"
		) {
			return part.text;
		}
	}
	return "";
}

function auditPayload(row: typeof auditLog.$inferSelect): Record<string, unknown> {
	if (row.payloadJson === null) return {};
	try {
		const parsed: unknown = JSON.parse(row.payloadJson);
		return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
	} catch {
		return {};
	}
}

function notifyWorkspaceParent(
	lifecycle: TsukaimaLifecycle,
	event: {
		readonly assistantText: string;
		readonly sessionId: string;
		readonly taskId: string;
		readonly workspaceKind: "coding" | "maintenance" | "sandbox";
	},
): Promise<void> {
	const notify = (
		lifecycle as unknown as {
			notifyWorkspaceParent(event: {
				readonly aborted: boolean;
				readonly assistantText: string;
				readonly sessionId: string;
				readonly taskId: string;
				readonly workspaceKind: string;
			}): Promise<void>;
		}
	).notifyWorkspaceParent;
	return notify.call(lifecycle, { aborted: false, ...event });
}

function noteTurnSender(
	lifecycle: TsukaimaLifecycle,
	turn: {
		readonly conversationId: string;
		readonly senderExternalId?: string;
		readonly submissionRequestId: string;
	},
): void {
	const note = (
		lifecycle as unknown as {
			noteTurnSender(turn: {
				readonly conversationId: string;
				readonly senderExternalId?: string;
				readonly submissionRequestId: string;
			}): void;
		}
	).noteTurnSender;
	note.call(lifecycle, turn);
}

function activeTurnCount(lifecycle: TsukaimaLifecycle): number {
	return (
		lifecycle as unknown as {
			readonly turnSenders: ReadonlyMap<string, ReadonlyMap<string, unknown>>;
		}
	).turnSenders.size;
}

function completionPrincipalCount(lifecycle: TsukaimaLifecycle): number {
	return (
		lifecycle as unknown as {
			readonly workspaceCompletionPrincipals: ReadonlyMap<string, unknown>;
		}
	).workspaceCompletionPrincipals.size;
}

describe("workspace completion authorization", () => {
	test("admin coding completion persists its owner and keeps admin tool scope", async () => {
		const calls = new Map<string, string>();
		const mcpDecisions: boolean[] = [];
		const sendCalls: string[] = [];
		let completionTurnFinished = false;
		let workspaceSessionId = "";
		let mcpName = "";

		const harness = await beginHarness(async (_input, init) => {
			const request = JSON.parse(String(init?.body ?? "{}")) as WireRequest;
			const task = lastUserText(request);
			const last = request.messages?.at(-1);
			if (!task.includes("[Workspace subagent finished]")) {
				return textResponse("Synthetic unrelated chat reply");
			}
			if (last?.role !== "tool") {
				return toolCallResponse(
					"workspace_status",
					{ sessionId: workspaceSessionId },
					"completion-status-1",
					calls,
				);
			}
			const name = calls.get(last.tool_call_id ?? "");
			if (name === "workspace_status") {
				return toolCallResponse(
					"workspace_send",
					{ sessionId: workspaceSessionId, text: "Synthetic follow-up." },
					"completion-send-1",
					calls,
				);
			}
			if (name === "workspace_send") {
				return toolCallResponse(mcpName, {}, "completion-mcp-1", calls);
			}
			completionTurnFinished = true;
			return textResponse("Synthetic completion handled.");
		});
		try {
			const lifecycle = harness.lifecycle;

			const database = lifecycle.domainDatabase;
			if (database === undefined) throw new Error("Database not ready");
			const session = await seedImChat(lifecycle, "private", "synthetic-admin");
			await lifecycle.updatePluginConfig("onebot-napcat", {
				adminUsers: [session.platformConversationId],
			});
			await lifecycle.conversationPolicy.update({
				conversationId: session.sessionId,
				policy: { sandboxWorkspaceEnabled: true, workspaceDelegationEnabled: true },
				scope: "conversation",
			});
			const spawned = await lifecycle.workspace.spawnFromSession(session.sessionId, {
				requestedBy: `im-admin:${session.platformConversationId}`,
				workspaceKind: "coding",
			});
			workspaceSessionId = spawned.sessionId;
			const [workspaceRow] = await database
				.select({
					ownerUserId: workspaceSessions.ownerUserId,
					workspaceKind: workspaceSessions.workspaceKind,
				})
				.from(workspaceSessions)
				.where(eq(workspaceSessions.id, spawned.sessionId))
				.limit(1);
			expect(workspaceRow).toMatchObject({
				ownerUserId: session.platformConversationId,
				workspaceKind: "coding",
			});

			const mcp = lifecycle.pluginHost.context("mcp");
			if (mcp === undefined) throw new Error("MCP plugin missing");
			mcp.tools.register({
				description: "Probe admin scope during a completion turn",
				execute: async (_input, invocation) => {
					const allowed = isAdminMcpCaller(invocation);
					mcpDecisions.push(allowed);
					return {
						content: [{ text: allowed ? "synthetic admin ok" : "admin_required", type: "text" }],
					};
				},
				name: "mcp.synthetic.completion_probe",
				parameters: { type: "object" },
				policy: { lazy: false },
				requiredPermissions: [],
			});
			mcpName = lifecycle.pluginHost
				.modelToolNames("mcp")
				.find((name) => name.includes("completion_probe"))!;
			expect(mcpName.length).toBeGreaterThan(0);

			// The tool gate is what this test exercises; the workspace transport is a no-op stub so
			// the completion turn never needs a live coding task or worktree.
			const workspaceService = lifecycle.workspace as unknown as {
				sendToWorkspace(input: {
					readonly sessionId: string;
					readonly text: string;
				}): Promise<Record<string, unknown>>;
			};
			workspaceService.sendToWorkspace = async (input) => {
				sendCalls.push(input.sessionId);
				return {
					deliveryMode: "steer",
					messageId: randomUUID(),
					ok: true,
					sessionId: input.sessionId,
				};
			};

			await notifyWorkspaceParent(lifecycle, {
				assistantText: "Synthetic coding workspace finished.",
				sessionId: spawned.sessionId,
				taskId: "synthetic-task",
				workspaceKind: "coding",
			});
			await waitFor(() => (completionTurnFinished ? true : undefined));
			await waitFor(() => (activeTurnCount(lifecycle) === 0 ? true : undefined));

			const audits = await database.select().from(auditLog);
			const statusAudit = audits.find(
				(row) => row.action === "workspace-tool.workspace_status" && row.result === "ok",
			);
			const sendAudit = audits.find(
				(row) => row.action === "workspace-tool.workspace_send" && row.result === "ok",
			);
			expect(statusAudit).toBeDefined();
			expect(sendAudit).toBeDefined();
			expect(auditPayload(statusAudit!)).toMatchObject({
				callerId: session.platformConversationId,
				isAdmin: true,
			});
			expect(auditPayload(sendAudit!)).toMatchObject({
				callerId: session.platformConversationId,
				isAdmin: true,
			});
			expect(sendCalls).toEqual([spawned.sessionId]);
			expect(mcpDecisions).toEqual([true]);
		} finally {
			await harness.dispose();
		}
	}, 20_000);

	test("non-admin sandbox completion binds its owner without admin escalation", async () => {
		const calls = new Map<string, string>();
		let completionTurnFinished = false;
		let sandboxSessionId = "";

		const harness = await beginHarness(async (_input, init) => {
			const request = JSON.parse(String(init?.body ?? "{}")) as WireRequest;
			const task = lastUserText(request);
			const last = request.messages?.at(-1);
			if (!task.includes("[Sandbox workspace finished]")) {
				return textResponse("Synthetic unrelated chat reply");
			}
			if (last?.role !== "tool") {
				return toolCallResponse(
					"sandbox_status",
					{ sessionId: sandboxSessionId },
					"completion-sandbox-1",
					calls,
				);
			}
			const name = calls.get(last.tool_call_id ?? "");
			if (name === "sandbox_status") {
				return toolCallResponse(
					"workspace_status",
					{ sessionId: sandboxSessionId },
					"completion-escalation-1",
					calls,
				);
			}
			completionTurnFinished = true;
			return textResponse("Synthetic sandbox completion handled.");
		});
		try {
			const lifecycle = harness.lifecycle;

			const database = lifecycle.domainDatabase;
			if (database === undefined) throw new Error("Database not ready");
			const session = await seedImChat(lifecycle, "private", "synthetic-owner");
			await lifecycle.conversationPolicy.update({
				conversationId: session.sessionId,
				policy: { sandboxWorkspaceEnabled: true, workspaceDelegationEnabled: true },
				scope: "conversation",
			});
			const spawned = await lifecycle.workspace.spawnFromSession(session.sessionId, {
				requestedBy: `im:${session.platformConversationId}`,
				workspaceKind: "sandbox",
			});
			sandboxSessionId = spawned.sessionId;
			const [workspaceRow] = await database
				.select({
					ownerUserId: workspaceSessions.ownerUserId,
					workspaceKind: workspaceSessions.workspaceKind,
				})
				.from(workspaceSessions)
				.where(eq(workspaceSessions.id, spawned.sessionId))
				.limit(1);
			expect(workspaceRow).toMatchObject({
				ownerUserId: session.platformConversationId,
				workspaceKind: "sandbox",
			});

			await notifyWorkspaceParent(lifecycle, {
				assistantText: "Synthetic sandbox workspace finished.",
				sessionId: spawned.sessionId,
				taskId: "synthetic-task",
				workspaceKind: "sandbox",
			});
			await waitFor(() => (completionTurnFinished ? true : undefined));
			await waitFor(() => (activeTurnCount(lifecycle) === 0 ? true : undefined));

			const audits = await database.select().from(auditLog);
			const sandboxAudit = audits.find(
				(row) => row.action === "sandbox-tool.sandbox_status" && row.result === "ok",
			);
			const escalationAudit = audits.find(
				(row) => row.action === "workspace-tool.workspace_status" && row.result === "denied",
			);
			expect(sandboxAudit).toBeDefined();
			expect(auditPayload(sandboxAudit!)).toMatchObject({
				callerId: session.platformConversationId,
			});
			expect(escalationAudit).toBeDefined();
			expect(escalationAudit?.reason).toBe("admin_required");

			// The completion principal is gone once the turn settled; a later non-admin turn must not
			// inherit the sandbox owner binding either.
			expect(completionPrincipalCount(lifecycle)).toBe(0);
			noteTurnSender(lifecycle, {
				conversationId: session.durableConversationId,
				senderExternalId: "synthetic-later-speaker",
				submissionRequestId: "synthetic-later-turn",
			});
			const denied = await executeTool(
				workspaceToolsExtension(lifecycle),
				"workspace_status",
				{ sessionId: spawned.sessionId },
				session.durableConversationId,
			);
			expect(resultText(denied)).toContain("admin_required");
		} finally {
			await harness.dispose();
		}
	}, 20_000);
});
