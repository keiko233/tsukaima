import { timingSafeEqual } from "node:crypto";

/**
 * Extract a shared node token from `Authorization: Bearer ...` or the `access_token` query param.
 * Never logs or echoes token values.
 */
export function extractDeviceAccessToken(
	headers: Headers | Record<string, string | undefined>,
	url: string | URL,
): string | undefined {
	const headerValue =
		headers instanceof Headers
			? headers.get("authorization")
			: (headers.authorization ?? headers.Authorization);
	if (typeof headerValue === "string") {
		const match = /^Bearer\s+(.+)$/iu.exec(headerValue.trim());
		if (match?.[1] !== undefined && match[1].length > 0) return match[1].trim();
	}
	try {
		const parsed = typeof url === "string" ? new URL(url) : url;
		const queryToken = parsed.searchParams.get("access_token");
		if (queryToken !== null && queryToken.trim().length > 0) return queryToken.trim();
	} catch {}
	return undefined;
}

export function isDeviceAccessAllowed(
	headers: Headers | Record<string, string | undefined>,
	url: string | URL,
	expectedToken: string | undefined,
): boolean {
	if (expectedToken === undefined || expectedToken.length === 0) return true;
	const provided = extractDeviceAccessToken(headers, url);
	if (provided === undefined) return false;
	const left = Buffer.from(provided, "utf8");
	const right = Buffer.from(expectedToken, "utf8");
	if (left.length !== right.length) return false;
	return timingSafeEqual(left, right);
}
