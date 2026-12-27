import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
	assertSafeWorktreePath,
	runManagedProcess,
	SCRUBBED_COMMAND_ENV,
	WORKSPACE_DEFAULT_MAX_FILE_BYTES,
	WORKSPACE_DEFAULT_MAX_OUTPUT_BYTES,
	WORKSPACE_DEFAULT_MAX_WRITE_BYTES,
	WORKSPACE_DEFAULT_TIMEOUT_MS,
	type SandboxExecutor,
	type TanStackWorkspaceRunResult,
} from "@tsukaima/coding";
import type {
	PluginImageReference,
	PluginModelProvider,
	PluginWorkspaceArtifact,
	PluginWorkspaceToolHandlers,
	PluginWorkspaceTurnEvent,
} from "@tsukaima/sdk";
import type { MediaKind, MediaService } from "./media-service.ts";

export interface WorkspaceProviderOutputFile {
	readonly fileName: string;
	readonly mediaId: string;
	readonly mimeType: string;
	readonly sizeBytes: number;
}

export type WorkspaceProviderSessionEvent =
	| { readonly type: "turn_start" }
	| {
			readonly message: {
				readonly content: readonly Record<string, unknown>[];
				readonly model: string;
				readonly provider: string;
				readonly role: "assistant";
				readonly timestamp: number;
			};
			readonly type: "message_update" | "message_end";
	  }
	| {
			readonly args?: unknown;
			readonly toolCallId: string;
			readonly toolName: string;
			readonly type: "tool_execution_start";
	  }
	| {
			readonly partialResult?: unknown;
			readonly toolCallId: string;
			readonly type: "tool_execution_update";
	  }
	| {
			readonly isError?: boolean;
			readonly result?: unknown;
			readonly toolCallId: string;
			readonly type: "tool_execution_end";
	  };

export interface WorkspaceProviderSessionHandle {
	readonly abort: () => Promise<void>;
	readonly dispose: () => Promise<void>;
	readonly isStreaming: () => boolean;
	readonly run: (
		prompt: string,
		options?: {
			readonly previousTranscript?: string;
			readonly referenceImages?: readonly PluginImageReference[];
		},
	) => Promise<
		TanStackWorkspaceRunResult & { readonly outputFiles?: readonly WorkspaceProviderOutputFile[] }
	>;
	readonly subscribe: (listener: (event: WorkspaceProviderSessionEvent) => void) => () => void;
}

export interface CreateWorkspaceProviderSessionInput {
	readonly allowedCommands: readonly string[];
	readonly analysisOnly?: boolean;
	readonly cwd: string;
	readonly maxFileBytes?: number;
	readonly maxOutputBytes?: number;
	readonly maxWriteBytes?: number;
	readonly media?: MediaService | undefined;
	readonly modelId: string;
	readonly pathAllowlist: readonly string[];
	readonly provider: PluginModelProvider;
	readonly sandboxExecutor?: (() => Promise<SandboxExecutor>) | undefined;
	readonly sessionId: string;
	readonly systemPrompt: string;
	readonly thinkingLevel?: string | undefined;
	readonly timeoutMs?: number;
	readonly workspaceKind: "coding" | "sandbox";
}

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
	".gif": "image/gif",
	".jpeg": "image/jpeg",
	".jpg": "image/jpeg",
	".png": "image/png",
	".webp": "image/webp",
};

const DANGEROUS_SANDBOX_PERMISSION =
	/\b(?:chmod|chown|container|docker|mount|ssh|sudo|su|useradd|usermod)\b/iu;

function normalizeWorkspaceCandidate(root: string, candidatePath: string): string {
	if (candidatePath.includes("\0")) {
		throw new Error("Workspace path contains a null byte");
	}
	const resolvedRoot = resolve(root);
	const resolvedTarget = isAbsolute(candidatePath)
		? resolve(candidatePath)
		: resolve(resolvedRoot, candidatePath);
	const rel = relative(resolvedRoot, resolvedTarget);
	if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Workspace path "${candidatePath}" escapes ${root}`);
	}
	return rel;
}

function sliceLines(content: string, line?: number, limit?: number): string {
	if (line === undefined && limit === undefined) return content;
	const lines = content.split(/\r?\n/u);
	const start = line !== undefined && line > 0 ? line - 1 : 0;
	const end = limit !== undefined && limit >= 0 ? start + limit : undefined;
	return lines.slice(start, end).join("\n");
}

function isSimpleExecutable(command: string): boolean {
	return command.length > 0 && !command.includes("/") && !command.includes("\\");
}

function createGovernedToolHandlers(
	input: CreateWorkspaceProviderSessionInput,
): PluginWorkspaceToolHandlers {
	const maxFileBytes = input.maxFileBytes ?? WORKSPACE_DEFAULT_MAX_FILE_BYTES;
	const maxWriteBytes = input.maxWriteBytes ?? WORKSPACE_DEFAULT_MAX_WRITE_BYTES;
	const maxOutputBytes = input.maxOutputBytes ?? WORKSPACE_DEFAULT_MAX_OUTPUT_BYTES;
	const timeoutMs = input.timeoutMs ?? WORKSPACE_DEFAULT_TIMEOUT_MS;
	const allowlist = input.pathAllowlist;

	const isOutsideCwd = (candidatePath: string): boolean => {
		const relativeToCwd = relative(resolve(input.cwd), resolve(candidatePath));
		return relativeToCwd.startsWith("..") || isAbsolute(relativeToCwd);
	};

	const resolveAllowedPath = async (candidatePath: string, forWrite: boolean): Promise<string> => {
		if (candidatePath.includes("\0")) {
			throw new Error("Workspace path contains a null byte");
		}
		if (
			input.workspaceKind === "coding" &&
			!forWrite &&
			isAbsolute(candidatePath) &&
			isOutsideCwd(candidatePath)
		) {
			const target = resolve(candidatePath);
			const info = await stat(target).catch(() => undefined);
			if (info === undefined || !info.isFile()) {
				throw new Error(`Workspace path is not a file: ${candidatePath}`);
			}
			if (info.size > maxFileBytes) {
				throw new Error(`File exceeds ${maxFileBytes} bytes: ${candidatePath}`);
			}
			return target;
		}
		const rel = normalizeWorkspaceCandidate(input.cwd, candidatePath);
		if (
			forWrite &&
			input.workspaceKind === "sandbox" &&
			(rel === "inputs" || rel.startsWith("inputs/"))
		) {
			throw new Error("Sandbox inputs/ directory is read-only");
		}
		if (forWrite && input.analysisOnly === true) {
			throw new Error("Workspace is analysis-only; writes are disabled");
		}
		return await assertSafeWorktreePath(input.cwd, allowlist, rel);
	};

	return {
		authorizePermission: async (permission) => {
			const label = `${permission.kind ?? ""} ${permission.title ?? ""}`.trim();
			const isWriteLike =
				permission.kind === "edit" ||
				permission.kind === "write" ||
				permission.kind === "delete" ||
				/\b(?:edit|write|delete|remove|patch|create)\b/iu.test(label);
			const isExecLike =
				permission.kind === "execute" ||
				/\b(?:bash|exec|execute|shell|terminal|command|run)\b/iu.test(label);
			if (input.analysisOnly === true && (isWriteLike || isExecLike)) {
				return false;
			}
			if (input.workspaceKind === "sandbox" && DANGEROUS_SANDBOX_PERMISSION.test(label)) {
				return false;
			}
			if (permission.path !== undefined) {
				try {
					await resolveAllowedPath(permission.path, isWriteLike);
					return true;
				} catch {
					return false;
				}
			}
			return true;
		},
		executeCommand: async (cmd) => {
			if (input.analysisOnly === true) {
				throw new Error("Workspace is analysis-only; command execution is disabled");
			}
			if (input.workspaceKind === "sandbox") {
				if (input.sandboxExecutor === undefined) {
					throw new Error("Sandbox command executor is unavailable");
				}
				if (!isSimpleExecutable(cmd.command)) {
					throw new Error(`Command "${cmd.command}" is not allowed in sandbox`);
				}
				const executor = await input.sandboxExecutor();
				const result = await executor.exec({
					args: cmd.args ?? [],
					command: cmd.command,
					cwd: input.cwd,
					...(cmd.env === undefined ? {} : { env: cmd.env }),
					maxOutputBytes: Math.min(maxOutputBytes, cmd.outputByteLimit ?? maxOutputBytes),
					...(cmd.signal === undefined ? {} : { signal: cmd.signal }),
					timeoutMs,
					writable: true,
				});
				const combined = [result.stdout, result.stderr]
					.filter((part) => part.length > 0)
					.join("\n");
				const truncated = result.stdoutTruncated || result.stderrTruncated;
				if (
					cmd.outputByteLimit !== undefined &&
					Buffer.byteLength(combined) > cmd.outputByteLimit
				) {
					return {
						exitCode: result.exitCode,
						output: Buffer.from(combined).subarray(0, cmd.outputByteLimit).toString("utf8"),
						signal: result.signal,
						truncated: true,
					};
				}
				return {
					exitCode: result.exitCode,
					output: combined,
					signal: result.signal,
					truncated,
				};
			}

			const cwd =
				cmd.cwd === undefined
					? input.cwd
					: resolve(input.cwd, normalizeWorkspaceCandidate(input.cwd, cmd.cwd));
			const realRoot = await realpath(input.cwd);
			const realCwd = await realpath(cwd);
			const relCwd = relative(realRoot, realCwd);
			if (relCwd.startsWith("..") || isAbsolute(relCwd)) {
				throw new Error("Command working directory escapes workspace");
			}
			const result = await runManagedProcess({
				args: cmd.args ?? [],
				command: cmd.command,
				cwd: realCwd,
				env: { ...SCRUBBED_COMMAND_ENV, ...cmd.env },
				maxOutputBytes: Math.min(maxOutputBytes, cmd.outputByteLimit ?? maxOutputBytes),
				...(cmd.signal === undefined ? {} : { signal: cmd.signal }),
				timeoutMs,
			});
			const combined = [result.stdout, result.stderr].filter((part) => part.length > 0).join("\n");
			return {
				exitCode: result.exitCode,
				output: combined,
				signal: result.signal,
				truncated: result.stdoutTruncated || result.stderrTruncated,
			};
		},
		readTextFile: async (req) => {
			const target = await resolveAllowedPath(req.path, false);
			const info = await stat(target);
			if (!info.isFile()) {
				throw new Error(`Workspace path is not a file: ${req.path}`);
			}
			if (info.size > maxFileBytes) {
				throw new Error(`File exceeds ${maxFileBytes} bytes: ${req.path}`);
			}
			const content = await readFile(target, "utf8");
			return { content: sliceLines(content, req.line, req.limit) };
		},
		writeTextFile: async (req) => {
			if (Buffer.byteLength(req.content, "utf8") > maxWriteBytes) {
				throw new Error(`Write exceeds ${maxWriteBytes} bytes`);
			}
			const target = await resolveAllowedPath(req.path, true);
			await mkdir(dirname(target), { recursive: true });
			await writeFile(target, req.content, "utf8");
		},
	};
}

async function loadSandboxReferenceImages(
	sandboxPath: string,
): Promise<readonly PluginImageReference[]> {
	const inputsDir = join(sandboxPath, "inputs");
	const entries = await readdir(inputsDir).catch(() => []);
	const references: PluginImageReference[] = [];
	for (const entry of entries.slice(0, 8)) {
		const mimeType = IMAGE_EXTENSIONS[extname(entry).toLowerCase()];
		if (mimeType === undefined) continue;
		const fullPath = join(inputsDir, entry);
		try {
			const info = await lstat(fullPath);
			if (
				!info.isFile() ||
				info.isSymbolicLink() ||
				info.size <= 0 ||
				info.size > 10 * 1024 * 1024
			) {
				continue;
			}
			const bytes = await readFile(fullPath);
			references.push({ bytes, mimeType });
		} catch {
			// Skip unreadable staged input files.
		}
	}
	return references;
}

function extensionForArtifact(artifact: PluginWorkspaceArtifact): string {
	if (artifact.fileName !== undefined) {
		const ext = extname(artifact.fileName);
		if (ext.length > 0) return ext;
	}
	const mime = artifact.mimeType.split(";")[0]?.trim().toLowerCase();
	switch (mime) {
		case "image/png":
			return ".png";
		case "image/jpeg":
		case "image/jpg":
			return ".jpg";
		case "image/webp":
			return ".webp";
		case "image/gif":
			return ".gif";
		case "video/mp4":
			return ".mp4";
		case "video/webm":
			return ".webm";
		case "video/quicktime":
			return ".mov";
		case "audio/mpeg":
			return ".mp3";
		case "audio/wav":
			return ".wav";
		case "audio/ogg":
			return ".ogg";
		case "audio/mp4":
			return ".m4a";
		default:
			return ".bin";
	}
}

function mediaKindForMime(mimeType: string): MediaKind {
	const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
	if (base.startsWith("image/")) return "image";
	if (base.startsWith("video/")) return "video";
	if (base.startsWith("audio/")) return "audio";
	return "file";
}

function safeArtifactName(raw: string | undefined, fallback: string): string {
	if (raw === undefined) return fallback;
	const base = basename(raw.replaceAll("\\", "/"))
		.replace(/[\p{Cc}]+/gu, "")
		.replace(/[^A-Za-z0-9._-]+/gu, "_")
		.replace(/^\.+/u, "")
		.slice(0, 120);
	return base.length === 0 ? fallback : base;
}

async function persistSandboxArtifacts(
	sandboxPath: string,
	artifacts: readonly PluginWorkspaceArtifact[],
): Promise<void> {
	if (artifacts.length === 0) return;
	const outputDir = join(sandboxPath, "output");
	await mkdir(outputDir, { recursive: true });
	const realOutputDir = await realpath(outputDir);
	const existingEntries = await readdir(realOutputDir).catch(() => []);
	const existingDigests = new Set<string>();
	const usedNames = new Set<string>(existingEntries);
	for (const entry of existingEntries) {
		try {
			const full = join(realOutputDir, entry);
			const info = await lstat(full);
			if (!info.isFile() || info.isSymbolicLink()) continue;
			const bytes = await readFile(full);
			existingDigests.add(createHash("sha256").update(bytes).digest("hex"));
		} catch {
			// Ignore unreadable files while deduplicating.
		}
	}
	let index = 1;
	for (const artifact of artifacts) {
		const digest = createHash("sha256").update(artifact.bytes).digest("hex");
		if (existingDigests.has(digest)) continue;
		existingDigests.add(digest);
		const ext = extensionForArtifact(artifact);
		let candidate = safeArtifactName(artifact.fileName, `acp-output-${index}${ext}`);
		if (extname(candidate).length === 0) candidate = `${candidate}${ext}`;
		while (usedNames.has(candidate)) {
			index += 1;
			const stem = candidate.slice(0, Math.max(1, candidate.length - extname(candidate).length));
			candidate = `${stem}-${index}${extname(candidate) || ext}`;
		}
		usedNames.add(candidate);
		const target = join(realOutputDir, candidate);
		const handle = await open(
			target,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		try {
			await handle.writeFile(artifact.bytes);
		} finally {
			await handle.close().catch(() => undefined);
		}
		index += 1;
	}
}

async function storeCodingArtifacts(
	media: MediaService | undefined,
	sessionId: string,
	artifacts: readonly PluginWorkspaceArtifact[],
): Promise<readonly WorkspaceProviderOutputFile[]> {
	if (media === undefined || artifacts.length === 0) return [];
	const storedFiles: WorkspaceProviderOutputFile[] = [];
	for (const [index, artifact] of artifacts.entries()) {
		const ext = extensionForArtifact(artifact);
		const fileName = safeArtifactName(artifact.fileName, `acp-output-${index + 1}${ext}`);
		const stored = await media.store({
			bytes: artifact.bytes,
			kind: mediaKindForMime(artifact.mimeType),
			metadata: { fileName, workspaceSessionId: sessionId },
			mimeType: artifact.mimeType,
			origin: {
				origin: "outbound_file",
				parameters: { fileName, workspaceSessionId: sessionId },
			},
			source: "generated",
		});
		storedFiles.push({
			fileName,
			mediaId: stored.id,
			mimeType: stored.mimeType,
			sizeBytes: stored.sizeBytes,
		});
	}
	return storedFiles;
}

/**
 * Adapts a `PluginModelProvider.runWorkspaceTurn` executor (such as an ACP CLI provider) to the
 * `WorkspaceNativeRunner` session contract so live snapshots, abort, and artifact delivery match
 * Pi-backed workspaces.
 */
export function createWorkspaceProviderSession(
	input: CreateWorkspaceProviderSessionInput,
): WorkspaceProviderSessionHandle {
	const runWorkspaceTurn = input.provider.runWorkspaceTurn;
	if (runWorkspaceTurn === undefined) {
		throw new Error(`Provider ${input.provider.id} does not support workspace execution`);
	}
	const listeners = new Set<(event: WorkspaceProviderSessionEvent) => void>();
	const toolHandlers = createGovernedToolHandlers(input);
	let activeAbort: AbortController | undefined;
	let streaming = false;

	const emit = (event: WorkspaceProviderSessionEvent): void => {
		for (const listener of listeners) {
			try {
				listener(event);
			} catch {
				// Listener failures must not break workspace execution.
			}
		}
	};

	return {
		abort: async () => {
			activeAbort?.abort();
		},
		dispose: async () => {
			activeAbort?.abort();
			await input.provider.disposeWorkspaceSession?.(input.sessionId);
		},
		isStreaming: () => streaming,
		run: async (prompt, options = {}) => {
			if (streaming) {
				throw new Error("Workspace provider session is already running");
			}
			const controller = new AbortController();
			activeAbort = controller;
			streaming = true;
			let partialText = "";
			let partialThinking = "";
			let sentTurnStart = false;
			const emitMessageUpdate = () => {
				const content: Record<string, unknown>[] = [];
				if (partialThinking.length > 0) {
					content.push({ thinking: partialThinking, type: "thinking" });
				}
				if (partialText.length > 0) {
					content.push({ text: partialText, type: "text" });
				}
				emit({
					message: {
						content,
						model: input.modelId,
						provider: input.provider.id,
						role: "assistant",
						timestamp: Date.now(),
					},
					type: "message_update",
				});
			};
			const ensureTurnStart = () => {
				if (sentTurnStart) return;
				sentTurnStart = true;
				emit({ type: "turn_start" });
			};
			const onEvent = (event: PluginWorkspaceTurnEvent): void => {
				ensureTurnStart();
				switch (event.type) {
					case "thinking_delta":
						partialThinking += event.delta;
						emitMessageUpdate();
						break;
					case "text_delta":
						partialText += event.delta;
						emitMessageUpdate();
						break;
					case "tool_start":
						emit({
							args: event.argumentsText === undefined ? {} : { raw: event.argumentsText },
							toolCallId: event.callId,
							toolName: event.toolName,
							type: "tool_execution_start",
						});
						break;
					case "tool_update":
						emit({
							partialResult: { content: [{ text: event.output, type: "text" }] },
							toolCallId: event.callId,
							type: "tool_execution_update",
						});
						break;
					case "tool_end":
						emit({
							result: { content: [{ text: event.output, type: "text" }] },
							toolCallId: event.callId,
							type: "tool_execution_end",
						});
						break;
				}
			};
			const startedAt = Date.now();
			try {
				ensureTurnStart();
				const loadedImages =
					input.workspaceKind === "sandbox" ? await loadSandboxReferenceImages(input.cwd) : [];
				const referenceImages = [...loadedImages, ...(options.referenceImages ?? [])];
				const result = await runWorkspaceTurn({
					cwd: input.cwd,
					modelId: input.modelId,
					onEvent,
					...(options.previousTranscript === undefined
						? {}
						: { previousTranscript: options.previousTranscript }),
					prompt,
					...(referenceImages.length === 0 ? {} : { referenceImages }),
					sessionKey: input.sessionId,
					signal: controller.signal,
					systemPrompt: input.systemPrompt,
					...(input.thinkingLevel === undefined ? {} : { thinkingLevel: input.thinkingLevel }),
					toolHandlers,
					workspaceKind: input.workspaceKind,
				});
				const finalText = result.assistantText.length > 0 ? result.assistantText : partialText;
				emit({
					message: {
						content: [
							...(partialThinking.length > 0
								? [{ thinking: partialThinking, type: "thinking" }]
								: []),
							...(finalText.length > 0 ? [{ text: finalText, type: "text" }] : []),
						],
						model: result.modelId,
						provider: result.providerId,
						role: "assistant",
						timestamp: Date.now(),
					},
					type: "message_end",
				});
				const combinedArtifacts: PluginWorkspaceArtifact[] = [
					...(result.images ?? []),
					...(result.videos ?? []),
					...(result.audios ?? []),
				];
				let outputFiles: readonly WorkspaceProviderOutputFile[] | undefined;
				if (input.workspaceKind === "sandbox") {
					await persistSandboxArtifacts(input.cwd, combinedArtifacts);
				} else if (combinedArtifacts.length > 0) {
					outputFiles = await storeCodingArtifacts(input.media, input.sessionId, combinedArtifacts);
				}
				return {
					aborted: result.aborted,
					assistantText: finalText,
					durationMs: Date.now() - startedAt,
					...(outputFiles === undefined || outputFiles.length === 0 ? {} : { outputFiles }),
					sessionId: input.sessionId,
					stopReason: result.stopReason,
					toolCalls: result.toolCalls ?? 0,
					toolErrors: result.toolErrors ?? 0,
				};
			} finally {
				streaming = false;
				if (activeAbort === controller) activeAbort = undefined;
			}
		},
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}
