import { describe, expect, test } from "bun:test";
import { shouldBlockNavigation } from "./unsaved-changes-blocker.tsx";

describe("shouldBlockNavigation", () => {
	test("allows navigation when nothing is dirty", () => {
		expect(
			shouldBlockNavigation({ pathname: "/settings/models" }, { pathname: "/tasks" }, false),
		).toBe(false);
	});

	test("does not block search-param-only changes on the same route", () => {
		expect(
			shouldBlockNavigation(
				{ pathname: "/settings/models" },
				{ pathname: "/settings/models" },
				true,
			),
		).toBe(false);
	});

	test("blocks route changes when a draft is dirty", () => {
		expect(
			shouldBlockNavigation({ pathname: "/settings/models" }, { pathname: "/tasks" }, true),
		).toBe(true);
	});
});
