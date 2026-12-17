import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { DeviceSshAgentInstallCommand } from "@tsukaima/contracts";
import type { PluginIngressRegistry } from "@tsukaima/sdk";
import {
	buildSshAgentInstallScript,
	nativeAgentTargetId,
	posixQuote,
} from "./host-ssh-agent-bootstrap.ts";
import { DEVICE_AGENT_SCRIPT_INGRESS_SUBPATH } from "./manifest.ts";

const DEFAULT_TTL_MS = 10 * 60 * 1_000;
const MAX_TTL_MS = 15 * 60 * 1_000;
const DEFAULT_NODE_PREFIX = "linux-agent:";
const DEFAULT_AGENT_HOST_ID = "remote";
const SAFE_NODE_ID = /^[A-Za-z0-9._:-]{1,96}$/u;
const SAFE_TARGET_ID = /^[A-Za-z0-9._:@-]{1,128}$/u;
const SAFE_RELEASE_TAG = /^v\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?$/u;

export interface AgentInstallSignedPayload {
	readonly allowShellExec: boolean;
	readonly downloadBaseUrl?: string;
	readonly exp: number;
	readonly gatewayUrl: string;
	readonly insecureTls?: boolean;
	readonly nodeId: string;
	readonly nodeName?: string;
	readonly nonce: string;
	readonly releaseVersion?: string;
	readonly targetId: string;
}

export type AgentInstallCommand = DeviceSshAgentInstallCommand;

export interface IssueAgentInstallUrlInput {
	readonly allowShellExec?: boolean | undefined;
	readonly downloadBaseUrl?: string | undefined;
	readonly insecureTls?: boolean | undefined;
	readonly nodeId?: string | undefined;
	readonly nodeName?: string | undefined;
	readonly releaseVersion?: string | undefined;
	readonly targetId?: string | undefined;
	readonly ttlSeconds?: number | undefined;
}

function toBase64Url(bytes: Uint8Array | string): string {
	return Buffer.from(bytes).toString("base64url");
}

function fromBase64Url(text: string): Buffer {
	return Buffer.from(text, "base64url");
}

function sanitizeNodeId(raw: string | undefined): string {
	const trimmed = raw?.trim() ?? "";
	if (trimmed.length > 0 && SAFE_NODE_ID.test(trimmed)) return trimmed;
	return `${DEFAULT_NODE_PREFIX}${DEFAULT_AGENT_HOST_ID}`;
}

function sanitizeTargetId(raw: string | undefined): string {
	const trimmed = raw?.trim() ?? "";
	if (trimmed.length > 0 && SAFE_TARGET_ID.test(trimmed)) return trimmed;
	return nativeAgentTargetId(DEFAULT_AGENT_HOST_ID);
}

function sanitizeReleaseVersion(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (trimmed === undefined || trimmed.length === 0 || trimmed === "latest") return undefined;
	const tag = trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
	if (!SAFE_RELEASE_TAG.test(tag)) {
		throw new Error(`Invalid device agent releaseVersion: ${raw ?? ""}`);
	}
	return tag;
}

function normalizeGatewayUrl(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	if (trimmed === undefined || trimmed.length === 0) return undefined;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return undefined;
	}
	if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return undefined;
	return parsed.toString();
}

function resolveGatewayUrl(
	ingress: PluginIngressRegistry | undefined,
	gateway: {
		readonly snapshot: () => { readonly enabled: boolean; readonly listenEndpoint: string | null };
	},
	override: string | undefined,
): string | undefined {
	return (
		normalizeGatewayUrl(override) ??
		normalizeGatewayUrl(gateway.snapshot().listenEndpoint ?? undefined) ??
		(ingress === undefined ? undefined : normalizeGatewayUrl(ingress.wsUrl("/node")))
	);
}

function validatePayload(value: unknown): AgentInstallSignedPayload | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const raw = value as Record<string, unknown>;
	const exp = raw.exp;
	const gatewayUrl = raw.gatewayUrl;
	const nodeId = raw.nodeId;
	const nonce = raw.nonce;
	const targetId = raw.targetId;
	if (
		typeof exp !== "number" ||
		!Number.isFinite(exp) ||
		typeof gatewayUrl !== "string" ||
		typeof nodeId !== "string" ||
		typeof nonce !== "string" ||
		typeof targetId !== "string"
	) {
		return undefined;
	}
	if (
		!SAFE_NODE_ID.test(nodeId) ||
		!SAFE_TARGET_ID.test(targetId) ||
		nonce.length < 16 ||
		nonce.length > 128
	) {
		return undefined;
	}
	if (normalizeGatewayUrl(gatewayUrl) === undefined) return undefined;
	const allowShellExec = raw.allowShellExec !== false;
	const insecureTls = raw.insecureTls === true;
	const nodeName =
		typeof raw.nodeName === "string" && raw.nodeName.trim().length > 0
			? raw.nodeName.trim().slice(0, 80)
			: undefined;
	const downloadBaseUrl =
		typeof raw.downloadBaseUrl === "string" && raw.downloadBaseUrl.trim().length > 0
			? raw.downloadBaseUrl.trim()
			: undefined;
	const releaseVersion =
		typeof raw.releaseVersion === "string" && SAFE_RELEASE_TAG.test(raw.releaseVersion)
			? raw.releaseVersion
			: undefined;
	return {
		allowShellExec,
		...(downloadBaseUrl === undefined ? {} : { downloadBaseUrl }),
		exp,
		gatewayUrl,
		...(insecureTls ? { insecureTls } : {}),
		nodeId,
		...(nodeName === undefined ? {} : { nodeName }),
		nonce,
		...(releaseVersion === undefined ? {} : { releaseVersion }),
		targetId,
	};
}

/**
 * Serves a short-lived, HMAC-signed `device-agent.sh` endpoint so a remote machine can install the
 * native Linux agent with a single `curl -fsSL '<url>' | sh` command (`-k` is added only when the
 * operator opts into skipping TLS verification for self-signed gateways). Each signed URL is bound
 * to one install target, expires quickly, and is consumed on the first successful GET; the long-lived
 * machine token is minted on demand and never appears in the URL or persisted script download.
 */
export class DeviceAgentInstallIngress {
	private readonly consumedNonces = new Map<string, number>();
	private disposeHttp: (() => void) | undefined;
	private readonly gateway: {
		readonly snapshot: () => {
			readonly enabled: boolean;
			readonly listenEndpoint: string | null;
		};
	};
	private readonly ingress: PluginIngressRegistry | undefined;
	private readonly now: () => number;
	private readonly secret: Buffer;

	public constructor(options: {
		readonly gateway: {
			readonly snapshot: () => {
				readonly enabled: boolean;
				readonly listenEndpoint: string | null;
			};
		};
		readonly ingress?: PluginIngressRegistry | undefined;
		readonly now?: (() => number) | undefined;
		readonly secret?: Uint8Array | undefined;
	}) {
		this.gateway = options.gateway;
		this.ingress = options.ingress;
		this.now = options.now ?? (() => Date.now());
		this.secret = options.secret ? Buffer.from(options.secret) : randomBytes(32);
	}

	public get mounted(): boolean {
		return this.disposeHttp !== undefined;
	}

	public start(): void {
		if (
			this.disposeHttp !== undefined ||
			this.ingress === undefined ||
			!this.gateway.snapshot().enabled
		) {
			return;
		}
		this.disposeHttp = this.ingress.registerHttp(DEVICE_AGENT_SCRIPT_INGRESS_SUBPATH, {
			auth: { mode: "public" },
			handler: async (request) => await this.handleRequest(request),
			methods: ["GET", "HEAD"],
		});
	}

	public stop(): void {
		this.disposeHttp?.();
		this.disposeHttp = undefined;
	}

	public issue(input: IssueAgentInstallUrlInput = {}): AgentInstallCommand {
		if (this.ingress === undefined) {
			throw new Error("Host ingress is unavailable; cannot generate an agent install URL");
		}
		if (!this.gateway.snapshot().enabled) {
			throw new Error("Device control is disabled; cannot generate an agent install URL");
		}
		const gatewayUrl = resolveGatewayUrl(this.ingress, this.gateway, undefined);
		if (gatewayUrl === undefined) {
			throw new Error("Host WebSocket ingress is unavailable; cannot generate install URL");
		}
		const ttlMs = Math.max(
			1_000,
			Math.min(MAX_TTL_MS, Math.trunc((input.ttlSeconds ?? DEFAULT_TTL_MS / 1_000) * 1_000)),
		);
		const expiresAtMs = this.now() + ttlMs;
		const nodeId = sanitizeNodeId(input.nodeId);
		const targetId = sanitizeTargetId(input.targetId);
		const releaseVersion = sanitizeReleaseVersion(input.releaseVersion);
		const nodeName = input.nodeName?.trim();
		const downloadBaseUrl = input.downloadBaseUrl?.trim();
		const payload: AgentInstallSignedPayload = {
			allowShellExec: input.allowShellExec !== false,
			...(downloadBaseUrl === undefined || downloadBaseUrl.length === 0 ? {} : { downloadBaseUrl }),
			exp: expiresAtMs,
			gatewayUrl,
			...(input.insecureTls === true ? { insecureTls: true } : {}),
			nodeId,
			...(nodeName === undefined || nodeName.length === 0 ? {} : { nodeName }),
			nonce: toBase64Url(randomBytes(18)),
			...(releaseVersion === undefined ? {} : { releaseVersion }),
			targetId,
		};
		const encodedPayload = toBase64Url(JSON.stringify(payload));
		const sig = createHmac("sha256", this.secret).update(encodedPayload).digest();
		const token = `${encodedPayload}.${toBase64Url(sig)}`;
		const url = `${this.ingress.httpUrl(DEVICE_AGENT_SCRIPT_INGRESS_SUBPATH)}?token=${encodeURIComponent(token)}`;
		const quoted = posixQuote(url);
		// `-k` only relaxes this one script fetch; the signed URL is single-use and the agent's own
		// wss:// verification is controlled separately by the script's `--insecure-skip-tls-verify`.
		const curlCommand = `curl -fsSL${input.insecureTls === true ? "k" : ""} ${quoted} | sh`;
		const wgetCommand = `wget -qO-${input.insecureTls === true ? " --no-check-certificate" : ""} ${quoted} | sh`;
		return {
			command: curlCommand,
			curlCommand,
			expiresAtMs,
			nodeId,
			targetId,
			url,
			wgetCommand,
		};
	}

	public verifyToken(token: string): AgentInstallSignedPayload | undefined {
		const dot = token.indexOf(".");
		if (dot <= 0 || dot >= token.length - 1) return undefined;
		const encodedPayload = token.slice(0, dot);
		const encodedSig = token.slice(dot + 1);
		const providedSig = fromBase64Url(encodedSig);
		const expectedSig = createHmac("sha256", this.secret).update(encodedPayload).digest();
		if (
			providedSig.byteLength !== expectedSig.byteLength ||
			!timingSafeEqual(providedSig, expectedSig)
		) {
			return undefined;
		}
		try {
			const parsed: unknown = JSON.parse(fromBase64Url(encodedPayload).toString("utf8"));
			const payload = validatePayload(parsed);
			if (payload === undefined || this.now() > payload.exp) return undefined;
			return payload;
		} catch {
			return undefined;
		}
	}

	private pruneConsumedNonces(nowMs: number): void {
		for (const [nonce, exp] of this.consumedNonces) {
			if (exp <= nowMs) this.consumedNonces.delete(nonce);
		}
	}

	private consumeNonce(payload: AgentInstallSignedPayload): boolean {
		this.pruneConsumedNonces(this.now());
		if (this.consumedNonces.has(payload.nonce)) return false;
		this.consumedNonces.set(payload.nonce, payload.exp);
		return true;
	}

	private async handleRequest(request: Request): Promise<Response> {
		let url: URL;
		try {
			url = new URL(request.url);
		} catch {
			return new Response("Bad request", { status: 400 });
		}
		const payload = this.verifyToken(url.searchParams.get("token") ?? "");
		if (payload === undefined) {
			return new Response("Invalid or expired install token", {
				headers: {
					"cache-control": "no-store",
					"content-type": "text/plain; charset=utf-8",
					"x-content-type-options": "nosniff",
				},
				status: 403,
			});
		}
		if (request.method === "HEAD") {
			return new Response(null, {
				headers: {
					"cache-control": "no-store",
					"content-type": "text/x-shellscript; charset=utf-8",
					"x-content-type-options": "nosniff",
				},
				status: 200,
			});
		}
		if (!this.consumeNonce(payload)) {
			return new Response("Install token already used", {
				headers: {
					"cache-control": "no-store",
					"content-type": "text/plain; charset=utf-8",
					"x-content-type-options": "nosniff",
				},
				status: 410,
			});
		}
		if (this.ingress === undefined) {
			return new Response("Host ingress token registry unavailable", { status: 503 });
		}
		const minted = await this.ingress.issueToken({
			name: payload.nodeId,
		});
		const script = buildSshAgentInstallScript({
			allowShellExec: payload.allowShellExec,
			authToken: minted.secret,
			...(payload.downloadBaseUrl === undefined
				? {}
				: { downloadBaseUrl: payload.downloadBaseUrl }),
			gatewayUrl: payload.gatewayUrl,
			...(payload.insecureTls === true ? { insecureTls: true } : {}),
			mode: "install",
			nodeId: payload.nodeId,
			...(payload.nodeName === undefined ? {} : { nodeName: payload.nodeName }),
			...(payload.releaseVersion === undefined ? {} : { releaseVersion: payload.releaseVersion }),
			targetId: payload.targetId,
		});
		return new Response(script, {
			headers: {
				"cache-control": "no-store",
				"content-type": "text/x-shellscript; charset=utf-8",
				"x-content-type-options": "nosniff",
			},
			status: 200,
		});
	}
}
