import { describe, expect, test } from "bun:test";
import {
	MODEL_CAPABILITY_CHIPS,
	type CompactModelSummary,
	capabilityChips,
	filterModels,
	modelListFilters,
} from "./model-list-helpers.ts";

const model = (overrides: Partial<CompactModelSummary> = {}): CompactModelSummary => ({
	chips: [],
	enabled: true,
	id: "model-1",
	...overrides,
});

const labels = {
	all: "All",
	audio: "Audio",
	chat: "Chat",
	decision: "Decision",
	embedding: "Embedding",
	enabled: "Enabled",
	image: "Image",
	multimodal: "Multimodal",
	reasoning: "Reasoning",
	video: "Video",
};

const audioMatcher = () => {
	const filter = modelListFilters(labels).find((candidate) => candidate.id === "audio");
	if (filter?.match === undefined) throw new Error("audio filter is missing a matcher");
	return filter.match;
};

describe("model capability chips", () => {
	test("maps live audio capabilities to duplex and live chips", () => {
		expect(MODEL_CAPABILITY_CHIPS["audio.live_duplex"]).toBe("duplex");
		expect(MODEL_CAPABILITY_CHIPS["audio.live_interactive"]).toBe("live");
		expect(capabilityChips(["audio.live_duplex"])).toEqual(["duplex"]);
		expect(capabilityChips(["audio.live_interactive"])).toEqual(["live"]);
	});

	test("drops unknown tags and the redundant thinking chip", () => {
		expect(capabilityChips(["unknown.cap", "thinking", "tool-use"])).toEqual(["tools"]);
	});
});

describe("audio model filter", () => {
	test("matches duplex and live capabilities through chips", () => {
		const matches = audioMatcher();
		expect(matches(model({ chips: ["duplex"] }))).toBe(true);
		expect(matches(model({ chips: ["live"] }))).toBe(true);
	});

	test("still matches audio, tts, and stt chips", () => {
		const matches = audioMatcher();
		expect(matches(model({ chips: ["audio"] }))).toBe(true);
		expect(matches(model({ chips: ["tts"] }))).toBe(true);
		expect(matches(model({ chips: ["stt"] }))).toBe(true);
	});

	test("rejects models with no audio capability", () => {
		expect(audioMatcher()(model({ chips: ["tools", "vision"] }))).toBe(false);
	});

	test("filters a mixed list down to audio-capable models", () => {
		const models = [
			model({ chips: ["duplex"], id: "duplex" }),
			model({ chips: ["live"], id: "live" }),
			model({ chips: ["tools"], id: "chat" }),
		];
		const filtered = filterModels(models, "audio", modelListFilters(labels), "");
		expect(filtered.map((entry) => entry.id)).toEqual(["duplex", "live"]);
	});
});
