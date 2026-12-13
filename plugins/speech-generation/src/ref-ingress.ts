import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { PluginIngressRegistry, PluginMediaApi } from "@tsukaima/sdk";
import { SPEECH_REF_INGRESS_SUBPATH } from "./manifest.ts";

interface SignedRefPayload {
	readonly exp: number;
	readonly mediaId: string;
	readonly mime: string;
}

function toBase64Url(bytes: Uint8Array | string): string {
	return Buffer.from(bytes).toString("base64url");
}

function fromBase64Url(text: string): Buffer {
	return Buffer.from(text, "base64url");
}

/**
 * Mounts a read-only, short-lived HMAC-SHA256 signed endpoint on `context.ingress`
 * (`GET /api/plugins/speech-generation/refs/clip.wav?token=<payload>.<sig>`) so cross-host or
 * containerized TTS engines (GPT-SoVITS `api_v2.py`, IndexTTS) can fetch reference clips without
 * sharing a filesystem or holding administrative credentials.
 */
export class ReferenceAudioIngress {
	readonly #ingress: PluginIngressRegistry | undefined;
	readonly #media: PluginMediaApi | undefined;
	readonly #now: () => number;
	readonly #secret: Buffer;
	#disposeHttp: (() => void) | undefined;

	constructor(options: {
		readonly ingress?: PluginIngressRegistry | undefined;
		readonly media?: PluginMediaApi | undefined;
		readonly now?: (() => number) | undefined;
		readonly secret?: Uint8Array | undefined;
	}) {
		this.#ingress = options.ingress;
		this.#media = options.media;
		this.#now = options.now ?? (() => Date.now());
		this.#secret = options.secret ? Buffer.from(options.secret) : randomBytes(32);
	}

	get available(): boolean {
		return this.#ingress !== undefined && this.#media !== undefined;
	}

	mount(): void {
		if (this.#disposeHttp !== undefined || this.#ingress === undefined) return;
		this.#disposeHttp = this.#ingress.registerHttp(SPEECH_REF_INGRESS_SUBPATH, {
			auth: { mode: "public" },
			handler: async (request) => await this.#handleRequest(request),
			methods: ["GET", "HEAD"],
		});
	}

	dispose(): void {
		this.#disposeHttp?.();
		this.#disposeHttp = undefined;
	}

	issueSignedUrl(input: {
		readonly mediaId: string;
		readonly mimeType?: string | undefined;
		readonly ttlSeconds: number;
	}): string | undefined {
		if (this.#ingress === undefined) return undefined;
		const ttlMs = Math.max(1_000, Math.min(300_000, Math.trunc(input.ttlSeconds * 1_000)));
		const payload: SignedRefPayload = {
			exp: this.#now() + ttlMs,
			mediaId: input.mediaId,
			mime: input.mimeType ?? "audio/wav",
		};
		const encodedPayload = toBase64Url(JSON.stringify(payload));
		const sig = createHmac("sha256", this.#secret).update(encodedPayload).digest();
		const token = `${encodedPayload}.${toBase64Url(sig)}`;
		return `${this.#ingress.httpUrl(SPEECH_REF_INGRESS_SUBPATH)}?token=${encodeURIComponent(token)}`;
	}

	verifyToken(token: string): SignedRefPayload | undefined {
		const dot = token.indexOf(".");
		if (dot <= 0 || dot >= token.length - 1) return undefined;
		const encodedPayload = token.slice(0, dot);
		const encodedSig = token.slice(dot + 1);
		let providedSig: Buffer;
		try {
			providedSig = fromBase64Url(encodedSig);
		} catch {
			return undefined;
		}
		const expectedSig = createHmac("sha256", this.#secret).update(encodedPayload).digest();
		if (
			providedSig.byteLength !== expectedSig.byteLength ||
			!timingSafeEqual(providedSig, expectedSig)
		) {
			return undefined;
		}
		try {
			const parsed = JSON.parse(
				fromBase64Url(encodedPayload).toString("utf8"),
			) as Partial<SignedRefPayload>;
			if (
				typeof parsed.mediaId !== "string" ||
				parsed.mediaId.length === 0 ||
				typeof parsed.exp !== "number" ||
				!Number.isFinite(parsed.exp)
			) {
				return undefined;
			}
			if (this.#now() > parsed.exp) return undefined;
			return {
				exp: parsed.exp,
				mediaId: parsed.mediaId,
				mime: typeof parsed.mime === "string" && parsed.mime.length > 0 ? parsed.mime : "audio/wav",
			};
		} catch {
			return undefined;
		}
	}

	async #handleRequest(request: Request): Promise<Response> {
		if (this.#media === undefined) {
			return new Response("Media service unavailable", { status: 503 });
		}
		let url: URL;
		try {
			url = new URL(request.url);
		} catch {
			return new Response("Bad request", { status: 400 });
		}
		const token = url.searchParams.get("token") ?? "";
		const verified = this.verifyToken(token);
		if (verified === undefined) {
			return new Response("Invalid or expired reference token", { status: 403 });
		}
		const record = await this.#media.findById(verified.mediaId);
		if (record === undefined) {
			return new Response("Reference media not found", { status: 404 });
		}
		if (request.method === "HEAD") {
			return new Response(null, {
				headers: {
					"cache-control": "private, no-store",
					"content-length": String(record.sizeBytes),
					"content-type": record.mimeType || verified.mime,
				},
				status: 200,
			});
		}
		const bytes = await this.#media.readBytes(record.id);
		const body = new Uint8Array(bytes.byteLength);
		body.set(bytes);
		return new Response(body, {
			headers: {
				"cache-control": "private, no-store",
				"content-length": String(body.byteLength),
				"content-type": record.mimeType || verified.mime,
			},
			status: 200,
		});
	}
}
