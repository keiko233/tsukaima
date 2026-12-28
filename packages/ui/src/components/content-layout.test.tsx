import { describe, expect, test } from "bun:test";
import { Inbox, Trash2 } from "lucide-react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import {
	Avatar,
	Banner,
	Button,
	CodeBlock,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	EmptyState,
	ErrorState,
	KeyValue,
	ListRow,
	ListRowIconTile,
	LocaleProvider,
	Meter,
	PageHeader,
	partitionHeaderActions,
	PreferenceRow,
	Resizable,
	ResizableHandle,
	ResizablePanel,
	RunLedger,
	SectionBand,
	SectionLabel,
	SelectionBar,
	SettingsGroup,
	SettingsMoreRow,
	SidebarHeader,
	Skeleton,
	Table,
	Toolbar,
	ToolbarDivider,
} from "../index.ts";

describe("PageHeader", () => {
	test("renders heading level, meta separated by dot, back button, and structured actions", () => {
		const html = renderToStaticMarkup(
			<PageHeader
				title="Schedules"
				meta={["2 running", "1 waiting"]}
				back={{ label: "Back to tasks", onBack: () => {} }}
				actions={[
					{ id: "dup", label: "Duplicate", icon: <span />, onSelect: () => {} },
					{ id: "new", label: "New schedule", icon: <span />, primary: true, onSelect: () => {} },
				]}
			/>,
		);
		expect(html).toContain("<h1");
		expect(html).toContain("Schedules");
		expect(html).toContain("2 running");
		expect(html).toContain("·");
		expect(html).toContain("1 waiting");
		expect(html).toContain('aria-label="Back to tasks"');
		expect(html).toContain("Duplicate");
		expect(html).toContain("New schedule");

		const h2 = renderToStaticMarkup(<PageHeader headingLevel={2} list title="Inbox" />);
		expect(h2).toContain("<h2");
		expect(h2).toContain("max-md:text-xl");
		expect(h2).not.toContain('aria-label="Back');
	});

	test("partitionHeaderActions enforces desktop order, toggles, overflow, and compact 2-item priority", () => {
		const sample = [
			{ id: "forced", label: "Forced", icon: null, overflow: true },
			{ id: "p1", label: "Primary 1", icon: null, primary: true },
			{ id: "p2", label: "Primary 2", icon: null, primary: true },
			{ id: "tog", label: "Panel", icon: null, pressed: false },
			{ id: "s1", label: "S1", icon: null },
			{ id: "stop", label: "Stop", icon: null, destructive: true },
			{ id: "s2", label: "S2", icon: null },
			{ id: "s3", label: "S3", icon: null },
		];
		const desktop = partitionHeaderActions(sample, false);
		expect(desktop.primary?.id).toBe("p1");
		expect(desktop.toggles.map((a) => a.id)).toEqual(["tog"]);
		expect(desktop.visibleSecondary.map((a) => a.id)).toEqual(["p2", "s1", "stop"]);
		expect(desktop.overflow.map((a) => a.id)).toEqual(["forced", "s2", "s3"]);

		const compact = partitionHeaderActions(sample, true);
		expect(compact.compactVisible.map((a) => a.id)).toEqual(["p1", "stop"]);
		expect(compact.overflow.map((a) => a.id)).toEqual(["forced", "p2", "tog", "s1", "s2", "s3"]);
	});
});

describe("Toolbar and SelectionBar", () => {
	test("renders named toolbar primitive with divider and trailing slot", () => {
		const html = renderToString(
			<Toolbar
				label="Task filters"
				leading={
					<>
						<Button size="sm">All</Button>
						<ToolbarDivider />
						<Button size="sm">Active</Button>
					</>
				}
				trailing="4 tasks"
			/>,
		);
		expect(html).toContain('role="toolbar"');
		expect(html).toContain('aria-label="Task filters"');
		expect(html).toContain("4 tasks");
		expect(html).toContain('role="separator"');
	});

	test("SelectionBar hides when count is 0 and renders actions + clear when > 0", () => {
		expect(
			renderToStaticMarkup(
				<SelectionBar count={0} label="Selection" actions={[]} onClear={() => {}} />,
			),
		).toBe("");

		const html = renderToString(
			<LocaleProvider
				locale="zh-cn"
				messages={{ toolbar: { selectedCount: "已选 {count} 个", clearSelection: "清除选择" } }}
			>
				<SelectionBar
					count={3}
					label="Selection actions"
					actions={[
						{ id: "del", label: "Delete", icon: <Trash2 />, destructive: true, run: () => {} },
					]}
					onClear={() => {}}
				/>
			</LocaleProvider>,
		);
		expect(html).toContain('role="toolbar"');
		expect(html).toContain("已选 3 个");
		expect(html).toContain("Delete");
		expect(html).toContain('aria-label="清除选择"');
		expect(html).toContain("bg-primary");
		expect(html).toContain("shadow-floating");
	});
});

describe("ListRow, SidebarHeader, SectionLabel, SectionBand", () => {
	test("renders item, nav, and page variants with selected aria-current and sibling actions", () => {
		const html = renderToStaticMarkup(
			<ul>
				<ListRow
					variant="item"
					selected
					leading={<ListRowIconTile icon={<Inbox />} />}
					title="Camping trip"
					description="3 candidates"
					meta="14:20"
					render={<a href="/inbox/1" />}
					actions={<Button size="sm">Open</Button>}
				/>
				<ListRow
					variant="nav"
					selected
					leading={<Inbox />}
					title="Now"
					meta={4}
					render={<a href="/tasks" />}
				/>
				<ListRow variant="page" title="Weather report" description="Daily 08:00" meta="Tomorrow" />
			</ul>,
		);
		expect(html).toContain('data-selected="true"');
		expect(html).toContain("bg-accent-soft");
		expect(html).toContain('aria-current="page"');
		expect(html).toContain("Camping trip");
		expect(html).toContain("3 candidates");
		expect(html).toContain("border-b border-border");
		// C-ROW-06: meta shares the title row so it lines up with the title line.
		expect(html).toMatch(/items-baseline justify-between[^>]*><span[^>]*>Camping trip<\/span><span[^>]*>14:20<\/span><\/span>/);
		// Actions button must be a sibling of <a>, never nested inside it.
		expect(html).toMatch(/<\/a><div[^>]*><button[^>]*>.*Open.*<\/button><\/div><\/li>/);
	});

	test("keeps description truncated by default and supports descriptionLines='auto'", () => {
		const single = renderToStaticMarkup(
			<ul>
				<ListRow variant="page" title="Single" description="Long single-line description" />
			</ul>,
		);
		expect(single).toMatch(/class="[^"]*truncate[^"]*">Long single-line description</u);

		const auto = renderToStaticMarkup(
			<ul>
				<ListRow
					variant="page"
					descriptionLines="auto"
					title="Multi"
					description={<span className="line-clamp-2">Multi-line memory content</span>}
				/>
			</ul>,
		);
		expect(auto).not.toMatch(/class="[^"]*truncate[^"]*"><span class="line-clamp-2"/u);
		expect(auto).toContain('class="line-clamp-2"');
	});

	test("renders SidebarHeader, SectionLabel, and SectionBand", () => {
		const html = renderToStaticMarkup(
			<>
				<SidebarHeader title="Tasks" actions={<Button size="sm">New</Button>} />
				<SectionLabel count={4}>Needs you</SectionLabel>
				<SectionBand count={2}>Running</SectionBand>
			</>,
		);
		expect(html).toContain("Tasks");
		expect(html).toContain("Needs you");
		expect(html).toContain("Running");
		expect(html).toContain("bg-sunk");
	});
});

describe("PreferenceRow, SettingsGroup, SettingsMoreRow, Disclosure", () => {
	test("renders PreferenceRow modified dot, reset link, and SettingsGroup card body", () => {
		const html = renderToStaticMarkup(
			<SettingsGroup title="Pacing" description="Applies to all chats">
				<PreferenceRow
					htmlFor="rate"
					label="Max replies per minute"
					hint="Queued when exceeded"
					modified={{ text: "Default is 20", onReset: () => {} }}
				>
					<span id="rate">12</span>
				</PreferenceRow>
				<SettingsMoreRow label="More pacing" count={11} modifiedCount={1}>
					<div>Hidden row</div>
				</SettingsMoreRow>
			</SettingsGroup>,
		);
		expect(html).toContain("Pacing");
		expect(html).toContain("bg-card");
		expect(html).toContain("rounded-xl");
		expect(html).toContain("Default is 20");
		expect(html).toContain("Reset to default");
		expect(html).toContain("More pacing");
		expect(html).toContain("1 changed");
		expect(html).toContain("11 items");
		expect(html).toContain('aria-expanded="false"');
		expect(html).not.toContain("Hidden row");
	});

	test("renders Disclosure open/closed state with leading chevron", () => {
		const closed = renderToStaticMarkup(
			<Disclosure open={false}>
				<DisclosureTrigger>Closed</DisclosureTrigger>
				<DisclosurePanel>Hidden body</DisclosurePanel>
			</Disclosure>,
		);
		expect(closed).toContain('aria-expanded="false"');
		expect(closed).not.toContain("Hidden body");

		const opened = renderToStaticMarkup(
			<Disclosure defaultOpen>
				<DisclosureTrigger>Open</DisclosureTrigger>
				<DisclosurePanel>Visible body</DisclosurePanel>
			</Disclosure>,
		);
		expect(opened).toContain('aria-expanded="true"');
		expect(opened).toContain("Visible body");
	});
});

describe("Table", () => {
	test("renders semantic table with scoped headers and selected row", () => {
		const html = renderToStaticMarkup(
			<Table
				label="Models"
				rows={[
					{ id: "a", name: "Alpha", price: "$1" },
					{ id: "b", name: "Beta", price: "$2" },
				]}
				rowKey={(r) => r.id}
				selectedKey="b"
				columns={[
					{ id: "name", header: "Name", cell: (r) => r.name },
					{ id: "price", header: "Price", align: "end", cell: (r) => r.price },
				]}
			/>,
		);
		expect(html).toContain("<table");
		expect(html).toContain('scope="col"');
		expect(html).toContain('scope="row"');
		expect(html).toContain("bg-accent-soft");
		expect(html).toContain('aria-selected="true"');
		expect(html).toContain("text-end");
	});
});

describe("RunLedger", () => {
	const steps = [
		{
			id: "s1",
			state: "ok" as const,
			title: "Collect photos",
			meta: "14:24",
			detail: "24 files",
			outputKind: "raw" as const,
			output: "ls output",
		},
		{
			id: "s2",
			state: "ok" as const,
			title: "Patch policy",
			meta: "14:25",
			outputKind: "diff" as const,
			output: "+timeout=60",
		},
		{
			id: "s3",
			state: "bad" as const,
			title: "Upload archive",
			meta: "14:26",
			detail: "Connection reset",
			outputKind: "failure" as const,
			output: "ERR_RESET",
		},
		{ id: "s4", state: "run" as const, title: "Retry upload", meta: "5s" },
	];

	test("respects brief, standard, and detailed densities and explicit outputKind", () => {
		const brief = renderToStaticMarkup(<RunLedger label="Steps" steps={steps} density="brief" />);
		expect(brief).toContain("Collect photos");
		expect(brief).not.toContain("24 files");
		expect(brief).not.toContain("ls output");
		expect(brief).not.toContain("+timeout=60");
		expect(brief).toContain("Connection reset");

		const standard = renderToStaticMarkup(
			<RunLedger label="Steps" steps={steps} density="standard" />,
		);
		expect(standard).toContain("24 files");
		expect(standard).toContain("+timeout=60");
		expect(standard).not.toContain("ls output");
		expect(standard).toContain("ERR_RESET");

		const detailed = renderToStaticMarkup(
			<RunLedger label="Steps" steps={steps} density="detailed" />,
		);
		expect(detailed).toContain("ls output");
		expect(detailed).toContain("+timeout=60");
		expect(detailed).toContain("ERR_RESET");
	});

	test("renders collapsible running bar with Stop link as sibling of trigger", () => {
		const html = renderToString(
			<RunLedger
				label="Run steps"
				steps={steps}
				collapsible={{ summary: "Step 3 of 3", elapsed: "1:04", onStop: () => {} }}
			/>,
		);
		expect(html).toContain("bg-accent-soft");
		expect(html).toContain("Step 3 of 3");
		expect(html).toContain("1:04");
		expect(html).toContain("Stop");
		// Stop button sits outside the collapsible trigger button.
		expect(html).toMatch(/<\/button><button[^>]*>Stop<\/button>/);
	});

	test("uses explicit collapsible.state instead of deriving from steps (C15)", () => {
		const completedWithFailedTool = renderToString(
			<RunLedger
				label="Done with tool warning"
				steps={[
					{ id: "s1", state: "bad", title: "Optional probe failed" },
					{ id: "s2", state: "ok", title: "Recovered" },
				]}
				collapsible={{ state: "ok", summary: "2 steps done" }}
			/>,
		);
		expect(completedWithFailedTool).toContain("bg-sunk");
		expect(completedWithFailedTool).not.toContain("bg-accent-soft");
		// Header bar icon uses ok state rather than failed step icon.
		expect(completedWithFailedTool).toContain("text-success");

		const failedRun = renderToString(
			<RunLedger
				label="Failed run"
				steps={[{ id: "s1", state: "ok", title: "Read file" }]}
				collapsible={{ state: "bad", summary: "Run failed: boom" }}
			/>,
		);
		expect(failedRun).toContain("text-destructive");
		expect(failedRun).not.toContain("text-success");
	});
});

describe("Meter, KeyValue, EmptyState, ErrorState, Banner, Skeleton, Avatar, CodeBlock, Resizable", () => {
	test("Meter supports level, progress, indeterminate, and segmented modes", () => {
		const level = renderToString(<Meter label="Context" value={40} max={100} valueText="40%" />);
		expect(level).toContain('role="meter"');
		expect(level).toContain("40%");

		const progress = renderToString(<Meter label="Upload" kind="progress" value={50} max={100} />);
		expect(progress).toContain('role="progressbar"');

		const unknown = renderToString(<Meter label="Preparing" />);
		expect(unknown).toContain('role="progressbar"');

		const segmented = renderToString(
			<Meter
				label="Usage"
				max={100}
				segments={[
					{ id: "m", label: "Messages", value: 30, tone: 1 },
					{ id: "t", label: "Tools", value: 20, tone: 2 },
				]}
			/>,
		);
		expect(segmented).toContain("bg-chart-1");
		expect(segmented).toContain("bg-chart-2");
		expect(segmented).toContain("Messages");
		expect(segmented).toContain("Tools");
	});

	test("KeyValue, EmptyState, ErrorState, Banner, Skeleton, Avatar, CodeBlock, Resizable", () => {
		const kv = renderToStaticMarkup(
			<KeyValue items={[{ id: "v", label: "Version", value: "1.2.3", mono: true }]} />,
		);
		expect(kv).toContain("<dl");
		expect(kv).toContain("font-mono");
		expect(kv).toContain("1.2.3");
		expect(kv).toContain("[&amp;+&amp;]:border-t");

		const empty = renderToStaticMarkup(
			<EmptyState
				icon={<Inbox />}
				title="No schedules"
				description="Create one to start."
				action={<Button variant="primary">New schedule</Button>}
			/>,
		);
		expect(empty).toContain("No schedules");
		expect(empty).toContain("max-w-[280px]");

		const err = renderToStaticMarkup(
			<ErrorState
				variant="row"
				title="Load failed"
				description="Timed out."
				details="STACK"
				onRetry={() => {}}
			/>,
		);
		expect(err).toContain('role="alert"');
		expect(err).toContain("Retry");
		expect(err).toContain("Details");
		expect(err).not.toContain("STACK");

		const infoBanner = renderToStaticMarkup(
			<Banner tone="warning" variant="bar" title="Disconnected">
				From 14:32
			</Banner>,
		);
		expect(infoBanner).toContain('role="status"');
		expect(infoBanner).toContain("bg-warning-soft");
		expect(infoBanner).toContain("min-h-10");
		expect(infoBanner).toContain("py-1.5");

		const dangerBanner = renderToStaticMarkup(
			<Banner tone="danger" title="Error">
				Bad state
			</Banner>,
		);
		expect(dangerBanner).toContain('role="alert"');
		expect(dangerBanner).toContain("bg-destructive-soft");

		const skel = renderToStaticMarkup(<Skeleton variant="rows" count={2} delayMs={0} />);
		expect(skel).toContain('aria-busy="true"');
		expect(skel).toContain('aria-label="Loading"');

		const avatar = renderToString(<Avatar name="alice" size={40} shape="square" />);
		expect(avatar).toContain("rounded-lg");
		expect(avatar).toContain("A");
		const brand = renderToStaticMarkup(<Avatar assistant name="Tsukaima" size={32} />);
		expect(brand).toContain("bg-primary");
		expect(brand).toContain("ts");

		const code = renderToStaticMarkup(<CodeBlock code="const x = 1;" label="Example" />);
		expect(code).toContain("bg-sunk");
		expect(code).toContain("const x = 1;");
		expect(code).toContain('aria-label="Copy code"');
		expect(code).toContain("flex min-w-0 items-start");
		expect(code).not.toContain("absolute top-1.5 end-1.5");

		const split = renderToString(
			<Resizable orientation="horizontal">
				<ResizablePanel id="a" minSize="240px">
					A
				</ResizablePanel>
				<ResizableHandle aria-label="Resize" />
				<ResizablePanel id="b" minSize="240px">
					B
				</ResizablePanel>
			</Resizable>,
		);
		expect(split).toContain('role="separator"');
	});

	test("applies wrap-anywhere to long unbroken text in RunLedger, Banner, and ErrorState", () => {
		const longUnbrokenText =
			"interaction.status_update:3,output.audio.start:1,output.transcript.delta:2";
		const ledger = renderToStaticMarkup(
			<RunLedger
				label="Steps"
				steps={[
					{
						id: "s1",
						state: "ok",
						title: longUnbrokenText,
						detail: longUnbrokenText,
						meta: "22:39 · 0s",
					},
				]}
			/>,
		);
		expect(ledger).toContain("min-w-0 flex-1 wrap-anywhere text-sm text-ink");
		expect(ledger).toContain("mt-2 text-xs wrap-anywhere");

		const banner = renderToStaticMarkup(
			<Banner tone="danger" title={longUnbrokenText}>
				{longUnbrokenText}
			</Banner>,
		);
		expect(banner).toContain("wrap-anywhere");

		const err = renderToStaticMarkup(
			<ErrorState variant="row" title={longUnbrokenText} description={longUnbrokenText} />,
		);
		expect(err).toContain("wrap-anywhere");
	});
});
