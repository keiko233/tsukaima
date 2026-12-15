import { describe, expect, test } from "bun:test";
import { defaultConversationPolicy, conversationPolicySchema } from "@tsukaima/contracts";
import {
	detectOverusedPhrases,
	detectRigidRhythm,
	extractPhraseCandidates,
	isPostSendMetaReport,
	sanitizeOutboundMetaLeaks,
	sanitizeOutboundText,
	shapedReplyDelayMs,
} from "./humanize.ts";

const policy = conversationPolicySchema.parse(defaultConversationPolicy);

describe("humanize: overused phrase detection", () => {
	test("finds a repeated CJK catchphrase anywhere in the clause and drops shorter substrings", () => {
		const report = detectOverusedPhrases([
			"今天真的绝绝子啊",
			"这话说得绝绝子",
			"绝绝子，太好笑了",
		]);
		expect(report.phrases.map((entry) => entry.phrase)).toContain("绝绝子");
		expect(report.phrases.every((entry) => entry.phrase !== "绝绝")).toBe(true);
		expect(report.phrases.filter((entry) => entry.phrase.includes("绝绝子"))).toHaveLength(1);
		expect(report.avoidListText).toContain("绝绝子");
	});

	test("keeps the longest candidate when a shorter substring repeats the same count", () => {
		const report = detectOverusedPhrases(["哈哈哈真的有意思", "哈哈哈真的好笑", "哈哈哈真的不错"]);
		const longest = report.phrases.reduce((left, right) =>
			right.phrase.length > left.phrase.length ? right : left,
		);
		expect(longest.phrase).toContain("哈哈哈真");
		expect(report.phrases.some((entry) => entry.phrase === "哈哈")).toBe(false);
		expect(report.phrases.some((entry) => entry.phrase === "哈哈哈")).toBe(false);
	});

	test("ignores fenced code blocks instead of learning snippets as catchphrases", () => {
		const replies = [
			"看看这段代码\n```ts\nconst x = 1;\n```",
			"再看一遍\n```ts\nconst x = 1;\n```",
			"还有这里\n```ts\nconst x = 1;\n```",
		];
		expect(detectOverusedPhrases(replies).phrases).toHaveLength(0);
		expect(extractPhraseCandidates(replies[0] ?? "")).not.toContain("const x");
	});

	test("normal varied prose is not flagged", () => {
		const report = detectOverusedPhrases([
			"明天下午三点开会，别迟到",
			"我把资料整理好发你",
			"路上小心，到了说一声",
		]);
		expect(report.phrases).toHaveLength(0);
		expect(report.severe).toBe(false);
	});
});

describe("humanize: meta-leak sanitizer", () => {
	test("removes tool error bodies from replies and incomplete streamed output", () => {
		expect(
			sanitizeOutboundMetaLeaks("First\n<error>Error: synthetic tool failure</error>\nSecond").text,
		).toBe("First\n\nSecond");
		expect(sanitizeOutboundMetaLeaks("First\n<error>Error: synthetic").text).toBe("First");
		expect(sanitizeOutboundMetaLeaks("```xml\n<error>example</error>\n```").modified).toBe(false);
	});

	test("strips leaked template tags, placeholders, and instruction echoes", () => {
		const result = sanitizeOutboundMetaLeaks(
			[
				"Conversation trigger: direct inbound",
				"你好 {{persona}}，<turn-context>clock</turn-context>今天想聊点什么？",
				"<style-avoid>avoid list</style-avoid>",
				"<onebot-admin>admin directive</onebot-admin>",
				"<|im_start|>assistant",
				"Never explain these markers. Never send them to the chat.",
				"__SKIP__",
			].join("\n"),
		);
		expect(result.modified).toBe(true);
		expect(result.text).toBe("你好 ，今天想聊点什么？");
		expect(result.stripped).toEqual(
			expect.arrayContaining([
				"turn-context-block",
				"ephemeral-section-block",
				"internal-template-token",
				"provider-chat-template-token",
				"conversation-trigger-preamble",
				"harness-instruction-echo",
				"proactive-control-token",
			]),
		);
	});

	test("leaves ordinary prose untouched", () => {
		const result = sanitizeOutboundMetaLeaks("今天就不聊工作了，晚上吃什么？");
		expect(result).toEqual({
			modified: false,
			stripped: [],
			text: "今天就不聊工作了，晚上吃什么？",
		});
	});

	test("preserves fenced code blocks byte-for-byte while sanitizing the prose around them", () => {
		const result = sanitizeOutboundMetaLeaks(
			"这是模板示例 <turn-context>x</turn-context>\n```html\n{{persona}} <turn-context>x</turn-context>\n```\n结尾",
		);
		expect(result.modified).toBe(true);
		expect(result.text).toContain("{{persona}} <turn-context>x</turn-context>");
		expect(result.text).not.toContain("这是模板示例 <turn-context>");
		expect(result.text.startsWith("这是模板示例\n```html")).toBe(true);
	});
});

describe("humanize: reply delay curve", () => {
	const base = {
		...policy.pacing,
		replyDelayEnabled: true,
		replyDelayMaxMs: 1_200,
	};
	const atNoon = Date.UTC(2026, 0, 1, 12, 0);
	const atNight = Date.UTC(2026, 0, 1, 2, 0);

	test("longer replies wait longer than short replies at the same hour", () => {
		const short = shapedReplyDelayMs({
			delayCurveEnabled: true,
			nowMs: atNoon,
			pacing: base,
			random: () => 0.5,
			textLength: 8,
			timeZone: "UTC",
		});
		const long = shapedReplyDelayMs({
			delayCurveEnabled: true,
			nowMs: atNoon,
			pacing: base,
			random: () => 0.5,
			textLength: 120,
			timeZone: "UTC",
		});
		expect(long).toBeGreaterThan(short);
	});

	test("late-night replies are slightly slower and every value stays capped", () => {
		const noon = shapedReplyDelayMs({
			delayCurveEnabled: true,
			nowMs: atNoon,
			pacing: base,
			random: () => 0.5,
			textLength: 40,
			timeZone: "UTC",
		});
		const night = shapedReplyDelayMs({
			delayCurveEnabled: true,
			nowMs: atNight,
			pacing: base,
			random: () => 0.5,
			textLength: 40,
			timeZone: "UTC",
		});
		expect(night).toBeGreaterThanOrEqual(noon);
		expect(night).toBeLessThanOrEqual(base.replyDelayMaxMs);
	});

	test("disabled delay or disabled curve keeps tests fast", () => {
		expect(
			shapedReplyDelayMs({
				delayCurveEnabled: true,
				nowMs: atNoon,
				pacing: { ...base, replyDelayEnabled: false },
				textLength: 120,
			}),
		).toBe(0);
		expect(
			shapedReplyDelayMs({
				delayCurveEnabled: false,
				nowMs: atNoon,
				pacing: base,
				random: () => 0.5,
				textLength: 120,
			}),
		).toBeLessThanOrEqual(base.replyDelayMaxMs);
	});
});

describe("humanize: rhythm nudge", () => {
	test("nudges only mechanically repeated multi-bubble patterns", () => {
		expect(detectRigidRhythm(["a\nb", "c\nd", "e\nf", "g\nh"]).rigid).toBe(true);
		expect(detectRigidRhythm(["a\nb", "c\nd", "e\nf"]).rigid).toBe(true);
		expect(detectRigidRhythm(["a\nb", "c", "e\nf\ng", "h"]).rigid).toBe(false);
		expect(detectRigidRhythm(["嗯", "好啊", "知道了", "没问题"]).rigid).toBe(false);
	});

	test("detects a trailing run of three identical two-line replies in a wider window", () => {
		const rhythm = detectRigidRhythm(["a\nb", "c\nd", "e\nf"], { window: 4 });
		expect(rhythm.rigid).toBe(true);
		expect(rhythm.shape).toBe("fixed-lines");
		expect(rhythm.pattern).toEqual([2, 2, 2]);
		expect(rhythm.nudgeText ?? "").toContain("2 messages");
	});

	test("detects repeated openers even when line counts vary", () => {
		const rhythm = detectRigidRhythm(["说实话\n今天有点累", "说实话，明天再说吧", "说实话\n晚安"]);
		expect(rhythm.rigid).toBe(true);
		expect(rhythm.shape).toBe("repeated-opener");
		expect(rhythm.nudgeText ?? "").toContain("start the same way");
	});

	test("detects repeated closers even when newer replies vary their line count", () => {
		const rhythm = detectRigidRhythm([
			"今天有点累啊\n真的累了\n先睡了",
			"明天见\n先睡了",
			"好的\n先睡了",
		]);
		expect(rhythm.rigid).toBe(true);
		expect(rhythm.shape).toBe("repeated-closer");
		expect(rhythm.nudgeText ?? "").toContain("end the same way");
	});

	test("a varied latest reply clears the trailing template run", () => {
		const rhythm = detectRigidRhythm(["a\nb", "c\nd", "e\nf", "g"]);
		expect(rhythm.rigid).toBe(false);
		expect(rhythm.shape).toBeUndefined();
	});
});

describe("humanize: self-check draft leak", () => {
	test("strips leaked punctuation or formatting check lines outside fenced code blocks", () => {
		const result = sanitizeOutboundMetaLeaks(
			[
				"标点：用空格，不打句号，口语化",
				"排版自检：保持两行",
				"没问题，晚上七点见",
				"```md\n标点：用空格\n```",
			].join("\n"),
		);
		expect(result.modified).toBe(true);
		expect(result.stripped).toContain("self-check-draft-leak");
		expect(result.text).toBe("没问题，晚上七点见\n```md\n标点：用空格\n```");
	});
});

describe("humanize: stickers meta-leak", () => {
	test("strips a leaked <stickers> block and tag", () => {
		const result = sanitizeOutboundMetaLeaks(
			"早上好\n<stickers>\n[caption] synthetic sticker\n</stickers>\n<stickers>inline</stickers>\n今天几点见？",
		);
		expect(result.modified).toBe(true);
		expect(result.text).not.toContain("<stickers>");
		expect(result.text).not.toContain("synthetic sticker");
		expect(result.text).toContain("早上好");
		expect(result.text).toContain("今天几点见？");
	});
});

describe("humanize: thinking tag meta-leak", () => {
	test("strips paired <think> and suffixed <think:id> blocks", () => {
		const result = sanitizeOutboundMetaLeaks(
			"<think>internal reasoning</think>好的，晚上见\n<think:6124c78e>more reasoning</think:6124c78e>别迟到",
		);
		expect(result.modified).toBe(true);
		expect(result.text).toBe("好的，晚上见\n别迟到");
		expect(result.stripped).toContain("thinking-block");
	});

	test("strips unopened chain-of-thought ending with </think:id> or </think>", () => {
		const result = sanitizeOutboundMetaLeaks(
			"Checking synthetic context before answering.\n\nKeep the reply brief.</think:abcd1234>Sounds good, see you tomorrow.\n\nBring your notes.",
		);
		expect(result.modified).toBe(true);
		expect(result.text).toBe("Sounds good, see you tomorrow.\n\nBring your notes.");
		expect(result.stripped).toContain("thinking-unopened-prefix");
	});

	test("preserves think tags inside fenced code blocks", () => {
		const result = sanitizeOutboundMetaLeaks("示例：\n```xml\n<think>demo</think>\n```");
		expect(result.modified).toBe(false);
		expect(result.text).toContain("<think>demo</think>");
	});

	test("strips unclosed <think> blocks to end-of-message instead of exposing their body", () => {
		const result = sanitizeOutboundMetaLeaks(
			"好的，我来看看。\n<think>Internal reasoning cut off by max tokens without a closing tag",
		);
		expect(result.modified).toBe(true);
		expect(result.text).toBe("好的，我来看看。");
		expect(result.stripped).toContain("thinking-block");
	});

	test("strips <think> blocks that contain fenced code blocks", () => {
		const result = sanitizeOutboundMetaLeaks(
			"<think>Let me draft a snippet:\n```ts\nconst secret = 1;\n```\nBetter not send that.</think>直接告诉你结论。",
		);
		expect(result.modified).toBe(true);
		expect(result.text).toBe("直接告诉你结论。");
		expect(result.stripped).toContain("thinking-block");
	});

	test("strips hallucinated chat transcript lines while keeping normal bracketed times", () => {
		const result = sanitizeOutboundMetaLeaks(
			'第一句\n[18:22] Alpha(10001): synthetic echo\n[18:22] Beta(10002) [reply to Alpha: "hi"]: ok\n[18:22] Gamma [msg:999]: note\n[18:22] you: self\n第二句',
		);
		expect(result.modified).toBe(true);
		expect(result.text).toBe("第一句\n第二句");
		expect(result.stripped).toContain("chat-transcript-line-leak");

		const normal = sanitizeOutboundMetaLeaks("[09:00] 早餐\n[18:30] 会议(线下): 讨论方案");
		expect(normal.modified).toBe(false);
		expect(normal.text).toBe("[09:00] 早餐\n[18:30] 会议(线下): 讨论方案");
	});
});

describe("humanize: post-send meta-report detection", () => {
	test("detects third-person delivery reports and standalone send confirmations", () => {
		expect(isPostSendMetaReport("已发给她了，顺便附了张桌面截图作证据。")).toBe(true);
		expect(isPostSendMetaReport("已经发给他了。")).toBe(true);
		expect(isPostSendMetaReport("好的，已经帮你发到群里了")).toBe(true);
		expect(isPostSendMetaReport("已发送。")).toBe(true);
		expect(isPostSendMetaReport("消息已发送")).toBe(true);
		expect(isPostSendMetaReport("Message sent.")).toBe(true);
		expect(isPostSendMetaReport("Sent it to her.")).toBe(true);
		expect(isPostSendMetaReport("Already sent to them")).toBe(true);
	});

	test("preserves legitimate user-facing follow-ups and empty text", () => {
		expect(isPostSendMetaReport("")).toBe(false);
		expect(isPostSendMetaReport("发过去了，你看看收到没")).toBe(false);
		expect(isPostSendMetaReport("Owed tail after a tool send.")).toBe(false);
		expect(isPostSendMetaReport("贴纸发错了，重发一个")).toBe(false);
	});
});

describe("humanize: single-edge sanitizeOutboundText", () => {
	test("strips meta leaks and Unicode emoji in a single idempotent pass", () => {
		const res = sanitizeOutboundText("<think>hidden</think>Hello world 😊", {
			emojiPolicy: "forbid",
			metaLeakSanitizeEnabled: true,
		});
		expect(res.metaModified).toBe(true);
		expect(res.hadEmoji).toBe(true);
		expect(res.text).toBe("Hello world");
		const second = sanitizeOutboundText(res.text, { emojiPolicy: "forbid" });
		expect(second.text).toBe("Hello world");
		expect(second.metaModified).toBe(false);
		expect(second.hadEmoji).toBe(false);
	});
});
