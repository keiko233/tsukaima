const MAX_ACTION_ERROR_DETAIL = 200;

/** NapCat echoes request values in its error text, so inline payloads are elided. */
export function actionFailedError(response: {
	readonly message?: unknown;
	readonly retcode: unknown;
	readonly wording?: unknown;
}): Error {
	const raw = [response.wording, response.message].find(
		(value): value is string => typeof value === "string" && value.trim().length > 0,
	);
	const detail = raw
		?.replace(/base64:(?:\/\/)?[A-Za-z0-9+/=]+/gu, "base64://…")
		.trim()
		.slice(0, MAX_ACTION_ERROR_DETAIL);
	const code = `OneBot action failed: ${String(response.retcode)}`;
	return new Error(detail === undefined ? code : `${code} (${detail})`);
}
