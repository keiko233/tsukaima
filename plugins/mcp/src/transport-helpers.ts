import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { isPlainObject, mapValues } from "es-toolkit";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import {
	StdioClientTransport,
	getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
	MCP_SECRET_MASK,
	type McpHttpAuth,
	type McpServerConfigView,
	type McpTransport,
} from "@tsukaima/contracts";
import {
	oauthSecretsForRedaction,
	type McpOAuthClientProvider,
	type PersistedMcpOAuthState,
} from "./oauth.ts";

/** One normalized MCP content block; images stay base64 so a model can see them directly. */
export type McpToolContent =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image"; readonly data: string; readonly mimeType: string };

export const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : String(error);

export const shortMessage = (error: unknown): string => errorMessage(error).slice(0, 256);

export function deriveServerId(name: string): string {
	const base = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/gu, "-")
		.replace(/^[-._]+|[-._]+$/gu, "")
		.slice(0, 48);
	return base.length > 0 ? base : "mcp";
}

export function secretKeys(transport: McpTransport): string[] {
	if (transport.type === "stdio") {
		return Object.keys(transport.env ?? {}).map((key) => `env:${key}`);
	}
	const keys = Object.keys(transport.headers ?? {}).map((key) => `header:${key}`);
	if (transport.auth?.type === "bearer") {
		keys.push("auth:token");
	} else if (transport.auth?.type === "oauth") {
		if (transport.auth.clientSecret !== undefined) keys.push("auth:clientSecret");
		if (transport.auth.privateKey !== undefined) keys.push("auth:privateKey");
	}
	return keys;
}

export function allSecretValues(transport: McpTransport): string[] {
	if (transport.type === "stdio") {
		return Object.values(transport.env ?? {});
	}
	const values = Object.values(transport.headers ?? {});
	if (transport.auth?.type === "bearer") {
		values.push(transport.auth.token);
	} else if (transport.auth?.type === "oauth") {
		if (transport.auth.clientSecret !== undefined) values.push(transport.auth.clientSecret);
		if (transport.auth.privateKey !== undefined) values.push(transport.auth.privateKey);
	}
	return values;
}

function secretValues(transport: McpTransport, oauthState?: PersistedMcpOAuthState): string[] {
	return [...allSecretValues(transport), ...oauthSecretsForRedaction(oauthState)].filter(
		(value) => value.trim().length > 0 && value !== MCP_SECRET_MASK,
	);
}

function maskAuth(
	authConfig: McpHttpAuth,
): Extract<McpServerConfigView["transport"], { type: "http" }>["auth"] {
	if (authConfig.type === "none") return authConfig;
	if (authConfig.type === "bearer") {
		return { token: MCP_SECRET_MASK, type: "bearer" };
	}
	return {
		...authConfig,
		...(authConfig.clientSecret === undefined ? {} : { clientSecret: MCP_SECRET_MASK }),
		...(authConfig.privateKey === undefined ? {} : { privateKey: MCP_SECRET_MASK }),
	};
}

export function maskTransport(transport: McpTransport): McpServerConfigView["transport"] {
	if (transport.type === "stdio") {
		return {
			...(transport.args === undefined ? {} : { args: transport.args }),
			command: transport.command,
			...(transport.cwd === undefined ? {} : { cwd: transport.cwd }),
			...(transport.env === undefined
				? {}
				: {
						env: mapValues(transport.env, () => MCP_SECRET_MASK),
					}),
			type: "stdio",
		};
	}
	return {
		...(transport.auth === undefined ? {} : { auth: maskAuth(transport.auth) }),
		...(transport.headers === undefined
			? {}
			: {
					headers: mapValues(transport.headers, () => MCP_SECRET_MASK),
				}),
		type: "http",
		url: transport.url,
	};
}

export function redactSecrets(
	message: string,
	transport: McpTransport,
	oauthState?: PersistedMcpOAuthState,
): string {
	let redacted = message;
	for (const secret of secretValues(transport, oauthState)) {
		if (secret.length < 4) continue;
		redacted = redacted.split(secret).join(MCP_SECRET_MASK);
	}
	return redacted;
}

function preserveAuthSecrets(
	next: McpHttpAuth | undefined,
	previous: McpHttpAuth | undefined,
): McpHttpAuth | undefined {
	if (next === undefined) return undefined;
	if (next.type === "bearer") {
		if (next.token !== MCP_SECRET_MASK || previous?.type !== "bearer") return next;
		return { ...next, token: previous.token };
	}
	if (next.type === "oauth") {
		if (previous?.type !== "oauth") return next;
		return {
			...next,
			...(next.clientSecret === MCP_SECRET_MASK && previous.clientSecret !== undefined
				? { clientSecret: previous.clientSecret }
				: {}),
			...(next.privateKey === MCP_SECRET_MASK && previous.privateKey !== undefined
				? { privateKey: previous.privateKey }
				: {}),
		};
	}
	return next;
}

/** Editing a server through the masked WebUI view must not erase stored credentials. */
export function preserveSecrets(next: McpTransport, previous: McpTransport): McpTransport {
	if (next.type === "stdio") {
		if (next.env === undefined) return next;
		const previousEnv = previous.type === "stdio" ? (previous.env ?? {}) : {};
		return {
			...next,
			env: mapValues(next.env, (value, key) =>
				value === MCP_SECRET_MASK ? (previousEnv[key] ?? value) : value,
			),
		};
	}
	const previousHeaders = previous.type === "http" ? (previous.headers ?? {}) : {};
	const headers =
		next.headers === undefined
			? undefined
			: mapValues(next.headers, (value, key) =>
					value === MCP_SECRET_MASK ? (previousHeaders[key] ?? value) : value,
				);
	const authConfig = preserveAuthSecrets(
		next.auth,
		previous.type === "http" ? previous.auth : undefined,
	);
	return {
		...(authConfig === undefined ? {} : { auth: authConfig }),
		...(headers === undefined ? {} : { headers }),
		type: "http",
		url: next.url,
	};
}

export function oauthIdentityChanged(previous: McpTransport, next: McpTransport): boolean {
	if (previous.type !== next.type) return true;
	if (previous.type !== "http" || next.type !== "http") return false;
	if (previous.url !== next.url) return true;
	const prevAuth = previous.auth?.type === "oauth" ? previous.auth : undefined;
	const nextAuth = next.auth?.type === "oauth" ? next.auth : undefined;
	if (prevAuth === undefined && nextAuth === undefined) return false;
	return JSON.stringify(prevAuth) !== JSON.stringify(nextAuth);
}

function sseFetchWithHeaders(headers: Record<string, string>) {
	return (input: string | URL, init?: RequestInit) =>
		fetch(input, { ...init, headers: { ...init?.headers, ...headers } });
}

function splitCommandLine(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	for (const char of input.trim()) {
		if (quote !== null) {
			if (char === quote) quote = null;
			else current += char;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			continue;
		}
		if (/\s/u.test(char)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += char;
	}
	if (current.length > 0) tokens.push(current);
	return tokens;
}

function resolveStdioCommand(
	command: string,
	args: readonly string[] | undefined,
): { readonly command: string; readonly args: string[] } {
	const trimmed = command.trim();
	const explicitArgs = args === undefined ? [] : [...args];
	if (!/\s/u.test(trimmed) || existsSync(trimmed)) {
		return { command: trimmed, args: explicitArgs };
	}
	const [executable, ...inlineArgs] = splitCommandLine(trimmed);
	return {
		command: executable ?? trimmed,
		args: [...inlineArgs, ...explicitArgs],
	};
}

const STDIO_PATH_PREPEND = ["/usr/local/bin", "~/.local/bin"] as const;

function expandHomeDirectory(entry: string, home: string | undefined): string {
	if (home === undefined || home.length === 0) return entry;
	if (entry === "~") return home;
	if (entry.startsWith("~/")) return join(home, entry.slice(2));
	return entry;
}

/**
 * Builds the environment for a spawned stdio MCP server: the curated defaults, the configured
 * values, and a de-duplicated PATH reaching `<TSUKAIMA_DATA_DIR>/mcp/bin` and image toolchains.
 */
export function stdioEnvironment(
	configured: Readonly<Record<string, string>> | undefined,
	hostEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
	const merged: Record<string, string> = { ...getDefaultEnvironment(), ...configured };
	const home = merged.HOME ?? hostEnv.HOME;
	const dataDir = (configured?.TSUKAIMA_DATA_DIR ?? hostEnv.TSUKAIMA_DATA_DIR)?.trim();
	const mcpBinDir =
		dataDir !== undefined && dataDir.length > 0 ? join(dataDir, "mcp", "bin") : undefined;
	const inherited = merged.PATH ?? hostEnv.PATH ?? "/usr/local/bin:/usr/bin:/bin";
	const pathEntries = new Set<string>();
	if (mcpBinDir !== undefined) pathEntries.add(mcpBinDir);
	for (const entry of [
		...STDIO_PATH_PREPEND.map((dir) => expandHomeDirectory(dir, home)),
		...inherited.split(delimiter),
	]) {
		if (entry.length > 0) pathEntries.add(entry);
	}
	return { ...merged, PATH: [...pathEntries].join(delimiter) };
}

function executableSuffixes(): readonly string[] {
	if (process.platform !== "win32") return [""];
	const pathext = process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM";
	return ["", ...pathext.split(";").filter((entry) => entry.length > 0)];
}

function isRunnableFile(candidate: string): boolean {
	try {
		if (!statSync(candidate).isFile()) return false;
		accessSync(candidate, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function isDirectory(candidate: string): boolean {
	try {
		return statSync(candidate).isDirectory();
	} catch {
		return false;
	}
}

function findStdioExecutable(
	command: string,
	env: Readonly<Record<string, string>>,
	cwd: string | undefined,
): string | undefined {
	const hasSeparator =
		command.includes("/") || (process.platform === "win32" && command.includes("\\"));
	if (hasSeparator) {
		const candidate = isAbsolute(command) ? command : resolve(cwd ?? process.cwd(), command);
		return isRunnableFile(candidate) ? candidate : undefined;
	}
	const suffixes = executableSuffixes();
	for (const dir of (env.PATH ?? "").split(delimiter)) {
		if (dir.length === 0) continue;
		for (const suffix of suffixes) {
			const candidate = join(dir, `${command}${suffix}`);
			if (isRunnableFile(candidate)) return candidate;
		}
	}
	return undefined;
}

function missingStdioCommandMessage(
	command: string,
	env: Readonly<Record<string, string>>,
): string {
	return `MCP stdio command "${command}" was not found. Install python3, uv, or bun (use bunx for npm-based servers) in the runtime image, or configure an absolute command path. PATH: ${env.PATH ?? ""}`;
}

function errorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const code: unknown = (error as { code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

export function describeSpawnFailure(error: unknown, transport: McpTransport): string {
	const message = shortMessage(error);
	if (transport.type !== "stdio" || errorCode(error) !== "ENOENT") return message;
	const cwd = transport.cwd === undefined ? "" : ` and working directory "${transport.cwd}"`;
	return `spawn ENOENT: "${transport.command}"${cwd} not found (PATH: ${
		stdioEnvironment(transport.env).PATH ?? ""
	}); ${message}`;
}

function effectiveHttpHeaders(
	config: Extract<McpTransport, { type: "http" }>,
): Record<string, string> | undefined {
	const base = config.headers === undefined ? {} : { ...config.headers };
	if (config.auth?.type === "oauth") {
		for (const key of Object.keys(base)) {
			if (key.toLowerCase() === "authorization") delete base[key];
		}
	} else if (config.auth?.type === "bearer") {
		for (const key of Object.keys(base)) {
			if (key.toLowerCase() === "authorization") delete base[key];
		}
		base.Authorization = `Bearer ${config.auth.token}`;
	}
	return Object.keys(base).length === 0 ? undefined : base;
}

export function transportFor(
	config: McpTransport,
	authProvider?: McpOAuthClientProvider,
): Transport {
	if (config.type === "stdio") {
		const resolved = resolveStdioCommand(config.command, config.args);
		const env = stdioEnvironment(config.env);
		if (config.cwd !== undefined && !isDirectory(config.cwd)) {
			throw new Error(
				`MCP stdio command "${resolved.command}" has working directory "${config.cwd}", which does not exist.`,
			);
		}
		if (findStdioExecutable(resolved.command, env, config.cwd) === undefined) {
			throw new Error(missingStdioCommandMessage(resolved.command, env));
		}
		return new StdioClientTransport({
			args: resolved.args,
			command: resolved.command,
			...(config.cwd === undefined ? {} : { cwd: config.cwd }),
			env,
			stderr: "ignore",
		});
	}
	const headers = effectiveHttpHeaders(config);
	return new StreamableHTTPClientTransport(new URL(config.url), {
		...(authProvider === undefined ? {} : { authProvider }),
		...(headers === undefined ? {} : { requestInit: { headers } }),
	});
}

export function sseTransportFor(
	config: Extract<McpTransport, { type: "http" }>,
	authProvider?: McpOAuthClientProvider,
): Transport {
	const headers = effectiveHttpHeaders(config);
	return new SSEClientTransport(new URL(config.url), {
		...(authProvider === undefined ? {} : { authProvider }),
		...(headers === undefined
			? {}
			: {
					eventSourceInit: { fetch: sseFetchWithHeaders(headers) as never },
					requestInit: { headers },
				}),
	});
}

export function normalizedContent(blocks: readonly unknown[]): McpToolContent[] {
	const output: McpToolContent[] = [];
	for (const block of blocks) {
		if (!isPlainObject(block)) {
			output.push({ text: JSON.stringify(block), type: "text" });
			continue;
		}
		if (block.type === "text" && typeof block.text === "string") {
			output.push({ text: block.text, type: "text" });
			continue;
		}
		if (block.type === "image" && typeof block.data === "string") {
			output.push({
				data: block.data,
				mimeType: typeof block.mimeType === "string" ? block.mimeType : "image/png",
				type: "image",
			});
			continue;
		}
		if (block.type === "audio" && typeof block.data === "string") {
			output.push({
				text: `[audio ${typeof block.mimeType === "string" ? block.mimeType : "audio"}]`,
				type: "text",
			});
			continue;
		}
		if (block.type === "resource" && isPlainObject(block.resource)) {
			const resource = block.resource;
			if (typeof resource.text === "string") {
				output.push({ text: resource.text, type: "text" });
				continue;
			}
			const mimeType = typeof resource.mimeType === "string" ? resource.mimeType : "";
			if (typeof resource.blob === "string") {
				if (mimeType.startsWith("image/")) {
					output.push({ data: resource.blob, mimeType, type: "image" });
				} else {
					output.push({
						text: `[resource ${String(resource.uri ?? "")} ${mimeType}]`,
						type: "text",
					});
				}
				continue;
			}
		}
		if (block.type === "resource_link") {
			output.push({
				text: `[resource ${String(block.name ?? block.uri ?? "")}]`,
				type: "text",
			});
			continue;
		}
		output.push({ text: JSON.stringify(block), type: "text" });
	}
	return output;
}
