import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
	PluginWorkspaceArtifact,
	PluginWorkspaceTurnEvent,
	PluginWorkspaceTurnRequest,
	PluginWorkspaceTurnResult,
} from "@tsukaima/sdk";
import {
	extractAcpArtifacts,
	type ExtractedAcpArtifact,
	type AcpArtifactUpdateInput,
} from "./artifacts.ts";
import type { ResolvedAcpProfile } from "./config.ts";
import {
	type AcpProcessManager,
	type AcpClientSessionHandlers,
	type AcpManagedClient,
	type AcpPromptParams,
	type AcpSessionHandle,
} from "./process-manager.ts";
import type {
	AcpClientHandlers,
	AcpContentBlock,
	AcpPermissionDecision,
	AcpPermissionOption,
	AcpSessionUpdate,
} from "./protocol.ts";

export const ACP_WORKSPACE_CODING_CAPABILITIES_KEY = "workspace-coding";
export const ACP_WORKSPACE_SANDBOX_CAPABILITIES_KEY = "workspace-sandbox";

export interface AcpWorkspaceModelSelection {
	readonly modelId: string;
	readonly sessionModelId?: string;
}

export interface CreateAcpWorkspaceExecutorOptions {
	readonly processManager: AcpProcessManager;
	readonly profile: ResolvedAcpProfile;
	readonly resolveModel: (requestedModelId: string | undefined) => AcpWorkspaceModelSelection;
}

export interface AcpWorkspaceExecutor {
	disposeAllWorkspaceSessions(): Promise<void>;
	disposeWorkspaceSession(sessionKey: string): Promise<void>;
	runWorkspaceTurn(request: PluginWorkspaceTurnRequest): Promise<PluginWorkspaceTurnResult>;
}

interface WorkspaceSession {
	readonly client: AcpManagedClient;
	readonly cwd: string;
	readonly handle: AcpSessionHandle;
	readonly modelId: string;
	readonly sessionId: string;
	readonly sessionModelId: string | undefined;
	readonly workspaceKind: PluginWorkspaceTurnRequest["workspaceKind"];
	activeTurn: WorkspaceTurnState | undefined;
	closed: boolean;
	terminals: WorkspaceTerminalRegistry;
}

interface WorkspaceTurnState {
	readonly assistantMessages: string[];
	readonly failedToolCalls: Set<string>;
	readonly request: PluginWorkspaceTurnRequest;
	readonly startedToolCalls: Set<string>;
	readonly updates: AcpSessionUpdate[];
	readonly seenUpdates: Set<AcpSessionUpdate>;
}

/** Creates a stateful ACP workspace runner for one resolved profile. */
export function createAcpWorkspaceExecutor(
	options: CreateAcpWorkspaceExecutorOptions,
): AcpWorkspaceExecutor {
	const { processManager, profile, resolveModel } = options;
	const sessions = new Map<string, WorkspaceSession>();

	async function disposeSession(session: WorkspaceSession): Promise<void> {
		if (session.closed) return;
		session.closed = true;
		session.activeTurn = undefined;
		session.terminals.dispose();
		setProtocolHandlers(session.client, session.sessionId, undefined);
		await session.handle.close();
	}

	async function disposeKey(sessionKey: string): Promise<void> {
		const session = sessions.get(sessionKey);
		if (session === undefined) return;
		sessions.delete(sessionKey);
		await disposeSession(session);
	}

	async function createSession(
		request: PluginWorkspaceTurnRequest,
		selection: AcpWorkspaceModelSelection,
	): Promise<WorkspaceSession> {
		let activeSession: WorkspaceSession | undefined;
		const terminals = new WorkspaceTerminalRegistry(
			() => activeSession?.activeTurn?.request,
			request.cwd,
			request.signal,
		);
		const sessionHandlers = createWorkspaceSessionHandlers(
			() => activeSession?.activeTurn,
			() => terminals,
		);
		const capabilitiesKey =
			request.workspaceKind === "coding"
				? ACP_WORKSPACE_CODING_CAPABILITIES_KEY
				: ACP_WORKSPACE_SANDBOX_CAPABILITIES_KEY;
		const handle = await processManager.openSession(profile, {
			capabilitiesKey,
			cwd: request.cwd,
			handlers: sessionHandlers,
			initializeParams: {
				clientCapabilities: {
					fs: { readTextFile: true, writeTextFile: true },
					terminal: true,
				},
			},
			...(request.signal === undefined ? {} : { signal: request.signal }),
		});
		try {
			if (selection.sessionModelId !== undefined && handle.client.setModel !== undefined) {
				await handle.client.setModel({
					modelId: selection.sessionModelId,
					sessionId: handle.sessionId,
				});
			}
			setProtocolHandlers(
				handle.client,
				handle.sessionId,
				createWorkspaceProtocolHandlers(() => activeSession?.activeTurn, terminals),
			);
			activeSession = {
				activeTurn: undefined,
				client: handle.client,
				closed: false,
				cwd: handle.cwd,
				handle,
				modelId: selection.modelId,
				sessionId: handle.sessionId,
				sessionModelId: selection.sessionModelId,
				terminals,
				workspaceKind: request.workspaceKind,
			};
			return activeSession;
		} catch (error) {
			terminals.dispose();
			setProtocolHandlers(handle.client, handle.sessionId, undefined);
			await handle.close();
			throw error;
		}
	}

	async function runWorkspaceTurn(
		request: PluginWorkspaceTurnRequest,
	): Promise<PluginWorkspaceTurnResult> {
		const selection = resolveModel(request.modelId);
		const sessionKey = normalizeSessionKey(request.sessionKey);
		let session = sessionKey === undefined ? undefined : sessions.get(sessionKey);
		if (
			session !== undefined &&
			(!canReuseSession(session, request, selection) || session.closed)
		) {
			if (sessionKey !== undefined) sessions.delete(sessionKey);
			await disposeSession(session);
			session = undefined;
		}

		const fresh = session === undefined;
		if (fresh) {
			if (request.signal?.aborted === true) {
				return emptyResult(selection, profile.providerId, true);
			}
			session = await createSession(request, selection);
			if (sessionKey !== undefined) sessions.set(sessionKey, session);
		}

		if (session === undefined) throw new Error("ACP workspace session failed to start");
		const currentSession: WorkspaceSession = session;

		const state: WorkspaceTurnState = {
			assistantMessages: [],
			failedToolCalls: new Set(),
			request,
			seenUpdates: new Set(),
			startedToolCalls: new Set(),
			updates: [],
		};
		currentSession.activeTurn = state;

		let aborted = request.signal?.aborted === true;
		let stopReason: string | undefined = aborted ? "cancelled" : undefined;
		try {
			const blocks = await buildWorkspacePrompt({
				fresh,
				request,
				session: currentSession,
			});
			if (!aborted) {
				const prompt = workspacePromptParams(
					currentSession.sessionId,
					blocks,
					request.signal,
					(update) => handleWorkspaceUpdate(state, update),
				);
				try {
					const result = await currentSession.client.prompt(prompt);
					stopReason = promptStopReason(result);
					aborted =
						aborted || request.signal?.aborted === true || isCancelledStopReason(stopReason);
				} catch (error) {
					if (!isAbortError(error, request.signal)) throw error;
					aborted = true;
					stopReason = "cancelled";
				}
			}

			const artifacts = await extractWorkspaceArtifacts(
				request,
				state.updates,
				state.assistantMessages.join(""),
			);
			return {
				aborted,
				assistantText: state.assistantMessages.join(""),
				audios: artifacts.audios.map(toWorkspaceArtifact),
				images: artifacts.images.map(toWorkspaceArtifact),
				modelId: selection.modelId,
				providerId: profile.providerId,
				...(stopReason === undefined ? {} : { stopReason }),
				toolCalls: state.startedToolCalls.size,
				toolErrors: state.failedToolCalls.size,
				videos: artifacts.videos.map(toWorkspaceArtifact),
			};
		} catch (error) {
			if (sessionKey !== undefined) {
				await disposeKey(sessionKey);
			}
			throw error;
		} finally {
			currentSession.activeTurn = undefined;
			if (sessionKey === undefined) await disposeSession(currentSession);
		}
	}

	return {
		async disposeAllWorkspaceSessions() {
			await Promise.all([...sessions.keys()].map(disposeKey));
		},
		async disposeWorkspaceSession(sessionKey) {
			await disposeKey(sessionKey);
		},
		runWorkspaceTurn,
	};
}

function normalizeSessionKey(value: string | undefined): string | undefined {
	if (value === undefined || value.length === 0) return undefined;
	return value;
}

function canReuseSession(
	session: WorkspaceSession,
	request: PluginWorkspaceTurnRequest,
	selection: AcpWorkspaceModelSelection,
): boolean {
	return (
		!session.closed &&
		!isClientClosed(session.client) &&
		resolve(session.cwd) === resolve(request.cwd) &&
		session.workspaceKind === request.workspaceKind &&
		session.modelId === selection.modelId &&
		session.sessionModelId === selection.sessionModelId
	);
}

function isClientClosed(client: AcpManagedClient): boolean {
	return client.closed === true || client.isClosed?.() === true;
}

function createWorkspaceSessionHandlers(
	getTurn: () => WorkspaceTurnState | undefined,
	getTerminals: () => WorkspaceTerminalRegistry,
): AcpClientSessionHandlers {
	return {
		createTerminal: (params) => getTerminals().create(params),
		killTerminal: (params) => getTerminals().kill(params),
		onPermissionRequest: (params) => decideWorkspacePermission(getTurn(), params),
		onSessionUpdate: (notification) => {
			const update = readSessionUpdate(notification);
			const turn = getTurn();
			if (turn !== undefined && update !== undefined) handleWorkspaceUpdate(turn, update);
		},
		readTextFile: async (params) => ({
			content: await readWorkspaceFile(getTurn(), params),
		}),
		releaseTerminal: (params) => getTerminals().release(params),
		requestPermission: (params) => decideWorkspacePermission(getTurn(), params),
		sessionUpdate: (notification) => {
			const update = readSessionUpdate(notification);
			const turn = getTurn();
			if (turn !== undefined && update !== undefined) handleWorkspaceUpdate(turn, update);
		},
		terminalOutput: (params) => getTerminals().output(params),
		waitForTerminalExit: (params) => getTerminals().waitForExit(params),
		writeTextFile: async (params) => await writeWorkspaceFile(getTurn(), params),
	};
}

function createWorkspaceProtocolHandlers(
	getTurn: () => WorkspaceTurnState | undefined,
	terminals: WorkspaceTerminalRegistry,
): AcpClientHandlers {
	return {
		onFsRead: async (params) => ({ content: await readWorkspaceFile(getTurn(), params) }),
		onFsWrite: async (params) => {
			await writeWorkspaceFile(getTurn(), params);
		},
		onPermissionRequest: (params) => decideWorkspacePermission(getTurn(), params),
		onTerminal: async (params) => await terminals.handleProtocolRequest(params),
	};
}

function setProtocolHandlers(
	client: AcpManagedClient,
	sessionId: string,
	handlers: AcpClientHandlers | undefined,
): void {
	const maybe = client as AcpManagedClient & {
		setSessionHandlers?: (sessionId: string, handlers: AcpClientHandlers | undefined) => void;
	};
	maybe.setSessionHandlers?.(sessionId, handlers);
}

interface WorkspacePromptRequest extends AcpPromptParams {
	readonly onUpdate?: (update: AcpSessionUpdate) => void;
	readonly signal?: AbortSignal;
}

function workspacePromptParams(
	sessionId: string,
	prompt: readonly AcpContentBlock[],
	signal: AbortSignal | undefined,
	onUpdate: (update: AcpSessionUpdate) => void,
): WorkspacePromptRequest {
	return {
		onUpdate,
		prompt,
		sessionId,
		...(signal === undefined ? {} : { signal }),
	};
}

function promptStopReason(result: unknown): string | undefined {
	if (!isRecord(result)) return undefined;
	return typeof result.stopReason === "string" ? result.stopReason : undefined;
}

function isCancelledStopReason(stopReason: string | undefined): boolean {
	return stopReason === "cancelled" || stopReason === "canceled";
}

function isAbortError(error: unknown, signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true || (error instanceof Error && error.name === "AbortError");
}

function emptyResult(
	selection: AcpWorkspaceModelSelection,
	providerId: string,
	aborted: boolean,
): PluginWorkspaceTurnResult {
	return {
		aborted,
		assistantText: "",
		audios: [],
		images: [],
		modelId: selection.modelId,
		providerId,
		stopReason: "cancelled",
		toolCalls: 0,
		toolErrors: 0,
		videos: [],
	};
}

function handleWorkspaceUpdate(state: WorkspaceTurnState, update: AcpSessionUpdate): void {
	if (state.seenUpdates.has(update)) return;
	state.seenUpdates.add(update);
	state.updates.push(update);

	switch (update.sessionUpdate) {
		case "agent_thought_chunk": {
			const delta = updateText(update);
			if (delta.length > 0) {
				emitWorkspaceEvent(state.request, { delta, type: "thinking_delta" });
			}
			return;
		}
		case "agent_message_chunk": {
			const delta = updateText(update);
			if (delta.length === 0) return;
			state.assistantMessages.push(delta);
			emitWorkspaceEvent(state.request, { delta, type: "text_delta" });
			return;
		}
		case "tool_call": {
			const callId = toolCallId(update);
			if (callId === undefined || state.startedToolCalls.has(callId)) return;
			state.startedToolCalls.add(callId);
			const argumentsText = toolArgumentsText(update.rawInput);
			emitWorkspaceEvent(state.request, {
				callId,
				...(argumentsText === undefined ? {} : { argumentsText }),
				toolName: toolName(update),
				type: "tool_start",
			});
			return;
		}
		case "tool_call_update": {
			const callId = toolCallId(update);
			if (callId === undefined) return;
			const output = toolOutputText(update);
			if (isTerminalToolStatus(update.status)) {
				if (update.status === "failed" || update.status === "error") {
					state.failedToolCalls.add(callId);
				}
				emitWorkspaceEvent(state.request, {
					callId,
					output,
					type: "tool_end",
				});
				return;
			}
			emitWorkspaceEvent(state.request, {
				callId,
				output,
				type: "tool_update",
			});
			return;
		}
	}
}

function emitWorkspaceEvent(
	request: PluginWorkspaceTurnRequest,
	event: PluginWorkspaceTurnEvent,
): void {
	try {
		request.onEvent?.(event);
	} catch {
		// A host event callback must not break the ACP turn.
	}
}

function toolCallId(update: AcpSessionUpdate): string | undefined {
	return typeof update.toolCallId === "string" && update.toolCallId.length > 0
		? update.toolCallId
		: undefined;
}

function toolName(update: AcpSessionUpdate): string {
	for (const value of [update.title, update.name, update.kind]) {
		if (typeof value === "string" && value.length > 0) return value;
	}
	return update.toolCallId ?? "unknown-tool";
}

function toolArgumentsText(value: unknown): string | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value);
	} catch {
		return String(value);
	}
}

function toolOutputText(update: AcpSessionUpdate): string {
	for (const value of [update.output, update.rawOutput]) {
		if (typeof value === "string") return value;
	}
	let text = "";
	for (const block of contentBlocks(update.content)) {
		if (block.type === "text") text += block.text;
	}
	if (text.length > 0) return text;
	const error = update.error;
	if (typeof error === "string") return error;
	for (const value of [update.output, update.rawOutput]) {
		if (value === undefined) continue;
		try {
			return JSON.stringify(value);
		} catch {
			return String(value);
		}
	}
	return "";
}

function isTerminalToolStatus(status: string | undefined): boolean {
	return (
		status === "completed" || status === "failed" || status === "cancelled" || status === "error"
	);
}

function updateText(update: AcpSessionUpdate): string {
	let text = typeof update.text === "string" ? update.text : "";
	for (const block of contentBlocks(update.content)) {
		if (block.type === "text") text += block.text;
	}
	return text;
}

function contentBlocks(content: AcpSessionUpdate["content"]): readonly AcpContentBlock[] {
	if (content === undefined) return [];
	return Array.isArray(content)
		? (content as readonly AcpContentBlock[])
		: [content as AcpContentBlock];
}

function readSessionUpdate(notification: unknown): AcpSessionUpdate | undefined {
	if (!isRecord(notification)) return undefined;
	const update = notification.update;
	return isRecord(update) ? (update as unknown as AcpSessionUpdate) : undefined;
}

async function buildWorkspacePrompt(input: {
	readonly fresh: boolean;
	readonly request: PluginWorkspaceTurnRequest;
	readonly session: WorkspaceSession;
}): Promise<readonly AcpContentBlock[]> {
	const { fresh, request, session } = input;
	const sections: string[] = [];
	if (fresh && request.systemPrompt !== undefined && request.systemPrompt.length > 0) {
		sections.push(request.systemPrompt);
	}
	if (fresh && request.previousTranscript !== undefined && request.previousTranscript.length > 0) {
		sections.push(`Previous transcript:\n${request.previousTranscript}`);
	}
	if (request.prompt.length > 0) sections.push(request.prompt);

	const supportsImages = session.handle.promptCapabilities?.image !== false;
	const blocks: AcpContentBlock[] = [];
	if (sections.length > 0) blocks.push({ text: sections.join("\n\n"), type: "text" });

	if (request.referenceImages !== undefined && request.referenceImages.length > 0) {
		if (request.workspaceKind === "sandbox") {
			const staged = await stageWorkspaceInputs(request);
			if (staged.length > 0) {
				blocks.push({
					text: `Reference images are staged under inputs/: ${staged.join(", ")}.`,
					type: "text",
				});
			}
		}
		if (supportsImages) {
			for (const image of request.referenceImages) {
				blocks.push({
					data: Buffer.from(image.bytes).toString("base64"),
					mimeType: image.mimeType,
					type: "image",
				});
			}
		}
	}

	if (blocks.length === 0) blocks.push({ text: "", type: "text" });
	return blocks;
}

async function stageWorkspaceInputs(request: PluginWorkspaceTurnRequest): Promise<string[]> {
	if (request.referenceImages === undefined || request.referenceImages.length === 0) return [];
	const inputDir = join(request.cwd, "inputs");
	await mkdir(inputDir, { recursive: true });
	const realCwd = await realpath(request.cwd);
	const realInputDir = await realpath(inputDir);
	if (!isStrictlyInside(realCwd, realInputDir)) {
		throw new Error("ACP workspace refused to stage inputs outside the working directory");
	}
	const existing = (await readdir(realInputDir).catch(() => [])).filter(
		(name) => name.length > 0 && !name.startsWith("."),
	);
	if (existing.length > 0) {
		return existing;
	}
	const names: string[] = [];
	for (const [index, image] of request.referenceImages.entries()) {
		const name = `reference-${index}.${imageExtension(image.mimeType)}`;
		await writeFile(join(inputDir, name), image.bytes);
		names.push(name);
	}
	return names;
}

function imageExtension(mimeType: string): string {
	switch (mimeType.split(";")[0]?.trim().toLowerCase()) {
		case "image/gif":
			return "gif";
		case "image/jpeg":
		case "image/jpg":
			return "jpg";
		case "image/webp":
			return "webp";
		default:
			return "png";
	}
}

async function readWorkspaceFile(
	turn: WorkspaceTurnState | undefined,
	params: unknown,
): Promise<string> {
	const request = requireTurnRequest(turn);
	const parsed = parseFileRequest(params);
	const path = await resolveWorkspacePath(request.cwd, parsed.path, "read");
	const handler = request.toolHandlers?.readTextFile;
	if (handler === undefined) {
		throw new Error("ACP workspace readTextFile is not available");
	}
	const result = await handler({
		path,
		...(parsed.line === undefined ? {} : { line: parsed.line }),
		...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
	});
	return result.content;
}

async function writeWorkspaceFile(
	turn: WorkspaceTurnState | undefined,
	params: unknown,
): Promise<void> {
	const request = requireTurnRequest(turn);
	const parsed = parseFileRequest(params);
	if (typeof parsed.content !== "string") {
		throw new Error("ACP workspace writeTextFile requires content");
	}
	const path = await resolveWorkspacePath(request.cwd, parsed.path, "write");
	if (request.workspaceKind === "sandbox" && (await isInsideInputs(request.cwd, path))) {
		throw new Error("ACP workspace writes cannot modify staged inputs");
	}
	const handler = request.toolHandlers?.writeTextFile;
	if (handler === undefined) {
		throw new Error("ACP workspace writeTextFile is not available");
	}
	await handler({ content: parsed.content, path });
}

function parseFileRequest(params: unknown): {
	readonly content?: string;
	readonly limit?: number;
	readonly line?: number;
	readonly path: string;
} {
	if (!isRecord(params)) throw new Error("Invalid ACP workspace filesystem request");
	const path = params.path;
	if (typeof path !== "string" || path.length === 0) {
		throw new Error("Invalid ACP workspace filesystem path");
	}
	const line = readPositiveInteger(params.line);
	const limit = readPositiveInteger(params.limit);
	return {
		...(typeof params.content === "string" ? { content: params.content } : {}),
		...(limit === undefined ? {} : { limit }),
		...(line === undefined ? {} : { line }),
		path,
	};
}

function readPositiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function requireTurnRequest(turn: WorkspaceTurnState | undefined): PluginWorkspaceTurnRequest {
	if (turn === undefined) throw new Error("ACP workspace session is not handling a turn");
	return turn.request;
}

async function resolveWorkspacePath(
	cwd: string,
	candidate: string,
	mode: "read" | "write",
): Promise<string> {
	const rawRoot = resolve(cwd);
	let root: string;
	try {
		root = await realpath(rawRoot);
	} catch {
		throw new Error("ACP workspace root is unavailable");
	}
	const target = resolve(rawRoot, candidate);
	let probe = target;
	while (true) {
		try {
			const realProbe = await realpath(probe);
			const realTarget = probe === target ? realProbe : join(realProbe, relative(probe, target));
			if (!isStrictlyInside(root, realTarget) && realTarget !== root) {
				throw new Error("ACP workspace rejected a path outside the working directory");
			}
			if (mode === "read" && !isInsideOrEqual(root, realTarget)) {
				throw new Error("ACP workspace rejected a path outside the working directory");
			}
			return realTarget;
		} catch (error) {
			if (error instanceof Error && error.message.startsWith("ACP workspace rejected")) {
				throw error;
			}
			const parent = dirname(probe);
			if (parent === probe) {
				throw new Error("ACP workspace rejected a path outside the working directory", {
					cause: error,
				});
			}
			probe = parent;
		}
	}
}

async function isInsideInputs(cwd: string, candidate: string): Promise<boolean> {
	const root = resolve(cwd, "inputs");
	let realRoot = root;
	try {
		realRoot = await realpath(root);
	} catch {
		const realCwd = await realpath(cwd);
		realRoot = join(realCwd, "inputs");
	}
	return candidate === realRoot || isStrictlyInside(realRoot, candidate);
}

function isInsideOrEqual(root: string, candidate: string): boolean {
	return candidate === root || isStrictlyInside(root, candidate);
}

function isStrictlyInside(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function decideWorkspacePermission(
	turn: WorkspaceTurnState | undefined,
	rawRequest: unknown,
): Promise<AcpPermissionDecision> {
	const request = turn?.request;
	if (request === undefined || !isRecord(rawRequest)) return { outcome: "cancelled" };
	const toolCall = isRecord(rawRequest.toolCall) ? rawRequest.toolCall : undefined;
	if (toolCall === undefined) return { outcome: "cancelled" };
	const kind = typeof toolCall.kind === "string" ? toolCall.kind : undefined;
	const title = typeof toolCall.title === "string" ? toolCall.title : undefined;
	const rawInput = toolCall.rawInput;
	const path = findPermissionPath(rawInput) ?? findPermissionPath(toolCall);
	let allowed = false;
	try {
		allowed =
			(await request.toolHandlers?.authorizePermission?.({
				...(kind === undefined ? {} : { kind }),
				...(path === undefined ? {} : { path }),
				...(rawInput === undefined ? {} : { rawInput }),
				...(title === undefined ? {} : { title }),
			})) === true;
	} catch {
		return { outcome: "cancelled" };
	}
	if (!allowed) return { outcome: "cancelled" };
	const optionId = findAllowOption(rawRequest.options);
	return optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId };
}

function findPermissionPath(value: unknown, depth = 0): string | undefined {
	if (depth > 3 || !isRecord(value)) return undefined;
	for (const key of ["path", "filePath", "file", "filename", "target", "destination"]) {
		const entry = value[key];
		if (typeof entry === "string" && entry.trim().length > 0) return entry;
	}
	for (const entry of Object.values(value)) {
		const nested = findPermissionPath(entry, depth + 1);
		if (nested !== undefined) return nested;
	}
	return undefined;
}

function findAllowOption(options: unknown): string | undefined {
	if (!Array.isArray(options)) return undefined;
	const records = options.filter(isRecord) as unknown as readonly AcpPermissionOption[];
	const byKind = (kind: string): AcpPermissionOption | undefined =>
		records.find((option) => option.kind === kind);
	const allowed =
		byKind("allow_once") ??
		byKind("allow_always") ??
		records.find(
			(option) => typeof option.kind === "string" && /\b(?:allow|approve)\b/iu.test(option.kind),
		) ??
		records.find(
			(option) =>
				typeof option.name === "string" && /\b(?:allow|approve|accept|yes)\b/iu.test(option.name),
		);
	return allowed !== undefined && typeof allowed.optionId === "string"
		? allowed.optionId
		: undefined;
}

interface TerminalResult {
	readonly exitCode: number | null;
	readonly output: string;
	readonly signal?: string | null;
	readonly truncated?: boolean;
}

interface TerminalEntry {
	readonly controller: AbortController;
	readonly id: string;
	promise: Promise<TerminalResult>;
	cleanup: (() => void) | undefined;
	result: TerminalResult | undefined;
}

class WorkspaceTerminalRegistry {
	readonly #cwd: string;
	readonly #entries = new Map<string, TerminalEntry>();
	readonly #getRequest: () => PluginWorkspaceTurnRequest | undefined;
	readonly #initialSignal: AbortSignal | undefined;
	#nextId = 0;

	constructor(
		getRequest: () => PluginWorkspaceTurnRequest | undefined,
		cwd: string,
		signal: AbortSignal | undefined,
	) {
		this.#getRequest = getRequest;
		this.#cwd = resolve(cwd);
		this.#initialSignal = signal;
	}

	async create(params: unknown): Promise<{ readonly terminalId: string }> {
		const request = this.#getRequest();
		const handler = request?.toolHandlers?.executeCommand;
		if (request === undefined || handler === undefined) {
			throw new Error("ACP workspace terminal execution is not available");
		}
		const parsed = parseTerminalCreate(params);
		const cwd =
			parsed.cwd === undefined
				? this.#cwd
				: await resolveWorkspacePath(this.#cwd, parsed.cwd, "read");
		const id = `terminal-${(this.#nextId += 1)}`;
		const controller = new AbortController();
		const cleanup = linkAbortSignal(request.signal ?? this.#initialSignal, controller);
		const entry: TerminalEntry = {
			cleanup,
			controller,
			id,
			promise: Promise.resolve({
				exitCode: 1,
				output: "ACP terminal did not start",
			}),
			result: undefined,
		};
		entry.promise = (async () => {
			try {
				const result = await handler({
					args: parsed.args,
					command: parsed.command,
					cwd,
					...(parsed.env === undefined ? {} : { env: parsed.env }),
					...(parsed.outputByteLimit === undefined
						? {}
						: { outputByteLimit: parsed.outputByteLimit }),
					signal: controller.signal,
				});
				const output = truncateTerminalOutput(result.output, parsed.outputByteLimit);
				const normalized: TerminalResult = {
					exitCode: result.exitCode,
					output: output.value,
					...(result.signal === undefined ? {} : { signal: result.signal }),
					...(output.truncated || result.truncated === true ? { truncated: true } : {}),
				};
				entry.result = normalized;
				return normalized;
			} catch (error) {
				const output = truncateTerminalOutput(errorMessage(error), parsed.outputByteLimit);
				const aborted = controller.signal.aborted;
				const failed: TerminalResult = {
					exitCode: aborted ? null : 1,
					output: output.value,
					...(aborted ? { signal: "SIGTERM" } : {}),
					...(output.truncated ? { truncated: true } : {}),
				};
				entry.result = failed;
				return failed;
			} finally {
				entry.cleanup?.();
				entry.cleanup = undefined;
			}
		})();
		this.#entries.set(id, entry);
		return { terminalId: id };
	}

	async kill(params: unknown): Promise<null> {
		const entry = this.#entry(params);
		entry.controller.abort();
		return null;
	}

	async output(params: unknown): Promise<{
		readonly exitStatus?: { readonly exitCode?: number | null; readonly signal?: string | null };
		readonly output: string;
		readonly truncated: boolean;
	}> {
		const entry = this.#entry(params);
		const result = entry.result;
		return {
			output: result?.output ?? "",
			truncated: result?.truncated === true,
			...(result === undefined
				? {}
				: {
						exitStatus: {
							exitCode: result.exitCode,
							...(result.signal === undefined ? {} : { signal: result.signal }),
						},
					}),
		};
	}

	async waitForExit(params: unknown): Promise<{
		readonly exitCode: number | null;
		readonly signal: string | null;
	}> {
		const entry = this.#entry(params);
		const result = await entry.promise;
		return {
			exitCode: result.exitCode,
			signal: result.signal ?? null,
		};
	}

	async release(params: unknown): Promise<null> {
		const entry = this.#entry(params);
		entry.controller.abort();
		this.#entries.delete(entry.id);
		return null;
	}

	async handleProtocolRequest(request: unknown): Promise<unknown> {
		if (!isRecord(request) || typeof request.method !== "string") {
			throw new Error("Invalid ACP workspace terminal request");
		}
		switch (request.method) {
			case "terminal/create":
				return await this.create(request.params);
			case "terminal/output":
				return await this.output(request.params);
			case "terminal/wait_for_exit":
				return await this.waitForExit(request.params);
			case "terminal/kill":
				return await this.kill(request.params);
			case "terminal/release":
				return await this.release(request.params);
			default:
				throw new Error(`Unsupported ACP workspace terminal method: ${request.method}`);
		}
	}

	dispose(): void {
		for (const entry of this.#entries.values()) {
			entry.controller.abort();
			entry.cleanup?.();
			entry.cleanup = undefined;
		}
		this.#entries.clear();
	}

	#entry(params: unknown): TerminalEntry {
		if (!isRecord(params) || typeof params.terminalId !== "string") {
			throw new Error("Invalid ACP workspace terminal id");
		}
		const entry = this.#entries.get(params.terminalId);
		if (entry === undefined) {
			throw new Error(`Unknown ACP workspace terminal: ${params.terminalId}`);
		}
		return entry;
	}
}

function parseTerminalCreate(params: unknown): {
	readonly args?: readonly string[] | undefined;
	readonly command: string;
	readonly cwd?: string | undefined;
	readonly env?: Readonly<Record<string, string>> | undefined;
	readonly outputByteLimit?: number | undefined;
} {
	if (!isRecord(params) || typeof params.command !== "string" || params.command.length === 0) {
		throw new Error("Invalid ACP workspace terminal command");
	}
	const args = Array.isArray(params.args)
		? params.args.filter((entry): entry is string => typeof entry === "string")
		: undefined;
	const cwd = typeof params.cwd === "string" && params.cwd.length > 0 ? params.cwd : undefined;
	const env = readTerminalEnv(params.env);
	const outputByteLimit =
		typeof params.outputByteLimit === "number" &&
		Number.isInteger(params.outputByteLimit) &&
		params.outputByteLimit > 0
			? params.outputByteLimit
			: undefined;
	return {
		...(args === undefined ? {} : { args }),
		command: params.command,
		...(cwd === undefined ? {} : { cwd }),
		...(env === undefined ? {} : { env }),
		...(outputByteLimit === undefined ? {} : { outputByteLimit }),
	};
}

function readTerminalEnv(value: unknown): Readonly<Record<string, string>> | undefined {
	if (!Array.isArray(value)) return undefined;
	const env: Record<string, string> = {};
	for (const entry of value) {
		if (!isRecord(entry)) continue;
		if (typeof entry.name !== "string" || typeof entry.value !== "string") continue;
		env[entry.name] = entry.value;
	}
	return Object.keys(env).length === 0 ? undefined : env;
}

function truncateTerminalOutput(
	value: string,
	limit: number | undefined,
): { readonly truncated: boolean; readonly value: string } {
	if (limit === undefined || value.length <= limit) return { truncated: false, value };
	return { truncated: true, value: value.slice(-limit) };
}

function linkAbortSignal(signal: AbortSignal | undefined, target: AbortController): () => void {
	if (signal === undefined) return () => {};
	if (signal.aborted) {
		target.abort();
		return () => {};
	}
	const onAbort = (): void => target.abort();
	signal.addEventListener("abort", onAbort, { once: true });
	return () => signal.removeEventListener("abort", onAbort);
}

async function extractWorkspaceArtifacts(
	request: PluginWorkspaceTurnRequest,
	updates: readonly AcpSessionUpdate[],
	assistantText: string,
) {
	return await extractAcpArtifacts({
		artifactDir: request.cwd,
		assistantText,
		updates: toArtifactUpdates(updates),
		...(request.workspaceKind === "sandbox"
			? {
					excludedDirectories: [join(resolve(request.cwd), "inputs")],
					scanMode: "workspace-sandbox" as const,
				}
			: {
					scanMode: "none" as const,
				}),
	});
}

function toWorkspaceArtifact(artifact: ExtractedAcpArtifact): PluginWorkspaceArtifact {
	return {
		bytes: artifact.bytes,
		...(artifact.fileName === undefined ? {} : { fileName: artifact.fileName }),
		mimeType: artifact.mimeType,
	};
}

function toArtifactUpdates(
	updates: readonly AcpSessionUpdate[],
): readonly AcpArtifactUpdateInput[] {
	const result: AcpArtifactUpdateInput[] = [];
	for (const update of updates) {
		const content = toArtifactContent(update.content);
		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			if (content.length > 0) {
				result.push({
					content,
					type: update.sessionUpdate === "tool_call" ? "tool_call" : "tool_call_update",
				});
			}
			continue;
		}
		result.push(...content);
	}
	return result;
}

function toArtifactContent(
	content: AcpSessionUpdate["content"],
): readonly AcpArtifactUpdateInput[] {
	const result: AcpArtifactUpdateInput[] = [];
	for (const block of contentBlocks(content)) {
		if (block.type === "image" || block.type === "audio") {
			result.push({ data: block.data, mimeType: block.mimeType, type: block.type });
			continue;
		}
		if (block.type === "resource") {
			result.push({ resource: block.resource, type: "resource" });
			continue;
		}
		if (block.type === "resource_link") {
			result.push({
				...(block.name === undefined ? {} : { name: block.name }),
				...(block.mimeType === undefined ? {} : { mimeType: block.mimeType }),
				type: "resource_link",
				uri: block.uri,
			});
		}
	}
	return result;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
