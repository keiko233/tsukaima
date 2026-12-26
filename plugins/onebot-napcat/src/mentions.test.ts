import { describe, expect, test } from "bun:test";
import type { MessagePart } from "@tsukaima/contracts";
import { normalizeMentionPart, prependSendMentions } from "./mentions.ts";
import { splitOutboundPartBatches, toSegments } from "./protocol/channel.ts";

describe("OneBot outbound mentions", () => {
	test("normalizes qq/id/name aliases and all mentions", () => {
		expect(normalizeMentionPart({ name: "Alice", qq: 10002, type: "mention" })).toEqual({
			label: "Alice",
			type: "mention",
			userId: "10002",
		});
		expect(normalizeMentionPart({ id: "all", type: "mention" })).toEqual({
			all: true,
			type: "mention",
		});
	});

	test("prepends shorthand mentions, deduplicates, and adds spacing before text", () => {
		const parts: MessagePart[] = [{ text: "take a look", type: "text" }];
		expect(prependSendMentions(parts, ["10002", { label: "Bob", userId: "10003" }])).toEqual([
			{ type: "mention", userId: "10002" },
			{ label: "Bob", type: "mention", userId: "10003" },
			{ text: " take a look", type: "text" },
		]);

		const alreadyMentioned: MessagePart[] = [
			{ type: "mention", userId: "10002" },
			{ text: " hi", type: "text" },
		];
		expect(prependSendMentions(alreadyMentioned, ["10002", "all"])).toEqual([
			{ all: true, type: "mention" },
			{ type: "mention", userId: "10002" },
			{ text: " hi", type: "text" },
		]);
	});

	test("serializes mention parts to OneBot at segments and keeps them with adjacent text", () => {
		const parts: MessagePart[] = [
			{ label: "Alice", type: "mention", userId: "10002" },
			{ text: " check this", type: "text" },
			{ all: true, type: "mention" },
		];
		expect(splitOutboundPartBatches(parts)).toEqual([parts]);
		expect(toSegments(parts)).toEqual([
			{ data: { qq: "10002" }, type: "at" },
			{ data: { text: " check this" }, type: "text" },
			{ data: { qq: "all" }, type: "at" },
		]);
	});
});
