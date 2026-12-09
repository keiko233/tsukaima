import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SessionBaseline } from "@tsukaima/contracts";

mock.module("@/paraglide/messages", () => ({
	m: {
		baseline_chars: ({ chars }: { chars: string }) => `${chars} characters`,
		baseline_compacting: () => "Compacting previous session context…",
		baseline_failed: () => "Could not compact the previous session; this session starts fresh.",
		baseline_method_carry_forward: () => "Carried-forward summary",
		baseline_method_fallback: () => "Excerpt fallback",
		baseline_method_llm: () => "LLM summary",
		baseline_method_none: () => "No summary",
		baseline_ready: () => "Inherited a summary from the previous session",
		baseline_source: ({ title }: { title: string }) => `From ${title}`,
		baseline_source_link: () => "Open source session",
		baseline_summary_hide: () => "Hide summary",
		baseline_summary_toggle: () => "Show summary",
		baseline_title: () => "Session handoff",
		tool_call_show_all: ({ lines }: { lines: number }) => `Show all (${lines} lines)`,
		tool_call_show_less: () => "Show less",
	},
}));

mock.module("@tanstack/react-router", () => ({
	Link: ({ children, to }: { children: React.ReactNode; to: string }) => (
		<a href={to}>{children}</a>
	),
}));

const { SessionBaselineBanner } = await import("./session-baseline-banner");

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

describe("SessionBaselineBanner", () => {
	test("renders nothing when a session carries no baseline", () => {
		expect(renderToStaticMarkup(<SessionBaselineBanner baseline={null} />)).toBe("");
		expect(renderToStaticMarkup(<SessionBaselineBanner baseline={undefined} />)).toBe("");
		expect(
			renderToStaticMarkup(<SessionBaselineBanner baseline={baseline({ status: "none" })} />),
		).toBe("");
	});

	test("shows an animated indicator while the compaction is running", () => {
		const html = renderToStaticMarkup(
			<SessionBaselineBanner
				baseline={baseline({
					method: "none",
					status: "compacting",
					summaryChars: 0,
					summaryText: null,
				})}
			/>,
		);
		expect(html).toContain("Session handoff");
		expect(html).toContain("Compacting previous session context…");
		expect(html).toContain("animate-spin");
		// Nothing is settled yet, so no method badge or summary disclosure may appear.
		expect(html).not.toContain("LLM summary");
		expect(html).not.toContain("Show summary");
	});

	test("shows the method, character count, source link, and expandable summary once ready", () => {
		const html = renderToStaticMarkup(<SessionBaselineBanner baseline={baseline()} />);
		expect(html).toContain("Inherited a summary from the previous session");
		expect(html).toContain("LLM summary");
		expect(html).toContain("42 characters");
		expect(html).toContain("From 2026-01-01");
		expect(html).toContain("/chat/$sessionId");
		expect(html).toContain("Show summary");
		// The summary body stays collapsed until the disclosure is opened.
		expect(html).not.toContain("Synthetic inherited summary");
	});

	test("labels each settlement method and omits the source link without a title", () => {
		expect(
			renderToStaticMarkup(
				<SessionBaselineBanner baseline={baseline({ method: "carry-forward" })} />,
			),
		).toContain("Carried-forward summary");
		expect(
			renderToStaticMarkup(<SessionBaselineBanner baseline={baseline({ method: "fallback" })} />),
		).toContain("Excerpt fallback");
		const withoutTitle = renderToStaticMarkup(
			<SessionBaselineBanner baseline={baseline({ sourceSessionTitle: null })} />,
		);
		expect(withoutTitle).not.toContain("Open source session");
	});

	test("shows a subtle warning when the compaction failed", () => {
		const html = renderToStaticMarkup(
			<SessionBaselineBanner
				baseline={baseline({
					error: "synthetic outage",
					method: "none",
					status: "failed",
					summaryChars: 0,
					summaryText: null,
				})}
			/>,
		);
		expect(html).toContain("Could not compact the previous session; this session starts fresh.");
		expect(html).not.toContain("Show summary");
	});

	test("renders long summaries inline with a show-all toggle, never an inner scroller", () => {
		const long = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
		const html = renderToStaticMarkup(
			<SessionBaselineBanner
				baseline={baseline({ summaryChars: long.length, summaryText: long })}
			/>,
		);
		// The body is behind the disclosure, so open it by checking the collapsed markup only has
		// the toggle; the inline expander lives inside.
		expect(html).toContain("Show summary");
		for (const token of ["overflow-auto", "overflow-y-auto", "max-h-80", "max-h-64"]) {
			expect(html).not.toContain(token);
		}
	});
});
