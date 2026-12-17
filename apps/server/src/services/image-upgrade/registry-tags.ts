/**
 * Lists the tags of an OCI/Docker registry repository over the anonymous pull flow every
 * public registry (GHCR, Docker Hub, …) supports. Only tag names are read; no image bytes and no
 * credentials are involved, so the upgrade check never needs the Docker socket or a token.
 */

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_PAGES = 10;
const PAGE_SIZE = 1000;
const MAX_TAGS = 20_000;

export interface RegistryTagOptions {
	readonly fetch?: typeof fetch | undefined;
	readonly maxPages?: number | undefined;
	readonly timeoutMs?: number | undefined;
}

export interface ParsedImageRepository {
	/** `ghcr.io`, `registry-1.docker.io`, … */
	readonly host: string;
	/** Repository path inside the registry, for example `owner/tsukaima`. */
	readonly name: string;
}

const DOCKER_HUB_HOSTS = new Set(["docker.io", "index.docker.io", "registry-1.docker.io"]);

/** Accepts `host/path`, a bare Docker Hub `owner/name`, and tolerates a trailing `:tag`. */
export function parseImageRepository(reference: string): ParsedImageRepository | undefined {
	const trimmed = reference.trim().replace(/^https?:\/\//u, "");
	if (trimmed.length === 0) return undefined;
	const withoutTag = trimmed.replace(/(?<=\/[^/]*):[^/]+$/u, "").replace(/@sha256:[0-9a-f]+$/u, "");
	const segments = withoutTag.split("/").filter((segment) => segment.length > 0);
	if (segments.length === 0) return undefined;
	const first = segments[0] ?? "";
	const hasHost = segments.length > 1 && (/[.:]/u.test(first) || first === "localhost");
	const host = hasHost ? first : "registry-1.docker.io";
	const path = (hasHost ? segments.slice(1) : segments).join("/");
	if (path.length === 0 || !/^[a-z0-9][a-z0-9._/-]*$/u.test(path)) return undefined;
	if (DOCKER_HUB_HOSTS.has(host)) {
		return { host: "registry-1.docker.io", name: path.includes("/") ? path : `library/${path}` };
	}
	return { host, name: path };
}

function schemeFor(host: string): "http" | "https" {
	return host === "localhost" ||
		host.startsWith("localhost:") ||
		host.startsWith("127.0.0.1") ||
		host.startsWith("[::1]")
		? "http"
		: "https";
}

interface BearerChallenge {
	readonly realm: string;
	readonly scope?: string;
	readonly service?: string;
}

function parseBearerChallenge(header: string | null): BearerChallenge | undefined {
	if (header === null || !/^bearer\s/iu.test(header)) return undefined;
	const values = new Map<string, string>();
	for (const match of header.matchAll(/([a-z_]+)="([^"]*)"/giu)) {
		values.set((match[1] ?? "").toLowerCase(), match[2] ?? "");
	}
	const realm = values.get("realm");
	if (realm === undefined) return undefined;
	const service = values.get("service");
	const scope = values.get("scope");
	return {
		realm,
		...(scope === undefined ? {} : { scope }),
		...(service === undefined ? {} : { service }),
	};
}

async function anonymousToken(
	challenge: BearerChallenge,
	name: string,
	fetchImpl: typeof fetch,
	timeoutMs: number,
): Promise<string> {
	const realm = new URL(challenge.realm);
	// The realm comes from a remote response; never send even an anonymous request to plaintext
	// hosts other than a local registry.
	if (realm.protocol !== "https:" && schemeFor(realm.host) !== "http") {
		throw new Error("registry_token_realm_insecure");
	}
	if (challenge.service !== undefined) realm.searchParams.set("service", challenge.service);
	realm.searchParams.set("scope", challenge.scope ?? `repository:${name}:pull`);
	const response = await fetchImpl(realm, {
		headers: { Accept: "application/json" },
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok) throw new Error(`registry_token_failed:${response.status}`);
	const body = (await response.json()) as { access_token?: unknown; token?: unknown };
	const token = typeof body.token === "string" ? body.token : body.access_token;
	if (typeof token !== "string" || token.length === 0) throw new Error("registry_token_missing");
	return token;
}

function nextPageUrl(link: string | null, base: URL): URL | undefined {
	if (link === null) return undefined;
	const match = /<([^>]+)>\s*;\s*rel="?next"?/iu.exec(link);
	if (match === null) return undefined;
	const next = new URL(match[1] ?? "", base);
	// A pagination link must stay on the registry that was asked.
	return next.host === base.host ? next : undefined;
}

export async function listRegistryTags(
	repository: string,
	options: RegistryTagOptions = {},
): Promise<readonly string[]> {
	const parsed = parseImageRepository(repository);
	if (parsed === undefined) throw new Error("image_repository_invalid");
	const fetchImpl = options.fetch ?? fetch;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
	const base = new URL(`${schemeFor(parsed.host)}://${parsed.host}/`);
	let url: URL | undefined = new URL(`/v2/${parsed.name}/tags/list?n=${PAGE_SIZE}`, base);
	let token: string | undefined;
	const tags: string[] = [];
	for (let page = 0; url !== undefined && page < maxPages; page += 1) {
		const request = (): Promise<Response> =>
			fetchImpl(url as URL, {
				headers: {
					Accept: "application/json",
					...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
				},
				signal: AbortSignal.timeout(timeoutMs),
			});
		let response = await request();
		if (response.status === 401 && token === undefined) {
			const challenge = parseBearerChallenge(response.headers.get("www-authenticate"));
			if (challenge === undefined) throw new Error("registry_unauthorized");
			token = await anonymousToken(challenge, parsed.name, fetchImpl, timeoutMs);
			response = await request();
		}
		if (response.status === 404) throw new Error("image_repository_not_found");
		if (!response.ok) throw new Error(`registry_request_failed:${response.status}`);
		const body = (await response.json()) as { tags?: unknown };
		if (Array.isArray(body.tags)) {
			for (const tag of body.tags) if (typeof tag === "string") tags.push(tag);
		}
		if (tags.length >= MAX_TAGS) break;
		url = nextPageUrl(response.headers.get("link"), base);
	}
	return tags;
}
