import type {
	AiProviderDiscoverInput,
	AiProviderKeySource,
	AiProviderKind,
	AiProviderProfile,
} from "@tsukaima/contracts";

export const DEFAULT_PROVIDER_BASE_URLS_FOR_KEY_GUARD: Readonly<
	Record<Exclude<AiProviderKind, "openai-compatible">, string>
> = {
	anthropic: "https://api.anthropic.com",
	gemini: "https://generativelanguage.googleapis.com",
	openai: "https://api.openai.com/v1",
};

/**
 * Normalizes endpoint URLs so cosmetic differences (trailing slash, default port, uppercase host)
 * match while scheme, host, port, or path changes are rejected (GAP-24, P-SE-50).
 */
export function normalizeEndpointUrl(baseUrl: string | undefined): string {
	if (baseUrl === undefined) return "";
	const trimmed = baseUrl.trim().replace(/\/+$/u, "");
	if (trimmed.length === 0) return "";
	try {
		const parsed = new URL(trimmed);
		parsed.pathname = parsed.pathname.replace(/\/+$/u, "");
		if (
			(parsed.protocol === "https:" && parsed.port === "443") ||
			(parsed.protocol === "http:" && parsed.port === "80")
		) {
			parsed.port = "";
		}
		parsed.search = "";
		parsed.hash = "";
		return parsed.toString().replace(/\/+$/u, "");
	} catch {
		return trimmed;
	}
}

export class AiProviderDiscoveryError extends Error {
	readonly status: number | undefined;
	readonly reason: "http_error" | "network_error" | "invalid_response" | "missing_config";

	constructor(
		message: string,
		options: {
			readonly status?: number | undefined;
			readonly reason: "http_error" | "network_error" | "invalid_response" | "missing_config";
			readonly cause?: unknown;
		},
	) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.name = "AiProviderDiscoveryError";
		this.status = options.status;
		this.reason = options.reason;
	}
}

export function safeHttpFailureCause(status: number): string {
	if (status === 401) return "unauthorized (check API key)";
	if (status === 403) return "forbidden";
	if (status === 404) return "models endpoint not found";
	if (status === 408) return "request timed out";
	if (status === 429) return "rate limited";
	if (status >= 500) return "upstream server error";
	return `HTTP ${status}`;
}

export function assertDiscoveryConfig(
	kind: AiProviderKind,
	apiKey: string | undefined,
	baseUrl: string | undefined,
): string {
	if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
		throw new AiProviderDiscoveryError(`API key is required to discover models for ${kind}`, {
			reason: "missing_config",
		});
	}
	if (
		kind === "openai-compatible" &&
		(typeof baseUrl !== "string" || baseUrl.trim().length === 0)
	) {
		throw new AiProviderDiscoveryError(
			"Base URL is required to discover models for openai-compatible",
			{ reason: "missing_config" },
		);
	}
	return apiKey.trim();
}

export class AiProviderKeyEndpointMismatchError extends Error {
	readonly code = "STORED_KEY_ENDPOINT_MISMATCH";

	constructor() {
		super(
			"Stored API key cannot be used with a changed provider kind or base URL; provide a new key or clear the stored key.",
		);
		this.name = "AiProviderKeyEndpointMismatchError";
	}
}

export function assertUpsertKeyEndpointMatches(
	existingProfile: AiProviderProfile | undefined,
	hasStoredKey: boolean,
	nextProfile: AiProviderProfile,
	nextApiKey: string | null | undefined,
): void {
	if (existingProfile === undefined || !hasStoredKey || nextApiKey !== undefined) return;
	const previousUrl = normalizeEndpointUrl(existingProfile.baseUrl);
	const nextUrl = normalizeEndpointUrl(nextProfile.baseUrl);
	if (existingProfile.kind !== nextProfile.kind || previousUrl !== nextUrl) {
		throw new AiProviderKeyEndpointMismatchError();
	}
}

export function assertDiscoveryKeyEndpointMatches(input: {
	readonly parsed: AiProviderDiscoverInput;
	readonly effective?:
		| { readonly apiKeySource: AiProviderKeySource; readonly profile: AiProviderProfile }
		| undefined;
	readonly savedWithSameIdExists: boolean;
	readonly requestedBaseUrl: string | undefined;
}): void {
	if (input.parsed.apiKey !== undefined) return;
	if (input.savedWithSameIdExists) {
		throw new AiProviderKeyEndpointMismatchError();
	}
	if (input.effective?.apiKeySource !== "stored") return;
	const savedNormalized = normalizeEndpointUrl(
		input.effective.profile.baseUrl ??
			(input.effective.profile.kind === "openai-compatible"
				? undefined
				: DEFAULT_PROVIDER_BASE_URLS_FOR_KEY_GUARD[input.effective.profile.kind]),
	);
	const nextNormalized = normalizeEndpointUrl(input.requestedBaseUrl);
	if (
		input.parsed.kind !== input.effective.profile.kind ||
		(input.parsed.baseUrl !== undefined && savedNormalized !== nextNormalized)
	) {
		throw new AiProviderKeyEndpointMismatchError();
	}
}

export function resolveDiscoveryRequest(input: {
	readonly parsed: AiProviderDiscoverInput;
	readonly profiles: readonly {
		readonly apiKey: string | undefined;
		readonly apiKeySource: AiProviderKeySource;
		readonly hasApiKey: boolean;
		readonly profile: AiProviderProfile;
		readonly providerId: string;
	}[];
	readonly targetProviderId: string;
	readonly profileId: string;
	readonly envBaseUrl: string | undefined;
	readonly envApiKey: string | undefined;
}): {
	readonly apiKey: string | undefined;
	readonly baseUrl: string | undefined;
	readonly headers: Readonly<Record<string, string>> | undefined;
} {
	const { parsed, profiles, targetProviderId, profileId, envBaseUrl, envApiKey } = input;
	const effective = profiles.find((entry) => entry.providerId === targetProviderId);
	const savedWithSameIdExists =
		effective === undefined &&
		profiles.some((entry) => entry.profile.id === profileId && entry.apiKeySource === "stored");
	const baseUrl =
		parsed.baseUrl ??
		effective?.profile.baseUrl ??
		(parsed.kind === "openai-compatible"
			? envBaseUrl?.trim() || undefined
			: DEFAULT_PROVIDER_BASE_URLS_FOR_KEY_GUARD[parsed.kind]);
	assertDiscoveryKeyEndpointMatches({
		effective,
		parsed,
		requestedBaseUrl: baseUrl,
		savedWithSameIdExists,
	});
	const apiKey =
		parsed.apiKey ?? (effective?.hasApiKey === true ? effective.apiKey : undefined) ?? envApiKey;
	const canSendSavedHeaders =
		effective?.profile.defaultHeaders !== undefined &&
		(parsed.baseUrl === undefined ||
			normalizeEndpointUrl(parsed.baseUrl) === normalizeEndpointUrl(effective.profile.baseUrl));
	return {
		apiKey,
		baseUrl,
		headers: canSendSavedHeaders ? effective.profile.defaultHeaders : undefined,
	};
}
