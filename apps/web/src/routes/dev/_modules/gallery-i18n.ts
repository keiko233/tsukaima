import * as m from "@/paraglide/messages";
import type { Locale } from "@/paraglide/runtime";

export function useGalleryText(locale: Locale) {
	const opts = { locale };
	return {
		m,
		opts,
		t: <T extends (inputs?: never, options?: { locale?: Locale }) => string>(fn: T) =>
			fn(undefined, opts),
	};
}
