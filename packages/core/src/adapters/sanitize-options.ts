import type { OpenAIStreamSanitizerOptions } from "../harness/types.ts";

/**
 * Normalize the `sanitizeStream` config of an adapter factory. Absent or `true` uses the defaults,
 * `false` keeps the raw stream, and an object is the option set itself.
 */
export function sanitizerOptionsFrom(
	value: OpenAIStreamSanitizerOptions | boolean | undefined,
): OpenAIStreamSanitizerOptions {
	if (value === undefined || value === true) return {};
	if (value === false) return { dropEmptyToolNames: false };
	return value;
}
