import { describe, expect, test } from "bun:test";
import { formatPendingMemoryBadge } from "./pending-badge";

describe("formatPendingMemoryBadge", () => {
	test("returns exact count up to and including the cap", () => {
		expect(formatPendingMemoryBadge(1)).toBe("1");
		expect(formatPendingMemoryBadge(49)).toBe("49");
		expect(formatPendingMemoryBadge(50)).toBe("50");
	});

	test("returns capped indicator when more than cap items exist", () => {
		expect(formatPendingMemoryBadge(51)).toBe("50+");
		expect(formatPendingMemoryBadge(120)).toBe("50+");
	});
});
