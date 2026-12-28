import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { Field, Input, LocaleProvider, NumberInput, Textarea } from "../index.ts";

describe("Field", () => {
	test("connects label, hint, and required text", () => {
		const html = renderToString(
			<Field label="Display name" hint="Shown in chats" required>
				<Input value="" onValueChange={() => {}} />
			</Field>,
		);
		expect(html).toContain("Display name");
		expect(html).toContain("(required)");
		expect(html).toContain("Shown in chats");
		expect(html).toContain("aria-describedby=");
	});

	test("error replaces hint and marks control aria-invalid", () => {
		const html = renderToString(
			<Field label="Port" hint="1 to 65535" error="Enter a valid port">
				<Input value="0" onValueChange={() => {}} />
			</Field>,
		);
		expect(html).toContain("Enter a valid port");
		expect(html).not.toContain("1 to 65535");
		expect(html).toContain('aria-invalid="true"');
	});

	test("uses localized required text from LocaleProvider", () => {
		const html = renderToStaticMarkup(
			<LocaleProvider locale="zh-cn" messages={{ field: { required: "（必填）" } }}>
				<Field label="名称" required>
					<Input value="" onValueChange={() => {}} />
				</Field>
			</LocaleProvider>,
		);
		expect(html).toContain("（必填）");
	});
});

describe("Input", () => {
	test("renders sizes, mono, suffix, invalid, readOnly, and touch zoom guard", () => {
		const html = renderToStaticMarkup(
			<Input
				value="abc"
				size="lg"
				mono
				invalid
				suffix="ms"
				aria-label="Timeout"
				onValueChange={() => {}}
			/>,
		);
		expect(html).toContain("h-10");
		expect(html).toContain("touch:h-11");
		expect(html).toContain("touch:text-lg");
		expect(html).toContain("font-mono");
		expect(html).toContain("border-destructive");
		expect(html).toContain('aria-invalid="true"');
		expect(html).toContain("ms");
	});

	test("search input automatically renders a search icon", () => {
		const html = renderToStaticMarkup(
			<Input type="search" aria-label="Search sessions" placeholder="Search" />,
		);
		expect(html).toContain('type="search"');
		expect(html).toContain("lucide-search");
	});

	test("readOnly uses sunk background and disabled uses opacity-45", () => {
		const ro = renderToStaticMarkup(<Input value="fixed" readOnly aria-label="Token" />);
		expect(ro).toContain("bg-sunk");

		const dis = renderToStaticMarkup(<Input value="fixed" disabled aria-label="Token" />);
		expect(dis).toContain("opacity-45");
		expect(dis).toContain("disabled");
	});
});

describe("Textarea", () => {
	test("renders default 3 rows, long prompt rows=11, autoGrow, mono, and invalid", () => {
		const normal = renderToStaticMarkup(<Textarea aria-label="Notes" />);
		expect(normal).toContain('rows="3"');
		expect(normal).toContain("resize-y");
		expect(normal).toContain("p-3");

		const long = renderToStaticMarkup(
			<Textarea aria-label="Prompt" rows={11} autoGrow={{ maxRows: 20 }} mono invalid />,
		);
		expect(long).toContain('rows="11"');
		expect(long).toContain("p-4");
		expect(long).toContain("leading-6");
		expect(long).toContain("resize-none");
		expect(long).toContain("font-mono");
		expect(long).toContain("border-destructive");
		expect(long).toContain('aria-invalid="true"');
	});
});

describe("NumberInput", () => {
	test("keeps empty NaN empty, uses decimal inputMode, tabular-nums, and unit suffix", () => {
		const empty = renderToStaticMarkup(
			<NumberInput
				value={Number.NaN}
				unit="s"
				min={1}
				max={60}
				invalid
				aria-label="Delay"
				onValueChange={() => {}}
			/>,
		);
		expect(empty).toContain('inputMode="decimal"');
		expect(empty).toContain('value=""');
		expect(empty).toContain("w-28");
		expect(empty).toContain("tabular-nums");
		expect(empty).toContain("border-destructive");
		expect(empty).toContain('aria-invalid="true"');
		expect(empty).toContain(">s</span>");

		const withVal = renderToStaticMarkup(
			<NumberInput value={15} unit="MB" aria-label="Limit" onValueChange={() => {}} />,
		);
		expect(withVal).toContain('value="15"');
		expect(withVal).toContain(">MB</span>");
	});
});
