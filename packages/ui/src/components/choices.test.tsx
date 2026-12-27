import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import {
	Checkbox,
	Chip,
	RadioGroup,
	SegmentedControl,
	Select,
	SelectContent,
	SelectEmpty,
	SelectItem,
	SelectList,
	SelectSearch,
	SelectTrigger,
	SelectValue,
	Switch,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "../index.ts";

describe("Select", () => {
	test("renders localized value before popup opens and supports chip trigger", () => {
		const field = renderToStaticMarkup(
			<Select defaultValue="en">
				<SelectTrigger aria-label="Language" size="md">
					<SelectValue placeholder="Pick" />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="en">English</SelectItem>
					<SelectItem value="zh">Chinese</SelectItem>
				</SelectContent>
			</Select>,
		);
		expect(field).toContain('aria-label="Language"');
		expect(field).toContain("h-8");
		expect(field).toContain("English");
		expect(field).not.toContain("Chinese");

		const chip = renderToStaticMarkup(
			<Select defaultValue="all">
				<SelectTrigger aria-label="Status filter" variant="chip">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					<SelectSearch />
					<SelectEmpty />
					<SelectList>
						<SelectItem value="all">Status: All</SelectItem>
					</SelectList>
				</SelectContent>
			</Select>,
		);
		expect(chip).toContain("rounded-full");
		expect(chip).toContain("h-7");
		expect(chip).toContain("Status: All");
	});
});

describe("Switch", () => {
	test("exposes switch role, checked state, loading busy state, and label", () => {
		const html = renderToString(
			<Switch checked loading label="Auto save" onCheckedChange={() => {}} />,
		);
		expect(html).toContain('role="switch"');
		expect(html).toContain('aria-checked="true"');
		expect(html).toContain('aria-busy="true"');
		expect(html).toContain("disabled");
		expect(html).toContain("Auto save");
	});
});

describe("Checkbox", () => {
	test("supports checked, indeterminate (mixed), label, and description", () => {
		const mixed = renderToString(
			<Checkbox
				checked={false}
				indeterminate
				label="Select all"
				description="Applies to visible rows"
				onCheckedChange={() => {}}
			/>,
		);
		expect(mixed).toContain('role="checkbox"');
		expect(mixed).toContain('aria-checked="mixed"');
		expect(mixed).toContain("Select all");
		expect(mixed).toContain("Applies to visible rows");
		expect(mixed).toContain("aria-describedby=");
	});
});

describe("RadioGroup", () => {
	test("renders radiogroup with descriptions and checked radio", () => {
		const html = renderToString(
			<RadioGroup
				aria-label="Reply mode"
				value="always"
				onValueChange={() => {}}
				options={[
					{ value: "off", label: "Off", description: "Never reply" },
					{ value: "always", label: "Always", description: "Reply to every message" },
				]}
			/>,
		);
		expect(html).toContain('role="radiogroup"');
		expect(html).toContain('aria-label="Reply mode"');
		expect(html).toContain('aria-checked="true"');
		expect(html).toContain("Always");
		expect(html).toContain("Reply to every message");
	});
});

describe("SegmentedControl", () => {
	test("uses radiogroup semantics, non-wrapping track, and sm/md sizing", () => {
		const html = renderToString(
			<SegmentedControl
				aria-label="Density"
				size="sm"
				fullWidth
				value="standard"
				onValueChange={() => {}}
				options={[
					{ value: "brief", label: "Brief" },
					{ value: "standard", label: "Standard" },
					{ value: "detailed", label: "Detailed" },
				]}
			/>,
		);
		expect(html).toContain('role="radiogroup"');
		expect(html).toContain("flex-nowrap");
		expect(html).toContain("h-7");
		expect(html).toContain("w-full");
		expect(html).toContain('aria-checked="true"');
		expect(html).toContain("Standard");
	});
});

describe("Tabs", () => {
	test("renders counts and keeps inactive panels mounted", () => {
		const html = renderToString(
			<Tabs defaultValue="changes">
				<TabsList aria-label="Workspace panels">
					<TabsTrigger value="progress">Progress</TabsTrigger>
					<TabsTrigger value="changes" count={3}>
						Changes
					</TabsTrigger>
				</TabsList>
				<TabsContent value="progress">Progress panel</TabsContent>
				<TabsContent value="changes">Changes panel</TabsContent>
			</Tabs>,
		);
		expect(html).toContain('role="tablist"');
		expect(html).toContain('aria-selected="true"');
		expect(html).toContain("tabular-nums");
		expect(html).toContain(">3</span>");
		expect(html).toContain("Progress panel");
		expect(html).toContain("Changes panel");
	});
});

describe("Chip", () => {
	test("filter chip sets aria-pressed and count; removable chip adds named remove button", () => {
		const filter = renderToStaticMarkup(
			<Chip selected count={4} onSelectedChange={() => {}}>
				Waiting
			</Chip>,
		);
		expect(filter).toContain('aria-pressed="true"');
		expect(filter).toContain("bg-accent-soft");
		expect(filter).toContain("border-accent-line");
		expect(filter).toContain(">4</span>");

		const removable = renderToStaticMarkup(<Chip onRemove={() => {}}>urge</Chip>);
		expect(removable).toContain('aria-label="Remove “urge”"');
		expect(removable).not.toContain("aria-pressed");
	});
});
