import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
	Kbd,
	LocaleProvider,
	STATUS_KEYS,
	Spinner,
	StatusBadge,
	StatusIcon,
	Tag,
} from "../index.ts";

describe("StatusBadge and StatusIcon", () => {
	test("renders every ST-01..10 state with matching default label and state data attribute", () => {
		for (const state of STATUS_KEYS) {
			const badge = renderToStaticMarkup(<StatusBadge state={state} />);
			expect(badge).toContain(`data-status="${state}"`);
			expect(badge).toContain("rounded-full");
			expect(badge).toContain("h-5.5");

			const icon = renderToStaticMarkup(<StatusIcon state={state} size={14} />);
			expect(icon).toContain(`data-status="${state}"`);
			expect(icon).toContain('role="img"');
			expect(icon).toContain("size-3.5");
		}
	});

	test("rotates run icon and allows localized or custom labels", () => {
		const run = renderToStaticMarkup(<StatusBadge state="run" />);
		expect(run).toContain("animate-spin");
		expect(run).toContain("Running");

		const custom = renderToStaticMarkup(
			<LocaleProvider locale="zh-cn" messages={{ status: { wait: "等你处理" } }}>
				<StatusBadge state="wait" />
			</LocaleProvider>,
		);
		expect(custom).toContain("等你处理");

		const decorative = renderToStaticMarkup(<StatusIcon state="ok" aria-hidden />);
		expect(decorative).toContain('aria-hidden="true"');
		expect(decorative).not.toContain('role="img"');
	});
});

describe("Tag", () => {
	test("renders static non-interactive label with optional mono", () => {
		const html = renderToStaticMarkup(<Tag mono>6 changes</Tag>);
		expect(html).toContain("bg-sunk");
		expect(html).toContain("h-5");
		expect(html).toContain("rounded-sm");
		expect(html).toContain("font-mono");
		expect(html).toContain("6 changes");
	});
});

describe("Spinner", () => {
	test("renders status role with accessible name and optional visible label", () => {
		const hidden = renderToStaticMarkup(<Spinner size={14} label="Loading logs" />);
		expect(hidden).toContain('role="status"');
		expect(hidden).toContain('aria-label="Loading logs"');
		expect(hidden).toContain("size-3.5");
		expect(hidden).toContain("animate-spin");

		const visible = renderToStaticMarkup(<Spinner showLabel label="Loading models" />);
		expect(visible).toContain('role="status"');
		expect(visible).toContain(">Loading models</span>");
		expect(visible).not.toContain('aria-label="Loading models"');
	});
});

describe("Kbd", () => {
	test("renders key cap hidden on touch devices", () => {
		const html = renderToStaticMarkup(<Kbd keys="Ctrl+K" />);
		expect(html).toContain("<kbd");
		expect(html).toContain("font-mono");
		expect(html).toContain("h-5");
		expect(html).toContain("touch:hidden");
		expect(html).toContain("Ctrl K");
	});
});
