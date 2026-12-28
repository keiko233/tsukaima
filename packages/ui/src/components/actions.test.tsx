import { describe, expect, test } from "bun:test";
import { Plus, RefreshCw } from "lucide-react";
import { renderToStaticMarkup } from "react-dom/server";
import { Button, IconButton, TextLink } from "../index.ts";

describe("Button", () => {
	test("defaults to secondary variant, md size, and type=button", () => {
		const html = renderToStaticMarkup(<Button>Save</Button>);
		expect(html).toContain('type="button"');
		expect(html).toContain("bg-card");
		expect(html).toContain("border-line2");
		expect(html).toContain("h-8");
		expect(html).toContain("touch:h-11");
		expect(html).toContain("Save");
	});

	test("renders primary, ghost, accent, danger, and filled danger variants", () => {
		const primary = renderToStaticMarkup(<Button variant="primary">Create</Button>);
		expect(primary).toContain("bg-primary");
		expect(primary).toContain("text-primary-foreground");

		const ghost = renderToStaticMarkup(<Button variant="ghost">Cancel</Button>);
		expect(ghost).toContain("bg-transparent");
		expect(ghost).toContain("text-ink-soft");

		const accent = renderToStaticMarkup(<Button variant="accent">Apply</Button>);
		expect(accent).toContain("bg-accent-soft");
		expect(accent).toContain("text-accent-ink");

		const danger = renderToStaticMarkup(<Button variant="danger">Remove</Button>);
		expect(danger).toContain("bg-card");
		expect(danger).toContain("text-destructive");

		const filledDanger = renderToStaticMarkup(
			<Button variant="danger" filled>
				Delete session
			</Button>,
		);
		expect(filledDanger).toContain("bg-destructive-soft");
		expect(filledDanger).toContain("text-destructive");
	});

	test("renders sm, md, lg sizes, icons, and fullWidth", () => {
		const sm = renderToStaticMarkup(<Button size="sm">Small</Button>);
		expect(sm).toContain("h-7");

		const lg = renderToStaticMarkup(
			<Button size="lg" fullWidth leadingIcon={<Plus />} trailingIcon={<RefreshCw />}>
				Create item
			</Button>,
		);
		expect(lg).toContain("h-10");
		expect(lg).toContain("text-base");
		expect(lg).toContain("w-full");
		expect(lg).toContain("Create item");
	});

	test("loading keeps button focusable, sets aria-busy and aria-disabled, and shows spinner", () => {
		const html = renderToStaticMarkup(
			<Button loading variant="primary" leadingIcon={<Plus />}>
				Saving
			</Button>,
		);
		expect(html).toContain('aria-busy="true"');
		expect(html).toContain('aria-disabled="true"');
		expect(html).not.toMatch(/\sdisabled(?:=|\s|>)/);
		expect(html).toContain("animate-spin");
		expect(html).toContain("Saving");

		const noIcon = renderToStaticMarkup(
			<Button loading variant="primary">
				Save changes
			</Button>,
		);
		expect(noIcon).toContain('aria-busy="true"');
		expect(noIcon).toContain("invisible");
		expect(noIcon).toContain("Save changes");
		expect(noIcon).toContain("animate-spin");
	});

	test("disabled sets disabled attribute and opacity-45 style", () => {
		const html = renderToStaticMarkup(<Button disabled>Publish</Button>);
		expect(html).toContain("disabled");
		expect(html).toContain("opacity-45");
	});

	test("render prop keeps link semantics", () => {
		const html = renderToStaticMarkup(<Button render={<a href="/inbox" />}>Open inbox</Button>);
		expect(html).toContain("<a ");
		expect(html).toContain('href="/inbox"');
		expect(html).not.toContain('type="button"');
		expect(html).toContain("Open inbox");
	});
});

describe("IconButton", () => {
	test("sets aria-label, renders tooltip, and omits title attribute", () => {
		const html = renderToStaticMarkup(
			<IconButton label="Refresh" size="sm" icon={<RefreshCw />} title="Should be ignored" />,
		);
		expect(html).toContain('aria-label="Refresh"');
		expect(html).toContain('role="tooltip"');
		expect(html).not.toContain('title="Should be ignored"');
		expect(html).toContain("size-7");
		expect(html).toContain("touch:size-11");
	});

	test("supports toggle pressed state and lg size", () => {
		const html = renderToStaticMarkup(
			<IconButton label="Pin panel" size="lg" pressed icon={<Plus />} />,
		);
		expect(html).toContain('aria-pressed="true"');
		expect(html).toContain("bg-accent-soft");
		expect(html).toContain("text-accent-ink");
		expect(html).toContain("size-10");
	});

	test("disabled uses aria-disabled without HTML disabled so tooltip stays reachable", () => {
		const html = renderToStaticMarkup(<IconButton label="Delete" disabled icon={<Plus />} />);
		expect(html).toContain('aria-disabled="true"');
		expect(html).not.toMatch(/\sdisabled(?:=|\s|>)/);
		expect(html).toContain("opacity-45");
		expect(html).toContain('role="tooltip"');
	});
});

describe("TextLink", () => {
	test("renders quiet inline button or link via render prop", () => {
		const buttonHtml = renderToStaticMarkup(<TextLink leadingIcon={<RefreshCw />}>Retry</TextLink>);
		expect(buttonHtml).toContain('type="button"');
		expect(buttonHtml).toContain("h-6");
		expect(buttonHtml).toContain("text-xs");
		expect(buttonHtml).toContain("text-accent-ink");
		expect(buttonHtml).toContain("Retry");

		const linkHtml = renderToStaticMarkup(
			<TextLink render={<a href="/settings" />}>Open settings</TextLink>,
		);
		expect(linkHtml).toContain("<a ");
		expect(linkHtml).toContain('href="/settings"');
		expect(linkHtml).not.toContain('type="button"');
	});
});
