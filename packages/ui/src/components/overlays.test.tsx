import { describe, expect, test } from "bun:test";
import { Archive, MessageSquare, Settings, Trash2 } from "lucide-react";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import {
	Button,
	CommandPalette,
	ConfirmDialog,
	Dialog,
	DialogContent,
	Drawer,
	LocaleProvider,
	Menu,
	MenuContent,
	MenuGroup,
	MenuGroupLabel,
	MenuItem,
	MenuSeparator,
	MenuTrigger,
	Popover,
	PopoverContent,
	PopoverDescription,
	PopoverTitle,
	PopoverTrigger,
	SaveBar,
	TOAST_DURATIONS,
	ToastProvider,
	Tooltip,
	UnsavedChangesDialog,
	UnsavedChangesProvider,
	createUndoTimer,
	createUnsavedRegistry,
	filterPaletteItems,
	groupPaletteItems,
	isSaveShortcut,
	pickActiveSaveBar,
	resolvePaletteHighlight,
	resolveToastDuration,
	type PaletteItem,
	type SaveBarEntry,
	type UndoTimerClock,
} from "../index.ts";

function fakeEl(containsSet: readonly unknown[] = []): Element {
	return {
		contains: (target: unknown) => containsSet.includes(target),
	} as unknown as Element;
}

describe("Dialog", () => {
	test("renders accessible title, description, footer, and size classes", () => {
		const html = renderToString(
			<Dialog open onOpenChange={() => {}}>
				<DialogContent
					title="New schedule"
					description="Run a prompt on a recurring cadence."
					size="lg"
					footer={
						<>
							<Button variant="ghost">Cancel</Button>
							<Button variant="primary">Create schedule</Button>
						</>
					}
				>
					<input aria-label="Title" defaultValue="" />
				</DialogContent>
			</Dialog>,
		);
		expect(html).toContain('role="dialog"');
		expect(html).toContain("New schedule");
		expect(html).toContain("Run a prompt on a recurring cadence.");
		expect(html).toContain("max-w-dialog-lg");
		expect(html).toContain("rounded-2xl");
		expect(html).toContain("shadow-overlay");
		expect(html).toContain("Create schedule");
		expect(html).toContain('aria-label="Close"');
	});
});

describe("ConfirmDialog", () => {
	test("renders alertdialog with danger filled confirm, optional alternative, and cancel", () => {
		const html = renderToString(
			<ConfirmDialog
				open
				onOpenChange={() => {}}
				title="Delete session “Packing list”?"
				description="64 messages will be removed. The group itself is unaffected."
				confirmLabel="Delete session"
				confirmIcon={<Trash2 />}
				alternative={{ label: "Archive instead", icon: <Archive />, onSelect: () => {} }}
				onConfirm={() => {}}
			/>,
		);
		expect(html).toContain('role="alertdialog"');
		expect(html).toContain("max-w-confirm");
		expect(html).toContain("Delete session “Packing list”?");
		expect(html).toContain("bg-destructive-soft");
		expect(html).toContain("Archive instead");
		expect(html).toContain("Cancel");
	});
});

describe("UnsavedChangesGuard", () => {
	test("registry tracks dirty entries accurately", () => {
		const registry = createUnsavedRegistry();
		expect(registry.hasDirty()).toBe(false);
		expect(registry.getDirtyEntries()).toEqual([]);

		registry.set("a", {
			dirty: false,
			name: "Models",
			count: 0,
			save: async () => true,
			discard: () => {},
		});
		expect(registry.hasDirty()).toBe(false);

		registry.set("b", {
			dirty: true,
			name: "Pacing",
			count: 2,
			save: async () => true,
			discard: () => {},
		});
		expect(registry.hasDirty()).toBe(true);
		expect(registry.getDirtyEntries().map((e) => e.name)).toEqual(["Pacing"]);

		registry.delete("b");
		expect(registry.hasDirty()).toBe(false);

		registry.set("c", {
			dirty: true,
			name: "Tools",
			count: 1,
			save: async () => true,
			discard: () => {},
		});
		registry.set("d", {
			dirty: true,
			name: "Policies",
			count: 3,
			save: async () => true,
			discard: () => {},
		});
		registry.markClean(["c"]);
		expect(registry.getDirtyEntries().map((e) => e.name)).toEqual(["Policies"]);
		registry.markClean(["d"]);
		expect(registry.hasDirty()).toBe(false);
		registry.set("c", {
			dirty: true,
			name: "Tools",
			count: 1,
			save: async () => true,
			discard: () => {},
		});
		expect(registry.hasDirty()).toBe(true);
		expect(registry.getDirtyEntries().map((e) => e.name)).toEqual(["Tools"]);
	});

	test("UnsavedChangesDialog renders localized copy and three actions", () => {
		const html = renderToString(
			<LocaleProvider
				locale="zh-CN"
				messages={{
					unsavedChanges: {
						title: "保存对「{name}」的改动吗？",
						body: "改了 {count} 项。不保存就离开，会恢复成原来的值。",
						saveAndLeave: "保存并离开",
						dontSave: "不保存",
						stayHere: "留在这里",
					},
				}}
			>
				<UnsavedChangesDialog
					open
					name="节奏"
					count={2}
					onSaveAndLeave={() => {}}
					onDiscardAndLeave={() => {}}
					onStay={() => {}}
				/>
			</LocaleProvider>,
		);
		expect(html).toContain('role="alertdialog"');
		expect(html).toContain("保存对「节奏」的改动吗？");
		expect(html).toContain("改了 2 项。");
		expect(html).toContain("保存并离开");
		expect(html).toContain("不保存");
		expect(html).toContain("留在这里");
	});
});

describe("Drawer", () => {
	test("renders right drawer with inspector width and bottom drawer with handle", () => {
		const rightHtml = renderToString(
			<Drawer open onOpenChange={() => {}} side="right" title="Session panel">
				<div>Details</div>
			</Drawer>,
		);
		expect(rightHtml).toContain("w-inspector");
		expect(rightHtml).toContain("bg-sidebar");
		expect(rightHtml).toContain("Session panel");

		const bottomHtml = renderToString(
			<Drawer open onOpenChange={() => {}} side="bottom" title="Panel sheet">
				<div>Sheet body</div>
			</Drawer>,
		);
		expect(bottomHtml).toContain("rounded-t-2xl");
		expect(bottomHtml).toContain("Resize drawer");
	});
});

describe("Popover and Menu", () => {
	test("Popover renders floating panel with title and description", () => {
		const html = renderToString(
			<Popover defaultOpen>
				<PopoverTrigger>Open info</PopoverTrigger>
				<PopoverContent>
					<PopoverTitle>Details</PopoverTitle>
					<PopoverDescription>Extra context</PopoverDescription>
				</PopoverContent>
			</Popover>,
		);
		expect(html).toContain("shadow-floating");
		expect(html).toContain("rounded-xl");
		expect(html).toContain("Details");
		expect(html).toContain("Extra context");
	});

	test("Menu renders groups, shortcut kbd, and destructive styling", () => {
		const html = renderToString(
			<Menu defaultOpen>
				<MenuTrigger>More</MenuTrigger>
				<MenuContent>
					<MenuGroup>
						<MenuGroupLabel>Session</MenuGroupLabel>
						<MenuItem icon={<Settings />} shortcut="Ctrl S">
							Save
						</MenuItem>
					</MenuGroup>
					<MenuSeparator />
					<MenuItem destructive icon={<Trash2 />}>
						Delete session
					</MenuItem>
				</MenuContent>
			</Menu>,
		);
		expect(html).toContain('role="menu"');
		expect(html).toContain("Session");
		expect(html).toContain("<kbd");
		expect(html).toContain("text-destructive");
		expect(html).not.toContain("bg-destructive-soft");
		expect(html).toContain("Delete session");
	});
});

describe("Tooltip", () => {
	test("renders primary floating tooltip and hides on touch", () => {
		const html = renderToStaticMarkup(
			<Tooltip content="Refresh list">
				<button type="button" aria-label="Refresh" />
			</Tooltip>,
		);
		expect(html).toContain('role="tooltip"');
		expect(html).toContain("bg-primary");
		expect(html).toContain("text-primary-foreground");
		expect(html).toContain("touch:hidden");
		expect(html).toContain("z-80");
	});
});

describe("Toast", () => {
	test("resolveToastDuration follows C-TST-03 lifetimes", () => {
		expect(resolveToastDuration({ status: "success" })).toBe(TOAST_DURATIONS.success);
		expect(resolveToastDuration({ status: "info" })).toBe(TOAST_DURATIONS.info);
		expect(resolveToastDuration({ undo: () => {} })).toBe(8000);
		expect(resolveToastDuration({ status: "success", undo: () => {} })).toBe(8000);
		expect(resolveToastDuration({ status: "error" })).toBe(Number.POSITIVE_INFINITY);
		expect(resolveToastDuration({ status: "loading" })).toBe(Number.POSITIVE_INFINITY);
		expect(resolveToastDuration({ status: "success", duration: 1200 })).toBe(1200);
	});

	test("createUndoTimer pauses, resumes, and cancels accurately", () => {
		let now = 1000;
		let nextId = 1;
		const scheduled = new Map<number, { fn: () => void; at: number }>();
		const clock: UndoTimerClock = {
			now: () => now,
			setTimeout: (fn, ms) => {
				const id = nextId++;
				scheduled.set(id, { fn, at: now + ms });
				return id as unknown as ReturnType<typeof setTimeout>;
			},
			clearTimeout: (handle) => {
				scheduled.delete(handle as unknown as number);
			},
		};
		const advance = (ms: number) => {
			now += ms;
			for (const [id, task] of scheduled.entries()) {
				if (task.at <= now) {
					scheduled.delete(id);
					task.fn();
				}
			}
		};

		let expired = 0;
		const timer = createUndoTimer(
			8000,
			() => {
				expired += 1;
			},
			clock,
		);

		advance(3000);
		expect(timer.getRemainingMs()).toBe(5000);
		expect(expired).toBe(0);

		timer.pause();
		expect(timer.isPaused()).toBe(true);
		advance(10_000);
		expect(expired).toBe(0);
		expect(timer.getRemainingMs()).toBe(5000);

		timer.resume();
		expect(timer.isPaused()).toBe(false);
		advance(4999);
		expect(expired).toBe(0);
		advance(1);
		expect(expired).toBe(1);

		let cancelledExpired = 0;
		const timer2 = createUndoTimer(
			8000,
			() => {
				cancelledExpired += 1;
			},
			clock,
		);
		timer2.cancel();
		advance(20_000);
		expect(cancelledExpired).toBe(0);
	});

	test("ToastProvider renders region at bottom center with z-70 and dynamic bottom-chrome offset", () => {
		const html = renderToString(
			<ToastProvider>
				<div>App</div>
			</ToastProvider>,
		);
		expect(html).toContain("App");
		expect(html).toContain("z-70");
		expect(html).toContain("--toast-gap");
		expect(html).toContain("data-slot=toast-list");
		expect(html).toContain("--tsukaima-tab-bar-height");
		expect(html).toContain("--tsukaima-save-bar-height");
		expect(html).not.toContain("inset-x-0");
		expect(html).not.toContain("bottom-20");
		expect(html).not.toContain("flex-col-reverse");
	});
});

describe("SaveBar", () => {
	test("hides when dirtyCount is 0 and shows message and actions when dirty", () => {
		const clean = renderToStaticMarkup(
			<SaveBar dirtyCount={0} onSave={() => {}} onDiscard={() => {}} />,
		);
		expect(clean).toBe("");

		const dirty = renderToStaticMarkup(
			<UnsavedChangesProvider>
				<SaveBar dirtyCount={2} onSave={() => {}} onDiscard={() => {}} />
			</UnsavedChangesProvider>,
		);
		expect(dirty).toContain('data-slot="save-bar"');
		expect(dirty).toContain("2 unsaved");
		expect(dirty).toContain('aria-live="polite"');
		expect(dirty).toContain("Discard");
		expect(dirty).toContain("Save");

		const invalid = renderToStaticMarkup(
			<SaveBar dirtyCount={2} invalid invalidCount={1} onSave={() => {}} onDiscard={() => {}} />,
		);
		expect(invalid).toContain("1 need attention");
		expect(invalid).toContain("disabled");

		const invalidCustomMessage = renderToStaticMarkup(
			<SaveBar
				dirtyCount={2}
				message="Draft updated"
				invalid
				invalidCount={3}
				onSave={() => {}}
				onDiscard={() => {}}
			/>,
		);
		expect(invalidCustomMessage).toContain("Draft updated");
		expect(invalidCustomMessage).toContain("3 need attention");

		const saving = renderToStaticMarkup(
			<SaveBar dirtyCount={2} saving onSave={() => {}} onDiscard={() => {}} />,
		);
		expect(saving).toContain('aria-busy="true"');
		// Save button stays focusable (aria-disabled, not HTML disabled) while Discard is disabled.
		const buttons = saving.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
		const discardBtn = buttons.find((b) => b.includes("Discard"));
		const saveBtn = buttons.find((b) => b.includes("Save"));
		expect(discardBtn).toBeDefined();
		expect(saveBtn).toBeDefined();
		expect(discardBtn!).toMatch(/\sdisabled(?:=|\s|>)/);
		expect(saveBtn!).toContain('aria-busy="true"');
		expect(saveBtn!).not.toMatch(/\sdisabled(?:=|\s|>)/);
	});

	test("isSaveShortcut matches Ctrl+S and Cmd+S only", () => {
		expect(
			isSaveShortcut({ key: "s", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }),
		).toBe(true);
		expect(
			isSaveShortcut({ key: "S", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }),
		).toBe(true);
		expect(
			isSaveShortcut({ key: "s", ctrlKey: true, metaKey: false, altKey: true, shiftKey: false }),
		).toBe(false);
		expect(
			isSaveShortcut({ key: "s", ctrlKey: true, metaKey: false, altKey: false, shiftKey: true }),
		).toBe(false);
		expect(
			isSaveShortcut({ key: "k", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }),
		).toBe(false);
	});

	test("pickActiveSaveBar chooses focused surface, else last mounted, and skips bars under open modals", () => {
		const focusedTarget = {};
		const surfaceA = fakeEl([focusedTarget]);
		const surfaceB = fakeEl();
		const barElA = fakeEl();
		const barElB = fakeEl();
		const entries: SaveBarEntry[] = [
			{ id: "a", order: 1, surface: surfaceA, element: barElA, save: () => {} },
			{ id: "b", order: 2, surface: surfaceB, element: barElB, save: () => {} },
		];

		expect(pickActiveSaveBar(entries, null, [])?.id).toBe("b");
		expect(pickActiveSaveBar(entries, focusedTarget as Element, [])?.id).toBe("a");

		const modalWithoutBars = fakeEl();
		expect(pickActiveSaveBar(entries, focusedTarget as Element, [modalWithoutBars])).toBeNull();

		const modalWithBarA = fakeEl([barElA]);
		expect(pickActiveSaveBar(entries, null, [modalWithBarA])?.id).toBe("a");
	});
});

describe("CommandPalette", () => {
	const sampleItems: PaletteItem[] = [
		{
			id: "chat-1",
			group: "chats",
			icon: <MessageSquare />,
			title: "Weekend camp",
			detail: "Packing list",
			run: () => {},
		},
		{
			id: "contact-1",
			group: "contacts",
			icon: <MessageSquare />,
			title: "Alice",
			run: () => {},
		},
		{
			id: "set-1",
			group: "settings",
			icon: <Settings />,
			title: "Models",
			detail: "Routing and providers",
			run: () => {},
		},
	];

	test("filters by query and group, preserves matched items, and keeps canonical group order", () => {
		expect(filterPaletteItems(sampleItems, "packing", "all").map((i) => i.id)).toEqual(["chat-1"]);
		expect(filterPaletteItems(sampleItems, "", "settings").map((i) => i.id)).toEqual(["set-1"]);
		const withMatched: PaletteItem[] = [
			...sampleItems,
			{
				id: "pre-matched",
				group: "library",
				icon: <MessageSquare />,
				title: "Camp album",
				matched: true,
				keepOpen: true,
				run: () => {},
			},
		];
		expect(filterPaletteItems(withMatched, "zz-unmatched", "all").map((i) => i.id)).toEqual([
			"pre-matched",
		]);
		expect(filterPaletteItems(withMatched, "zz-unmatched", "chats")).toEqual([]);
		const grouped = groupPaletteItems([sampleItems[2]!, sampleItems[1]!, sampleItems[0]!]);
		expect(grouped.map((g) => g.group)).toEqual(["chats", "settings", "contacts"]);
	});

	test("keeps the first item highlighted until the operator moves the highlight", () => {
		expect(resolvePaletteHighlight(["set-1"], null, false)).toBe("set-1");
		expect(resolvePaletteHighlight(["chat-1", "set-1"], "set-1", false)).toBe("chat-1");
		expect(resolvePaletteHighlight(["chat-1", "set-1"], "set-1", true)).toBe("set-1");
		expect(resolvePaletteHighlight(["chat-1"], "set-1", true)).toBe("chat-1");
		expect(resolvePaletteHighlight([], "set-1", true)).toBeNull();
	});

	test("renders empty state when nothing matches query and hides it while loading (S2)", () => {
		const html = renderToString(
			<CommandPalette
				open
				onOpenChange={() => {}}
				query="nonexistent"
				onQueryChange={() => {}}
				items={sampleItems}
			/>,
		);
		expect(html).toContain('role="dialog"');
		expect(html).toContain("max-w-palette");
		expect(html).toContain("No results for “nonexistent”");
		expect(html).toContain("Actions for selection");

		const loadingHtml = renderToString(
			<CommandPalette
				open
				loading
				onOpenChange={() => {}}
				query="nonexistent"
				onQueryChange={() => {}}
				items={[]}
			/>,
		);
		expect(loadingHtml).not.toContain("No results for “nonexistent”");
	});
});
