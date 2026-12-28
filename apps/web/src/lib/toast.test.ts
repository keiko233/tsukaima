import { describe, expect, test } from "bun:test";
import { errorMessage } from "./toast";

describe("errorMessage (S1)", () => {
	test("extracts messages from Error instances, strings, and error-like objects", () => {
		expect(errorMessage(new Error("boom"))).toBe("boom");
		expect(errorMessage("plain failure")).toBe("plain failure");
		expect(errorMessage({ code: "UNAUTHORIZED", message: "Sign out failed" })).toBe(
			"Sign out failed",
		);
		expect(errorMessage({ status: 502, statusText: "Bad Gateway" })).toBe("Bad Gateway");
		expect(errorMessage({ message: "   ", statusText: "Service Unavailable" })).toBe(
			"Service Unavailable",
		);
		expect(errorMessage(42)).toBe("42");
	});
});
