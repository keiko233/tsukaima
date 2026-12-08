import { afterEach, describe, expect, test } from "bun:test";
import type { SessionBaseline } from "@tsukaima/contracts";
import { clearLiveBaseline, getLiveBaselineForTest, setLiveBaseline } from "./live-baseline-store";

const baseline = (patch: Partial<SessionBaseline> = {}): SessionBaseline => ({
	error: null,
	method: "llm",
	sourceSessionId: "session-previous",
	sourceSessionTitle: "2026-01-01",
	status: "ready",
	summaryChars: 42,
	summaryText: "Synthetic inherited summary",
	updatedAt: "2026-01-02T00:00:00.000Z",
	...patch,
});

afterEach(() => {
	clearLiveBaseline("session-a");
});

describe("live baseline store", () => {
	test("keeps the newest update for a session", () => {
		setLiveBaseline(
			"session-a",
			baseline({ status: "compacting", updatedAt: "2026-01-02T00:00:00.000Z" }),
		);
		expect(getLiveBaselineForTest("session-a")?.status).toBe("compacting");

		setLiveBaseline("session-a", baseline({ updatedAt: "2026-01-02T00:00:01.000Z" }));
		expect(getLiveBaselineForTest("session-a")?.status).toBe("ready");

		// A replayed older event must not rewind the banner back to "compacting".
		setLiveBaseline(
			"session-a",
			baseline({ status: "compacting", updatedAt: "2026-01-02T00:00:00.000Z" }),
		);
		expect(getLiveBaselineForTest("session-a")?.status).toBe("ready");
	});

	test("clears a session's entry", () => {
		setLiveBaseline("session-a", baseline());
		clearLiveBaseline("session-a");
		expect(getLiveBaselineForTest("session-a")).toBeUndefined();
	});
});
