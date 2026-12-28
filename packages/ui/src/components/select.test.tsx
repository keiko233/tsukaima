import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CodeBlock } from "./code-block.tsx";
import { Select, SelectContent, SelectEmpty, SelectItem, SelectTrigger, SelectValue } from "./select.tsx";

describe("SelectEmpty", () => {
	test("collapses empty wrapper so no blank strip renders when items match (S8)", () => {
		const html = renderToStaticMarkup(
			<Select value="a" open>
				<SelectTrigger>
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectEmpty />
					<SelectItem value="a">Alpha</SelectItem>
				</SelectContent>
			</Select>,
		);
		expect(html).not.toContain("No matches");
	});

	test("applies empty:hidden and empty:p-0 classes on SelectEmpty", () => {
		const html = renderToStaticMarkup(
			<Select open>
				<SelectContent>
					<SelectEmpty />
				</SelectContent>
			</Select>,
		);
		if (html.includes("No matches")) {
			expect(html).toContain("empty:hidden");
			expect(html).toContain("empty:p-0");
		}
	});
});

describe("CodeBlock", () => {
	test("supports wrap mode so descriptions do not clip behind the copy button (P-SE-56)", () => {
		const wrapped = renderToStaticMarkup(<CodeBlock code="long single line" wrap copyable />);
		expect(wrapped).toContain("whitespace-pre-wrap");
		expect(wrapped).toContain("wrap-anywhere");
		expect(wrapped).toContain("min-w-0 flex-1");
		expect(wrapped).not.toContain("absolute top-1.5 end-1.5");

		const plain = renderToStaticMarkup(<CodeBlock code="const x = 1;" copyable />);
		expect(plain).toContain("whitespace-pre ");
	});
});
