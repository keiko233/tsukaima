import { constants as fsConstants, promises as fs } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { runManagedProcess } from "@tsukaima/coding";
import type {
	AuthChain,
	DurableToolRegistration,
	JsonObject,
	JsonValue,
	ToolGateRequest,
	ToolPolicyGate,
} from "@tsukaima/core";
import { buildAdminCommandEnv } from "./admin-command-env.ts";
import {
	guardAdminHostExec,
	redactAdminHostOutput,
	redactCommandForAudit,
} from "./admin-host-guard.ts";
import type { Logger } from "../logging.ts";
import {
	LOCAL_MEDIA_READ_HINT,
	readLocalMediaFile,
	type LocalMediaRead,
} from "./local-media-file.ts";
import type { MediaService } from "./media-service.ts";
import { readTextFilePage, type TextFilePage } from "./text-file-page.ts";
import {
	adaptDurableToolRegistration,
	type AdaptedToolContentPart,
} from "./tool-registration-adapter.ts";

export const ADMIN_HOST_TOOL_NAME = "admin_host";

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_COMMAND_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
/** Text returned by one read unless the call asks for more, so a large file cannot fill the context. */
const DEFAULT_TEXT_PAGE_BYTES = 64 * 1024;
const DEFAULT_MAX_LIST_ENTRIES = 1_000;

const ADMIN_HOST_DESCRIPTION = [
	"Admin-only host access: run a command (action=exec), or read, write, and list files (action=read|write|list) within the allowed host directories. Relative paths and commands start in the persistent mcp/ data directory.",
	"exec runs one command through bash; output is bounded and the command is killed after timeoutMs. Store downloaded Agent Skills under ../skills/<name>/ and local stdio MCP servers, virtualenvs, or binaries under <name>/ or bin/ (which is on PATH), never in the repository checkout. In container deployments the process runs unprivileged without apt-get and system pip is externally-managed, so install Python CLIs via uv tool install or a virtualenv and standalone binaries into bin/.",
	"read returns UTF-8 text, 64 KiB at a time unless maxBytes says otherwise; when the result has nextOffset, continue with offset=nextOffset. A negative offset counts from the end, for example to see the end of a log.",
	LOCAL_MEDIA_READ_HINT,
	"write creates missing parent directories.",
	"Never read or query Tsukaima's internal SQLite databases (domain.sqlite, durable.sqlite, cache.sqlite, plugins/*.sqlite) or probe channel tokens to bypass plugin tools; use dedicated tools such as onebot-napcat_listMembers, onebot-napcat_send (with mention/mentions), history_search, memory_recall, and admin_config.",
].join(" ");

export interface AdminHostToolOptions {
	readonly allowedRoots?: readonly string[] | undefined;
	readonly commandTimeoutMs?: number | undefined;
	/** Server data directory, exported to commands as `TSUKAIMA_DATA_DIR`. */
	readonly dataDir?: string | undefined;
	readonly gate: ToolPolicyGate;
	readonly logger: Logger;
	readonly maxCommandTimeoutMs?: number | undefined;
	readonly maxFileBytes?: number | undefined;
	readonly maxListEntries?: number | undefined;
	readonly maxOutputBytes?: number | undefined;
	/** Stores media files opened by `action=read` so other media tools can use them. */
	readonly media?: MediaService | undefined;
	readonly resolveAuthChain: (durableConversationId: string) => Promise<AuthChain>;
	/** Directory that relative paths and commands start in; the first allowed root by default. */
	readonly root?: string | undefined;
}

function positiveInteger(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 1
		? Math.trunc(value)
		: fallback;
}

function sanitizeHostArgs(args: Readonly<JsonObject>): JsonValue {
	const action = typeof args.action === "string" ? args.action : "unknown";
	const out: Record<string, JsonValue> = { action };
	if (typeof args.path === "string") out.path = args.path.slice(0, 240);
	if (typeof args.cwd === "string") out.cwd = args.cwd.slice(0, 240);
	if (typeof args.page === "number") out.page = args.page;
	if (typeof args.mode === "string") out.mode = args.mode;
	if (typeof args.command === "string") out.command = redactCommandForAudit(args.command);
	if (typeof args.content === "string") out.contentBytes = Buffer.byteLength(args.content, "utf8");
	return out;
}

function isWithinRoot(realRoot: string, candidate: string): boolean {
	const rel = relative(realRoot, candidate);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function resolveDeepestRealAncestor(targetPath: string): Promise<{
	readonly realAncestor: string;
	readonly remaining: readonly string[];
}> {
	const remaining: string[] = [];
	let current = resolve(targetPath);
	while (true) {
		try {
			const realAncestor = await fs.realpath(current);
			return { realAncestor, remaining: remaining.toReversed() };
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT") throw error;
			const parent = dirname(current);
			if (parent === current) {
				throw new Error(`Cannot resolve existing ancestor for ${targetPath}`, { cause: error });
			}
			remaining.push(current.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
			current = parent;
		}
	}
}

/**
 * Resolves a path strictly within allowedRoots, walking up to the deepest existing ancestor via
 * fs.realpath so symlinked intermediate directories cannot escape confinement even when creating
 * nested non-existent files or directories.
 */
export async function resolveConfinedHostPath(
	requestedPath: string,
	baseRoot: string,
	allowedRoots: readonly string[],
): Promise<string> {
	if (requestedPath.includes("\0")) {
		throw new Error("Path contains NUL byte");
	}
	const realRoots = await Promise.all(
		allowedRoots.map(async (r) => {
			try {
				return await fs.realpath(resolve(r));
			} catch {
				return resolve(r);
			}
		}),
	);
	const resolvedBase = await fs.realpath(resolve(baseRoot)).catch(() => resolve(baseRoot));
	const candidate = isAbsolute(requestedPath)
		? resolve(requestedPath)
		: resolve(resolvedBase, requestedPath);

	const { realAncestor, remaining } = await resolveDeepestRealAncestor(candidate);
	const finalPath = remaining.length === 0 ? realAncestor : join(realAncestor, ...remaining);

	const allowed = realRoots.some(
		(root) => isWithinRoot(root, realAncestor) && isWithinRoot(root, finalPath),
	);
	if (!allowed) {
		throw new Error(`Path "${requestedPath}" is outside allowed roots`);
	}
	return finalPath;
}

async function readNoFollow(
	filePath: string,
	text: { readonly maxBytes: number; readonly offset: number },
	scope: {
		readonly conversationId: string;
		readonly media: MediaService | undefined;
		readonly page: number;
	},
): Promise<LocalMediaRead | TextFilePage> {
	const handle = await fs.open(filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error("Target path is not a regular file");
		const opened = await readLocalMediaFile({
			...scope,
			handle,
			path: filePath,
			sizeBytes: stat.size,
		});
		if (opened !== undefined) return opened;
		return await readTextFilePage(handle, { ...text, sizeBytes: stat.size });
	} finally {
		await handle.close();
	}
}

async function writeNoFollow(
	filePath: string,
	content: string,
	mode: "overwrite" | "append",
	maxBytes: number,
): Promise<number> {
	const byteLength = Buffer.byteLength(content, "utf8");
	if (byteLength > maxBytes) {
		throw new Error(`Content exceeds maxFileBytes (${maxBytes})`);
	}
	await fs.mkdir(dirname(filePath), { recursive: true });
	const flags =
		fsConstants.O_WRONLY |
		fsConstants.O_CREAT |
		fsConstants.O_NOFOLLOW |
		(mode === "append" ? fsConstants.O_APPEND : fsConstants.O_TRUNC);
	const handle = await fs.open(filePath, flags, 0o644);
	try {
		await handle.writeFile(content, "utf8");
		return byteLength;
	} finally {
		await handle.close();
	}
}

export function createAdminHostToolRegistration(
	options: AdminHostToolOptions,
): DurableToolRegistration {
	const allowedRoots =
		options.allowedRoots !== undefined && options.allowedRoots.length > 0
			? options.allowedRoots
			: [options.root ?? process.cwd()];
	const baseRoot = options.root ?? allowedRoots[0] ?? process.cwd();
	const maxCommandTimeoutMs = options.maxCommandTimeoutMs ?? DEFAULT_MAX_COMMAND_TIMEOUT_MS;
	const defaultCommandTimeoutMs = Math.min(
		options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
		maxCommandTimeoutMs,
	);
	const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
	const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
	const maxListEntries = options.maxListEntries ?? DEFAULT_MAX_LIST_ENTRIES;

	return adaptDurableToolRegistration({
		deferred: true,
		name: ADMIN_HOST_TOOL_NAME,
		surface: "both",
		tool: {
			name: ADMIN_HOST_TOOL_NAME,
			description: ADMIN_HOST_DESCRIPTION,
			parameters: {
				type: "object",
				properties: {
					action: { type: "string", enum: ["exec", "read", "write", "list"] },
					command: { description: "exec: the shell command.", type: "string" },
					cwd: { description: "exec: working directory.", type: "string" },
					timeoutMs: { description: "exec: time limit.", type: "number" },
					path: { description: "read, write, list: file or directory path.", type: "string" },
					offset: { description: "read: byte offset of a text file.", type: "number" },
					maxBytes: { description: "read: largest amount of text.", type: "number" },
					page: { description: "read: first page of a PDF, counted from 1.", type: "number" },
					content: { description: "write: UTF-8 content.", type: "string" },
					mode: {
						description: "write: defaults to overwrite.",
						enum: ["overwrite", "append"],
						type: "string",
					},
					maxEntries: { description: "list: largest number of entries.", type: "number" },
				},
				required: ["action"],
			},
			execute: async (rawArgs, ctx) => {
				const args = (rawArgs ?? {}) as JsonObject;
				const action = typeof args.action === "string" ? args.action : "";
				const chain = await options.resolveAuthChain(ctx.conversationId);
				const gateReq: ToolGateRequest = {
					chain,
					toolName: ADMIN_HOST_TOOL_NAME,
					canonicalToolName: ADMIN_HOST_TOOL_NAME,
					action,
					args,
					requiredCapabilities: ["admin.host"],
					requiresAdmin: true,
					actorKind: "agent",
					...(chain.principal.sessionId !== undefined
						? { originSessionId: chain.principal.sessionId }
						: {}),
					sanitizeArgsForAudit: sanitizeHostArgs,
				};
				const decision = await options.gate.evaluate(gateReq);
				if (!decision.allowed) {
					return {
						isError: true,
						content: [
							{
								type: "text",
								text: JSON.stringify({
									ok: false,
									error: decision.code,
									reason: decision.reason ?? "denied",
								}),
							},
						],
					};
				}

				const startMs = Date.now();
				try {
					let payload: Record<string, JsonValue>;
					let outcomeMeta: Record<string, JsonValue>;
					const attachments: AdaptedToolContentPart[] = [];

					if (action === "exec") {
						const command = typeof args.command === "string" ? args.command.trim() : "";
						if (command.length === 0) throw new Error("command is required for action=exec");
						const guardReason = guardAdminHostExec(command);
						if (guardReason !== undefined) throw new Error(guardReason);
						const cwd =
							typeof args.cwd === "string" && args.cwd.trim().length > 0
								? await resolveConfinedHostPath(args.cwd, baseRoot, allowedRoots)
								: await resolveConfinedHostPath(".", baseRoot, allowedRoots);
						if (!(await fs.stat(cwd)).isDirectory()) throw new Error("cwd must be a directory");
						const requestedTimeout =
							typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
								? Math.max(100, Math.min(Math.trunc(args.timeoutMs), maxCommandTimeoutMs))
								: defaultCommandTimeoutMs;
						const result = await runManagedProcess({
							command: "/bin/bash",
							// Not a login shell: /etc/profile would replace the curated PATH.
							args: ["-c", command],
							cwd,
							env: buildAdminCommandEnv(process.env, options.dataDir),
							maxOutputBytes,
							timeoutMs: requestedTimeout,
						});
						payload = {
							ok: result.exitCode === 0 && !result.timedOut,
							cwd,
							durationMs: result.durationMs,
							exitCode: result.exitCode,
							signal: result.signal,
							timedOut: result.timedOut,
							stdout: redactAdminHostOutput(result.stdout),
							stdoutTruncated: result.stdoutTruncated,
							stderr: redactAdminHostOutput(result.stderr),
							stderrTruncated: result.stderrTruncated,
						};
						outcomeMeta = {
							exitCode: result.exitCode,
							timedOut: result.timedOut,
							truncated: result.stdoutTruncated || result.stderrTruncated,
						};
					} else if (action === "read") {
						const path = typeof args.path === "string" ? args.path : "";
						if (path.length === 0) throw new Error("path is required for action=read");
						const safe = await resolveConfinedHostPath(path, baseRoot, allowedRoots);
						const text = {
							maxBytes: Math.min(
								positiveInteger(args.maxBytes, DEFAULT_TEXT_PAGE_BYTES),
								maxFileBytes,
							),
							offset:
								typeof args.offset === "number" && Number.isFinite(args.offset)
									? Math.trunc(args.offset)
									: 0,
						};
						const read = await readNoFollow(safe, text, {
							conversationId: ctx.conversationId,
							media: options.media,
							page: positiveInteger(args.page, 1),
						});
						if ("content" in read) {
							payload = { ok: true, path: safe, ...read };
							outcomeMeta = {
								bytesRead: read.bytes,
								offset: read.offset,
								truncated: read.truncated,
							};
						} else {
							const { bytes, mediaId } = read.summary;
							payload = { ok: true, ...(read.summary as unknown as JsonObject) };
							outcomeMeta = { bytesRead: bytes, ...(mediaId === undefined ? {} : { mediaId }) };
							if (read.image !== undefined) attachments.push({ ...read.image, type: "image" });
						}
					} else if (action === "write") {
						const path = typeof args.path === "string" ? args.path : "";
						const content = typeof args.content === "string" ? args.content : undefined;
						if (path.length === 0 || content === undefined) {
							throw new Error("path and content are required for action=write");
						}
						const mode = args.mode === "append" ? "append" : "overwrite";
						const safe = await resolveConfinedHostPath(path, baseRoot, allowedRoots);
						const bytesWritten = await writeNoFollow(safe, content, mode, maxFileBytes);
						payload = { ok: true, path: safe, mode, bytesWritten };
						outcomeMeta = { bytesWritten, mode };
					} else if (action === "list") {
						const path = typeof args.path === "string" && args.path.length > 0 ? args.path : ".";
						const safe = await resolveConfinedHostPath(path, baseRoot, allowedRoots);
						const limit =
							typeof args.maxEntries === "number" && Number.isFinite(args.maxEntries)
								? Math.max(1, Math.min(Math.trunc(args.maxEntries), maxListEntries))
								: maxListEntries;
						const entries = await fs.readdir(safe, { withFileTypes: true });
						const items = entries
							.toSorted((left, right) => left.name.localeCompare(right.name))
							.slice(0, limit)
							.map((e) => ({
								name: e.name,
								kind: e.isDirectory() ? "dir" : e.isSymbolicLink() ? "symlink" : "file",
							}));
						payload = {
							ok: true,
							path: safe,
							entries: items,
							total: entries.length,
							truncated: entries.length > limit,
						};
						outcomeMeta = { entryCount: items.length, truncated: entries.length > limit };
					} else {
						throw new Error(`Unsupported admin_host action "${action}"`);
					}

					await options.gate.recordOutcome(decision.auditId, gateReq, {
						ok: payload.ok !== false,
						durationMs: Date.now() - startMs,
						outcomeMeta,
					});
					return { content: [{ type: "text", text: JSON.stringify(payload) }, ...attachments] };
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					options.logger.warn("admin_host execution failed", { action, error: message });
					await options.gate.recordOutcome(decision.auditId, gateReq, {
						ok: false,
						durationMs: Date.now() - startMs,
						reason: message,
					});
					return {
						isError: true,
						content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],
					};
				}
			},
		},
	});
}
