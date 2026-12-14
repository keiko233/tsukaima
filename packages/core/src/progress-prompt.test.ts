import { describe, expect, test } from "bun:test";
import {
	composeProgressPrompt,
	pickFallbackProgressText,
	sanitizeProgressDraft,
} from "./progress-prompt.ts";

describe("progress prompt and fallback helpers", () => {
	test("composes a persona-anchored prompt with language and anti-cliché guidance", () => {
		const prompt = composeProgressPrompt({
			kind: "working",
			personaAnchor: "You are 蓝肥鱼 (playful, casual).",
			relationLevel: "L2",
			runningRequest: "帮我查一下今天的天气",
			toolNames: ["web_search"],
		});
		expect(prompt.system).toContain("蓝肥鱼");
		expect(prompt.system).toContain("L2");
		expect(prompt.system).toContain("我还在处理，有结果就告诉你");
		expect(prompt.user).toContain("帮我查一下今天的天气");
		expect(prompt.user).toContain("looking up information");
		expect(prompt.user).not.toContain("web_search");
	});

	test("sanitizes valid drafts and rejects robotic clichés or overly long text", () => {
		expect(sanitizeProgressDraft('  "等我一下，马上查好"  \n第二行')).toBe("等我一下，马上查好");
		expect(sanitizeProgressDraft("我还在处理，有结果就告诉你。")).toBeUndefined();
		expect(sanitizeProgressDraft("已经交给独立工作区处理了，完成后我会告诉你。")).toBeUndefined();
		expect(sanitizeProgressDraft("请稍候，正在为您处理")).toBeUndefined();
		expect(sanitizeProgressDraft("I am still processing your request.")).toBeUndefined();
		expect(sanitizeProgressDraft("a".repeat(80))).toBeUndefined();
		expect(sanitizeProgressDraft("   ")).toBeUndefined();
	});

	test("picks varied, language-matched non-robotic fallbacks without repeating the last phrase", () => {
		const zhFirst = pickFallbackProgressText({
			kind: "working",
			runningRequest: "帮我查一下",
			seed: 0,
		});
		const zhSecond = pickFallbackProgressText({
			kind: "working",
			previousText: zhFirst,
			runningRequest: "帮我查一下",
			seed: 0,
		});
		expect(zhFirst).not.toContain("我还在处理，有结果就告诉你");
		expect(zhSecond).not.toBe(zhFirst);

		const en = pickFallbackProgressText({
			kind: "working",
			runningRequest: "please check my calendar",
			seed: 1,
		});
		expect(en).toMatch(/[A-Za-z]/u);
		expect(en.toLowerCase()).not.toContain("still processing");

		const delegated = pickFallbackProgressText({
			kind: "delegated",
			runningRequest: "帮我重构一下这个仓库",
			seed: 0,
		});
		expect(delegated).not.toContain("已经交给独立工作区处理了");
	});
});
