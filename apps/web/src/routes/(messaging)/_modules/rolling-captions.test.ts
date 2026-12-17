import { describe, expect, test } from "bun:test";
import {
	MAX_ROWS,
	applyCaption,
	captionRowText,
	countCaptionWords,
	createRollingCaptions,
} from "./rolling-captions";

describe("rolling-captions reducer", () => {
	test("defaults a missing source to model", () => {
		const state = applyCaption(createRollingCaptions(), { text: "hello" }, 0);
		expect(state.rows).toHaveLength(1);
		expect(state.rows[0]?.source).toBe("model");
	});

	test("merges up to 13 words and splits at 14", () => {
		const twelve = "one two three four five six seven eight nine ten eleven twelve";
		let state = applyCaption(createRollingCaptions(), { text: twelve, source: "model" }, 0);
		state = applyCaption(state, { text: "thirteen", source: "model" }, 400);
		expect(state.rows).toHaveLength(1);
		expect(countCaptionWords(captionRowText(state.rows[0]!))).toBe(13);

		state = applyCaption(state, { text: "fourteen", source: "model" }, 800);
		expect(state.rows).toHaveLength(2);
		expect(countCaptionWords(state.rows[1]!.text)).toBe(1);
	});

	test("merges when the gap is 899 ms but splits at exactly 900 ms", () => {
		const merged = applyCaption(
			applyCaption(createRollingCaptions(), { text: "alpha", source: "model" }, 0),
			{ text: "beta", source: "model" },
			899,
		);
		expect(merged.rows).toHaveLength(1);
		expect(merged.rows[0]?.text).toBe("alpha beta");

		const split = applyCaption(
			applyCaption(createRollingCaptions(), { text: "alpha", source: "model" }, 0),
			{ text: "beta", source: "model" },
			900,
		);
		expect(split.rows).toHaveLength(2);
	});

	test("starts a new row when the speaker changes", () => {
		let state = applyCaption(createRollingCaptions(), { text: "hello", source: "user" }, 0);
		state = applyCaption(state, { text: "there", source: "model" }, 100);
		expect(state.rows).toHaveLength(2);
		expect(state.rows[0]?.source).toBe("user");
		expect(state.rows[1]?.source).toBe("model");
	});

	test("keeps only the newest MAX_ROWS rows, evicting the oldest", () => {
		let state = createRollingCaptions();
		const sources = ["user", "model", "user", "model"] as const;
		sources.forEach((source, index) => {
			state = applyCaption(state, { text: `line ${index + 1}`, source }, index * 10);
		});
		expect(MAX_ROWS).toBe(3);
		expect(state.rows).toHaveLength(MAX_ROWS);
		expect(state.rows.map((row) => row.text)).toEqual(["line 2", "line 3", "line 4"]);
	});

	test("interim events replace the in-progress tail without splitting rows", () => {
		let state = applyCaption(
			createRollingCaptions(),
			{ text: "hello wor", source: "model", interim: true },
			0,
		);
		expect(state.rows).toHaveLength(1);
		expect(state.rows[0]?.text).toBe("");

		state = applyCaption(state, { text: "hello world", source: "model", interim: true }, 100);
		expect(state.rows).toHaveLength(1);
		expect(state.rows[0]?.interim).toBe("hello world");
		expect(captionRowText(state.rows[0]!)).toBe("hello world");

		// Even a 14-word interim only replaces the tail; it never creates a new row.
		const longInterim =
			"one two three four five six seven eight nine ten eleven twelve thirteen fourteen";
		state = applyCaption(state, { text: longInterim, source: "model", interim: true }, 200);
		expect(state.rows).toHaveLength(1);
		expect(state.rows[0]?.interim).toBe(longInterim);
		expect(countCaptionWords(captionRowText(state.rows[0]!))).toBe(14);
	});

	test("a finalized event commits and clears the interim tail", () => {
		let state = applyCaption(
			createRollingCaptions(),
			{ text: "draft text", source: "model", interim: true },
			0,
		);
		state = applyCaption(state, { text: "draft text", source: "model" }, 100);
		expect(state.rows).toHaveLength(1);
		expect(state.rows[0]?.text).toBe("draft text");
		expect(state.rows[0]?.interim).toBe("");
	});

	test("counts each CJK ideograph as one word", () => {
		expect(countCaptionWords("你好世界")).toBe(4);
		expect(countCaptionWords("hello 世界")).toBe(3);

		const thirteen = "一二三四五六七八九十一二三";
		expect(countCaptionWords(thirteen)).toBe(13);
		let state = applyCaption(createRollingCaptions(), { text: thirteen, source: "model" }, 0);
		expect(state.rows).toHaveLength(1);
		state = applyCaption(state, { text: "四", source: "model" }, 300);
		expect(state.rows).toHaveLength(2);
	});

	test("returns new immutable state without mutating the input", () => {
		const state = applyCaption(createRollingCaptions(), { text: "hello", source: "model" }, 0);
		const snapshot = structuredClone(state);
		const next = applyCaption(state, { text: "world", source: "model" }, 100);

		expect(state).toEqual(snapshot);
		expect(next).not.toBe(state);
		expect(next.rows).not.toBe(state.rows);
		expect(next.rows[0]).not.toBe(state.rows[0]);
		expect(state.rows[0]?.interim).toBe("");
		expect(next.rows[0]?.text).toBe("hello world");
	});
});
