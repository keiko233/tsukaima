import { fakeText, type FakeTextAdapter, type FakeTextOptions } from "@tanstack/ai/testing";
import type { OpenAIStreamSanitizerOptions } from "../harness/types.ts";
import { sanitizerOptionsFrom } from "./sanitize-options.ts";
import { wrapAdapterWithStreamSanitizer } from "./stream-sanitizer.ts";

/**
 * Deterministic scripted adapter for tests and offline smoke runs.
 *
 * The raw `FakeTextAdapter` is returned next to the sanitized one so a test can keep queueing
 * answers (`setResponses`) and reading `state.callCount` after the adapter was wrapped.
 */
export function createFakeAdapter<const TModel extends string = "fake-model">(
	options: FakeTextOptions<TModel> = {},
	sanitizer: OpenAIStreamSanitizerOptions | boolean = {},
): {
	readonly adapter: FakeTextAdapter<TModel>;
	readonly sanitized: FakeTextAdapter<TModel>;
} {
	const adapter = fakeText<TModel>(options);
	return {
		adapter,
		sanitized: wrapAdapterWithStreamSanitizer(adapter, sanitizerOptionsFrom(sanitizer)),
	};
}
