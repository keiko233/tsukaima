import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { PluginPage, PluginSection, StatGrid } from "../../../../sdk/src/ui/index.tsx";
import {
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	EditorialDialog,
	EditorialDialogClose,
	EditorialDialogContent,
	EditorialDialogDescription,
	EditorialDialogTitle,
	EditorialDialogTrigger,
	EditorialPopover,
	EditorialPopoverClose,
	EditorialPopoverContent,
	EditorialPopoverDescription,
	EditorialPopoverTitle,
	EditorialPopoverTrigger,
	KeyValue,
	PageHeader,
	PreferenceRow,
	Resizable,
	ResizableHandle,
	ResizablePanel,
	SegmentedControl,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	SettingsGroup,
	Switch,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "../../index.ts";

describe("editorial overlays and migrated content rendering", () => {
	test("renders selected tabs, checked controls and visible preference text", () => {
		const html = renderToString(
			<Tabs value="general">
				<PageHeader title="Preferences" meta={["Personal"]} />
				<TabsList aria-label="Settings pages">
					<TabsTrigger value="general">General</TabsTrigger>
					<TabsTrigger value="advanced">Advanced</TabsTrigger>
				</TabsList>
				<TabsContent value="general">
					<SettingsGroup title="Appearance">
						<PreferenceRow htmlFor="digest" label="Digest" hint="Send a weekly summary">
							<Switch id="digest" checked onCheckedChange={() => {}} />
						</PreferenceRow>
						<SegmentedControl
							aria-label="Theme"
							value="paper"
							onValueChange={() => {}}
							options={[
								{ value: "paper", label: "Warm Paper" },
								{ value: "ink", label: "Deep Ink" },
							]}
						/>
						<KeyValue items={[{ id: "runs", label: "Runs", value: 42, mono: true }]} />
					</SettingsGroup>
				</TabsContent>
				<TabsContent value="advanced">Advanced preferences</TabsContent>
			</Tabs>,
		);
		expect(html).toContain("Preferences");
		expect(html).toContain('role="tablist"');
		expect(html).toContain('aria-selected="true"');
		expect(html).toContain('role="switch"');
		expect(html).toContain('for="digest"');
		expect(html).toContain("Send a weekly summary");
		expect(html).toContain('aria-checked="true"');
		expect(html).toContain("Warm Paper");
		expect(html).toContain("Deep Ink");
		expect(html).toContain("Runs");
		expect(html).toContain("Advanced preferences");
	});

	test("renders a composed select's localized value before the popup opens", () => {
		const html = renderToStaticMarkup(
			<Select defaultValue="paper">
				<SelectTrigger aria-label="Theme">
					<SelectValue placeholder="Choose a theme" />
				</SelectTrigger>
				<SelectContent>
					<SelectItem value="paper">Warm Paper</SelectItem>
					<SelectItem value="ink" label="Deep Ink">
						<span>Deep Ink</span>
					</SelectItem>
				</SelectContent>
			</Select>,
		);
		expect(html).toContain('aria-label="Theme"');
		expect(html).toContain('aria-expanded="false"');
		expect(html).toMatch(/data-slot="select-value"[^>]*>Warm Paper<\/span>/);
		expect(html).not.toContain("Deep Ink");
	});

	test("renders a named resize separator between panels", () => {
		const html = renderToString(
			<Resizable orientation="horizontal">
				<ResizablePanel id="content" minSize="320px">
					Content
				</ResizablePanel>
				<ResizableHandle aria-label="Resize inspector" />
				<ResizablePanel id="inspector" defaultSize="280px" minSize="232px" maxSize="420px">
					Inspector
				</ResizablePanel>
			</Resizable>,
		);
		expect(html).toContain('role="separator"');
		expect(html).toContain('aria-label="Resize inspector"');
		expect(html).toContain('data-slot="resizable-handle"');
		expect(html).toContain("--resizable-panel-size");
	});

	test("renders disclosure open/closed state", () => {
		const html = renderToStaticMarkup(
			<>
				<Disclosure open={false}>
					<DisclosureTrigger>Closed summary</DisclosureTrigger>
					<DisclosurePanel>Closed details</DisclosurePanel>
				</Disclosure>
				<Disclosure defaultOpen>
					<DisclosureTrigger>Open summary</DisclosureTrigger>
					<DisclosurePanel>Open details</DisclosurePanel>
				</Disclosure>
			</>,
		);
		expect(html).toContain('aria-expanded="false"');
		expect(html).toContain('aria-expanded="true"');
		expect(html).toContain("Closed summary");
		expect(html).not.toContain("Closed details");
		expect(html).toContain("Open details");
	});

	test("renders open dialogs and popovers with accessible names", () => {
		const html = renderToString(
			<>
				<EditorialDialog defaultOpen>
					<EditorialDialogTrigger>Edit entry</EditorialDialogTrigger>
					<EditorialDialogContent>
						<EditorialDialogTitle>Entry details</EditorialDialogTitle>
						<EditorialDialogDescription>Change the entry</EditorialDialogDescription>
						<EditorialDialogClose>Finish editing</EditorialDialogClose>
					</EditorialDialogContent>
				</EditorialDialog>
				<EditorialPopover defaultOpen>
					<EditorialPopoverTrigger>More</EditorialPopoverTrigger>
					<EditorialPopoverContent>
						<EditorialPopoverTitle>More actions</EditorialPopoverTitle>
						<EditorialPopoverDescription>Choose an action</EditorialPopoverDescription>
						<EditorialPopoverClose>Close actions</EditorialPopoverClose>
					</EditorialPopoverContent>
				</EditorialPopover>
			</>,
		);
		expect(html).toContain('role="dialog"');
		expect(html).toContain("Edit entry");
		expect(html).toContain("Entry details");
		expect(html).toContain("Change the entry");
		expect(html).toContain("Finish editing");
		expect(html).toContain("More actions");
		expect(html).toContain("Choose an action");
		expect(html).toContain("Close actions");
	});
});

test("plugin sections and stats compose v2 SettingsGroup and KeyValue", () => {
	const html = renderToStaticMarkup(
		<PluginPage title="Panel title">
			<PluginSection title="Service status">
				<StatGrid
					items={[
						{ label: "Requests", value: 42 },
						{ label: "Retries", value: 0 },
					]}
				/>
			</PluginSection>
		</PluginPage>,
	);
	expect(html).toContain('<h2 class="sr-only">Panel title</h2>');
	expect(html).toContain("Service status");
	expect(html).toContain("Requests");
	expect(html).toContain("Retries");
	expect(html).toContain("rounded-xl border border-border bg-card");
	expect(html).toContain("font-mono tabular-nums");
	expect(
		renderToStaticMarkup(
			<PluginPage embedded={false} title="Standalone">
				{null}
			</PluginPage>,
		),
	).toContain("Standalone");
});
