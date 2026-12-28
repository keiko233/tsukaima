import { describe, expect, test } from "bun:test";
import { detectNewlyWaitingTask } from "./chats-background-tasks";

describe("detectNewlyWaitingTask (C12)", () => {
	test("opens once per task entering waiting_input and stays closed until a new task waits", () => {
		const seen = new Set<string>();
		// No waiting tasks yet -> stays closed.
		expect(detectNewlyWaitingTask([], seen)).toBe(false);
		// First task enters waiting_input -> opens once.
		expect(detectNewlyWaitingTask(["task-1"], seen)).toBe(true);
		// Subsequent poll while operator closed it -> stays closed.
		expect(detectNewlyWaitingTask(["task-1"], seen)).toBe(false);
		// Second task starts waiting -> opens again.
		expect(detectNewlyWaitingTask(["task-1", "task-2"], seen)).toBe(true);
		// Same two tasks on next poll -> stays closed.
		expect(detectNewlyWaitingTask(["task-1", "task-2"], seen)).toBe(false);
		// task-1 clears, then re-enters waiting -> opens again.
		expect(detectNewlyWaitingTask(["task-2"], seen)).toBe(false);
		expect(detectNewlyWaitingTask(["task-1", "task-2"], seen)).toBe(true);
	});
});
