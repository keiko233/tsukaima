import { describe, expect, test } from "bun:test";
import { decideRootAuthGate } from "./root-auth-gate";

describe("decideRootAuthGate (G1)", () => {
	test("shows loading while the first session read is pending", () => {
		expect(
			decideRootAuthGate({
				authenticated: false,
				pathname: "/",
				sessionError: false,
				sessionPending: true,
				statusPending: true,
			}),
		).toBe("loading");
	});

	test("shows full-page error state instead of redirecting to /login when first session read fails", () => {
		expect(
			decideRootAuthGate({
				authenticated: false,
				pathname: "/chat/session-1",
				sessionError: true,
				sessionPending: false,
				statusPending: false,
			}),
		).toBe("error");
		expect(
			decideRootAuthGate({
				authenticated: false,
				pathname: "/",
				sessionError: true,
				sessionPending: false,
				statusPending: true,
			}),
		).toBe("error");
	});

	test("redirects to /login only after a successful no-session response", () => {
		expect(
			decideRootAuthGate({
				authenticated: false,
				pathname: "/chat/session-1",
				sessionError: false,
				sessionPending: false,
				statusPending: false,
			}),
		).toBe("redirect-login");
	});

	test("keeps an already-authenticated operator inside the app if a background refetch fails", () => {
		expect(
			decideRootAuthGate({
				authenticated: true,
				pathname: "/chat/session-1",
				sessionError: true,
				sessionPending: false,
				statusPending: false,
			}),
		).toBe("app");
	});
});
