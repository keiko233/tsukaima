import { expect, test, type Locator, type Page } from "@playwright/test";
import { hitSize } from "./helpers.ts";
import { readStackRuntime } from "./stack.ts";

async function openGallery(page: Page, query = "?theme=light&lang=en", hash = ""): Promise<void> {
	const stack = await readStackRuntime();
	await page.goto(new URL(`/dev/components${query}${hash}`, stack.webUrl).toString());
	await expect(page.locator('[data-gallery="Tokens"]')).toBeVisible();
}

async function getEffectiveOpacity(locator: Locator): Promise<number> {
	return locator.evaluate((el) => {
		const win = (
			el as unknown as {
				ownerDocument: { defaultView: { getComputedStyle: (n: unknown) => { opacity: string } } };
			}
		).ownerDocument.defaultView;
		let node: unknown = el;
		let product = 1;
		while (node && typeof (node as { nodeType?: number }).nodeType === "number") {
			const n = node as { nodeType: number; parentElement: unknown };
			if (n.nodeType !== 1) break;
			product *= Number.parseFloat(win.getComputedStyle(n).opacity || "1");
			node = n.parentElement;
		}
		return product;
	});
}

async function assertSheetRect(sheet: Locator, viewport: { width: number; height: number }) {
	// Wait for @ui-sdk/core sheet-scroll-snap enter animation to settle (toolbarBleed is 21px below bottom).
	await expect
		.poll(async () => {
			const box = await sheet.boundingBox();
			if (!box) return false;
			return (
				box.height >= 120 &&
				box.width >= viewport.width - 2 &&
				box.y >= -1 &&
				box.y + box.height <= viewport.height + 24 &&
				box.x >= -1 &&
				box.x + box.width <= viewport.width + 2
			);
		})
		.toBe(true);
}

test.describe("desktop design review 1 assertions", () => {
	test("B1 & M11: Toast is centered inside viewport and clears visible SaveBar", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await openGallery(page, "?theme=light&lang=en", "#save-bar");
		const section = page.locator('[data-gallery="SaveBar"]');
		await section.getByRole("button", { name: "Show toast above SaveBar" }).click();

		const toast = page.locator('[data-slot="toast"]').first();
		await expect(toast).toBeVisible();
		const box = await toast.boundingBox();
		expect(box).not.toBeNull();
		const centerX = box!.x + box!.width / 2;
		expect(Math.abs(centerX - 720)).toBeLessThanOrEqual(12);
		expect(box!.x).toBeGreaterThanOrEqual(0);
		expect(box!.x + box!.width).toBeLessThanOrEqual(1440);
		expect(box!.y + box!.height).toBeLessThanOrEqual(900);
	});

	test("M1: focus-visible rings render with solid 2px outline on key controls", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await openGallery(page, "?theme=light&lang=en", "#run-ledger");
		const ledgerTrigger = page
			.locator('[data-gallery="RunLedger"]')
			.getByRole("button", { name: /4 steps done/u });
		await ledgerTrigger.focus();
		await page.keyboard.press("Shift+Tab");
		await page.keyboard.press("Tab");
		await expect(ledgerTrigger).toBeFocused();
		const outlineStyle = await ledgerTrigger.evaluate((el) => {
			const win = (
				el as unknown as {
					ownerDocument: {
						defaultView: {
							getComputedStyle: (n: unknown) => { outlineStyle: string; outlineWidth: string };
						};
					};
				}
			).ownerDocument.defaultView;
			const cs = win.getComputedStyle(el);
			return { style: cs.outlineStyle, width: cs.outlineWidth };
		});
		expect(outlineStyle.style).toBe("solid");
		expect(outlineStyle.width).toBe("2px");
	});

	test("M2: disabled Switch, Checkbox, and SegmentedControl apply 0.45 opacity once", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await openGallery(page, "?theme=light&lang=en", "#switch");
		const sw = page.locator('[data-gallery="Switch"]').getByRole("switch", { name: "Disabled" });
		const cb = page
			.locator('[data-gallery="Checkbox"]')
			.getByRole("checkbox", { name: "Disabled" });
		const seg = page
			.locator('[data-gallery="SegmentedControl"]')
			.getByRole("radiogroup", { name: "Disabled" })
			.getByRole("radio")
			.first();

		expect(await getEffectiveOpacity(sw)).toBeCloseTo(0.45, 1);
		expect(await getEffectiveOpacity(cb)).toBeCloseTo(0.45, 1);
		expect(await getEffectiveOpacity(seg)).toBeCloseTo(0.45, 1);
	});

	test("M3 & M4: SelectionBar delete uses primary-foreground and Esc respects open overlay", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await openGallery(page, "?theme=light&lang=en", "#toolbar");
		await page
			.locator('[data-gallery="Toolbar"]')
			.getByRole("button", { name: "Show 3 selected" })
			.click();
		const bar = page.getByRole("toolbar", { name: "Selected demo items" });
		await expect(bar).toBeVisible();
		const archiveColor = await bar.getByRole("button", { name: "Archive" }).evaluate(
			(el) =>
				(
					el as unknown as {
						ownerDocument: {
							defaultView: { getComputedStyle: (n: unknown) => { color: string } };
						};
					}
				).ownerDocument.defaultView.getComputedStyle(el).color,
		);
		const deleteColor = await bar.getByRole("button", { name: "Delete item" }).evaluate(
			(el) =>
				(
					el as unknown as {
						ownerDocument: {
							defaultView: { getComputedStyle: (n: unknown) => { color: string } };
						};
					}
				).ownerDocument.defaultView.getComputedStyle(el).color,
		);
		expect(deleteColor).toBe(archiveColor);

		await page
			.locator('[data-gallery="Dialog"]')
			.getByRole("button", { name: "Open dialog", exact: true })
			.click();
		await expect(page.getByRole("dialog", { name: "Create schedule" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog", { name: "Create schedule" })).toBeHidden();
		await expect(bar).toBeVisible();
	});

	test("M5: Menu renders shortcut Kbd once per item", async ({ page }) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await openGallery(page, "?theme=light&lang=en", "#menu");
		await page.locator('[data-gallery="Menu"]').getByRole("button", { name: "Open menu" }).click();
		const editItem = page.getByRole("menuitem", { name: /Edit item/u });
		await expect(editItem).toBeVisible();
		await expect(editItem.locator("kbd")).toHaveCount(1);
	});

	test("M6: Button width stays stable while loading without leading icon", async ({ page }) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await openGallery(page, "?theme=light&lang=en", "#button");
		const matrix = page.locator('[data-gallery="Button"]').getByRole("table", {
			name: "Button matrix",
		});
		const defaultPrimary = matrix
			.getByRole("row", { name: /Default/u })
			.getByRole("button")
			.first();
		const loadingPrimary = matrix
			.getByRole("row", { name: /Loading/u })
			.getByRole("button")
			.first();
		const w1 = (await defaultPrimary.boundingBox())!.width;
		const w2 = (await loadingPrimary.boundingBox())!.width;
		expect(Math.abs(w1 - w2)).toBeLessThanOrEqual(1);
	});

	test("M7: PageHeader caps desktop secondary actions to 3 and puts rest in overflow Menu", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await openGallery(page, "?theme=light&lang=en", "#page-header");
		const section = page.locator('[data-gallery="PageHeader"]');
		await expect(section.getByRole("button", { name: "Edit item" })).toBeVisible();
		await expect(section.getByRole("button", { name: "Duplicate item" })).toBeVisible();
		await expect(section.getByRole("button", { name: "Export summary" })).toBeVisible();
		await expect(section.getByRole("button", { name: "Archive" })).toHaveCount(0);
		await section.getByRole("button", { name: "More actions" }).click();
		await expect(page.getByRole("menuitem", { name: "Archive" })).toBeVisible();
		await expect(page.getByRole("menuitem", { name: "Delete item" })).toBeVisible();
	});

	test("M9 & Minor 1-6: RunLedger outputKind, Status stroke, Banner height, KeyValue border, Palette auto-highlight, Dialog close 32px, disabled IconButton focus", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await openGallery(page, "?theme=light&lang=en", "#run-ledger");
		const ledger = page.locator('[data-gallery="RunLedger"]');
		await expect(ledger.getByLabel("policy.diff")).toBeVisible();
		await expect(ledger.getByLabel("error.log")).toBeVisible();
		await expect(ledger.getByLabel("raw.json")).toHaveCount(0);
		await ledger.getByRole("radio", { name: "Detailed" }).click();
		await expect(ledger.getByLabel("raw.json")).toBeVisible();

		const badgeStroke = await page
			.locator('[data-gallery="Status"] [data-status="ok"] svg')
			.first()
			.evaluate(
				(el) =>
					(
						el as unknown as {
							ownerDocument: {
								defaultView: { getComputedStyle: (n: unknown) => { strokeWidth: string } };
							};
						}
					).ownerDocument.defaultView.getComputedStyle(el).strokeWidth,
			);
		expect(badgeStroke).toBe("2.25px");

		const bannerHeight = (await page
			.locator('[data-gallery="Banner"] [role="status"]')
			.nth(1)
			.boundingBox())!.height;
		expect(bannerHeight).toBeLessThanOrEqual(41);

		const kvBorderTop = await page
			.locator('[data-gallery="KeyValue"] dl')
			.first()
			.evaluate(
				(el) =>
					(
						el as unknown as {
							ownerDocument: {
								defaultView: { getComputedStyle: (n: unknown) => { borderTopWidth: string } };
							};
						}
					).ownerDocument.defaultView.getComputedStyle(el).borderTopWidth,
			);
		expect(kvBorderTop).toBe("0px");

		const disabledIconBtn = page
			.locator('[data-gallery="IconButton"]')
			.getByRole("button", { name: "Delete item" });
		await disabledIconBtn.focus();
		await expect(disabledIconBtn).toBeFocused();
		await expect(disabledIconBtn).toHaveAttribute("aria-disabled", "true");

		await page
			.locator('[data-gallery="CommandPalette"]')
			.getByRole("button", { name: "Open command palette" })
			.click();
		await expect(page.getByRole("option", { name: /Weekend camp chat/u })).toHaveAttribute(
			"data-highlighted",
			"",
		);
		await page.keyboard.press("Escape");

		await page
			.locator('[data-gallery="Dialog"]')
			.getByRole("button", { name: "Open dialog", exact: true })
			.click();
		const closeBtn = page.getByRole("dialog").getByRole("button", { name: "Close" });
		const closeBox = (await closeBtn.boundingBox())!;
		expect(closeBox.width).toBeGreaterThanOrEqual(31);
		expect(closeBox.height).toBeGreaterThanOrEqual(31);
	});

	test("M8 & Minor 7: ResizableHandle 1px rule inside 5px hit area and Chip keyboard removal focus", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await openGallery(page, "?theme=light&lang=en", "#resizable");
		const handle = page.locator('[data-gallery="Resizable"]').getByRole("separator");
		await expect(handle).toBeVisible();
		const handleBox = (await handle.boundingBox())!;
		expect(Math.round(handleBox.width)).toBe(5);
		const beforeWidth = await handle.evaluate((el) => {
			const win = (
				el as unknown as {
					ownerDocument: {
						defaultView: {
							getComputedStyle: (
								n: unknown,
								pseudo?: string,
							) => {
								width: string;
								backgroundColor: string;
							};
						};
					};
				}
			).ownerDocument.defaultView;
			return {
				restBg: win.getComputedStyle(el).backgroundColor,
				beforeW: win.getComputedStyle(el, "::before").width,
			};
		});
		expect(beforeWidth.restBg).toBe("rgba(0, 0, 0, 0)");
		expect(beforeWidth.beforeW).toBe("1px");
		await handle.focus();
		await expect(handle).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
		const beforeLeft = (await page
			.locator('[data-gallery="Resizable"]')
			.getByText("Left pane")
			.boundingBox())!.width;
		await page.keyboard.press("ArrowRight");
		const afterLeft = (await page
			.locator('[data-gallery="Resizable"]')
			.getByText("Left pane")
			.boundingBox())!.width;
		expect(afterLeft).toBeGreaterThan(beforeLeft);

		await page.locator("#chip").evaluate((el) =>
			(el as unknown as { scrollIntoView: (o: { block: string }) => void }).scrollIntoView({
				block: "start",
			}),
		);
		const removable = page.locator('[data-gallery="Chip"] [data-chip-removable]');
		const countBefore = await removable.count();
		expect(countBefore).toBeGreaterThanOrEqual(2);
		await removable.first().focus();
		await page.keyboard.press("Backspace");
		await expect(removable).toHaveCount(countBefore - 1);
		await expect(removable.first()).toBeFocused();

		// Enter on the remove button moves focus like Delete instead of dropping to body.
		const firstRemoveBtn = removable.first().getByRole("button", { name: /Remove/u });
		await firstRemoveBtn.focus();
		await page.keyboard.press("Enter");
		await expect(removable).toHaveCount(countBefore - 2);
		await expect
			.poll(() =>
				page.evaluate(() => {
					const doc = (
						globalThis as unknown as { document: { activeElement: unknown; body: unknown } }
					).document;
					return doc.activeElement !== doc.body;
				}),
			)
			.toBe(true);
	});

	test("Minor 10: Select and Menu work inside Dialog", async ({ page }) => {
		await page.setViewportSize({ width: 1440, height: 900 });
		await openGallery(page, "?theme=light&lang=en&open=dialog-controls");
		const dialog = page.getByRole("dialog", { name: "Select & Menu inside Dialog" });
		await expect(dialog).toBeVisible();
		await dialog.getByRole("combobox").click();
		await expect(page.getByRole("listbox")).toBeVisible();
		await page.getByRole("option", { name: "Alpha Pro" }).click();
		await dialog.getByRole("button", { name: "Open menu" }).click();
		await expect(page.getByRole("menu")).toBeVisible();
	});
});

test.describe("touch phone review 1 assertions", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("B1-B4: Toast, DialogClose, Drawer/Menu/Dialog bottom sheets, and CommandPalette close button", async ({
		page,
	}) => {
		await openGallery(page, "?theme=light&lang=en");

		await page.locator("#dialog").evaluate((el) =>
			(el as unknown as { scrollIntoView: (o: { block: string }) => void }).scrollIntoView({
				block: "start",
			}),
		);
		await page
			.locator('[data-gallery="Dialog"]')
			.getByRole("button", { name: "Open dialog", exact: true })
			.click();
		const dialogSheet = page.getByRole("dialog", { name: "Create schedule" });
		await expect(dialogSheet).toBeVisible();
		await assertSheetRect(dialogSheet, { width: 390, height: 844 });
		const cancelBtn = dialogSheet.getByRole("button", { name: "Cancel" });
		const cancelBox = (await cancelBtn.boundingBox())!;
		expect(cancelBox.y + cancelBox.height).toBeLessThanOrEqual(844);
		await cancelBtn.click();
		await expect(dialogSheet).toBeHidden();

		await page
			.locator('[data-gallery="Drawer"]')
			.getByRole("button", { name: "Open bottom sheet" })
			.click();
		const drawerSheet = page.getByRole("dialog", { name: "Session details" });
		await expect(drawerSheet).toBeVisible();
		await assertSheetRect(drawerSheet, { width: 390, height: 844 });
		await drawerSheet.getByRole("button", { name: "Close" }).click();
		await expect(drawerSheet).toBeHidden();

		const menuTrigger = page
			.locator('[data-gallery="Menu"]')
			.getByRole("button", { name: "Open menu" });
		await menuTrigger.focus();
		await page.keyboard.press("Enter");
		const menuSheet = page.getByRole("dialog", { name: "More actions" });
		await expect(menuSheet).toBeVisible();
		await assertSheetRect(menuSheet, { width: 390, height: 844 });
		await expect(menuSheet.getByRole("menu")).toBeVisible();
		await expect(menuSheet.getByText("More actions", { exact: true })).toHaveCount(1);
		const menuItems = menuSheet.getByRole("menuitem");
		await expect(menuItems).toHaveCount(4);
		// Opening compact menu by keyboard focuses the first item instead of the drag handle.
		await expect(menuItems.nth(0)).toBeFocused();
		// Minor 9: compact menu supports ArrowDown, End, Home, and type-ahead.
		await page.keyboard.press("ArrowDown");
		await expect(menuItems.nth(1)).toBeFocused();
		await page.keyboard.press("End");
		await expect(menuItems.nth(3)).toBeFocused();
		await page.keyboard.press("Home");
		await expect(menuItems.nth(0)).toBeFocused();
		await page.keyboard.type("ex");
		await expect(menuItems.nth(2)).toBeFocused();
		await menuSheet.getByRole("button", { name: "Close" }).click();
		await expect(menuSheet).toBeHidden();

		// B3: reduced visual viewport (soft keyboard simulation) keeps sheet inside viewport.
		await page
			.locator('[data-gallery="Drawer"]')
			.getByRole("button", { name: "Open bottom sheet" })
			.click();
		await expect(drawerSheet).toBeVisible();
		await page.setViewportSize({ width: 390, height: 480 });
		await assertSheetRect(drawerSheet, { width: 390, height: 480 });
		await drawerSheet.getByRole("button", { name: "Close" }).click();
		await expect(drawerSheet).toBeHidden();
		await page.setViewportSize({ width: 390, height: 844 });

		await page
			.locator('[data-gallery="CommandPalette"]')
			.getByRole("button", { name: "Open command palette" })
			.click();
		const closePalette = page.getByRole("dialog").getByRole("button", { name: "Close" });
		await expect(closePalette).toBeVisible();
		const closeBox = await hitSize(closePalette);
		expect(closeBox.width).toBeGreaterThanOrEqual(44);
		expect(closeBox.height).toBeGreaterThanOrEqual(44);
		const firstItem = page.getByRole("option").first();
		expect((await firstItem.boundingBox())!.height).toBeGreaterThanOrEqual(44);
		// B4: no Esc, Enter, or footer keyboard hints on touch.
		await expect(page.getByRole("dialog").locator("kbd:visible")).toHaveCount(0);
		await closePalette.click();
		await expect(closePalette).toBeHidden();

		await page
			.locator('[data-gallery="Toast"]')
			.getByRole("button", { name: "Show info toast" })
			.click();
		const toast = page.locator('[data-slot="toast"]').first();
		await expect(toast).toBeVisible();
		const tBox = (await toast.boundingBox())!;
		expect(tBox.x).toBeGreaterThanOrEqual(0);
		expect(tBox.x + tBox.width).toBeLessThanOrEqual(390);
		expect(tBox.y + tBox.height).toBeLessThanOrEqual(844 - 60);
	});

	test("M10, M11 & Minor 10: touch targets >= 44px without overlap, SaveBar offset var, and Chinese toast", async ({
		page,
	}) => {
		await openGallery(page, "?theme=dark&lang=zh-cn", "#chip");
		const chipRemove = page
			.locator('[data-gallery="Chip"]')
			.getByRole("button", { name: /移除/u })
			.first();
		const cBox = await hitSize(chipRemove);
		expect(cBox.height).toBeGreaterThanOrEqual(43);
		expect(cBox.width).toBeGreaterThanOrEqual(43);
		const removableCountBefore = await page
			.locator('[data-gallery="Chip"] [data-chip-removable]')
			.count();
		await chipRemove.click();
		await expect(page.locator('[data-gallery="Chip"] [data-chip-removable]')).toHaveCount(
			removableCountBefore - 1,
		);
		await expect
			.poll(() =>
				page.evaluate(
					() =>
						(globalThis as unknown as { document: { activeElement: unknown; body: unknown } })
							.document.activeElement !==
						(globalThis as unknown as { document: { activeElement: unknown; body: unknown } })
							.document.body,
				),
			)
			.toBe(true);

		await page.locator("#tabs").evaluate((el) =>
			(el as unknown as { scrollIntoView: (o: { block: string }) => void }).scrollIntoView({
				block: "start",
			}),
		);
		const tabBoxes = await page.locator('[data-gallery="Tabs"] [role="tab"]').evaluateAll((els) =>
			els.map((el) => {
				const r = (
					el as unknown as {
						getBoundingClientRect: () => {
							left: number;
							right: number;
							width: number;
							height: number;
						};
					}
				).getBoundingClientRect();
				return { left: r.left, right: r.right, width: r.width, height: r.height };
			}),
		);
		for (let i = 0; i < tabBoxes.length; i += 1) {
			expect(tabBoxes[i]!.width).toBeGreaterThanOrEqual(43);
			expect(tabBoxes[i]!.height).toBeGreaterThanOrEqual(43);
			if (i > 0) expect(tabBoxes[i]!.left).toBeGreaterThanOrEqual(tabBoxes[i - 1]!.right - 1);
		}

		await page.locator("#segmented-control").evaluate((el) =>
			(el as unknown as { scrollIntoView: (o: { block: string }) => void }).scrollIntoView({
				block: "start",
			}),
		);
		const segBoxes = await page
			.locator('[data-gallery="SegmentedControl"] [role="radiogroup"]')
			.first()
			.getByRole("radio")
			.evaluateAll((els) =>
				els.map((el) => {
					const r = (
						el as unknown as {
							getBoundingClientRect: () => {
								left: number;
								right: number;
								width: number;
								height: number;
							};
						}
					).getBoundingClientRect();
					return { left: r.left, right: r.right, width: r.width, height: r.height };
				}),
			);
		for (let i = 0; i < segBoxes.length; i += 1) {
			expect(segBoxes[i]!.width).toBeGreaterThanOrEqual(43);
			if (i > 0) expect(segBoxes[i]!.left).toBeGreaterThanOrEqual(segBoxes[i - 1]!.right - 1);
		}

		const saveBarHeightVar = await page.evaluate(() => {
			const doc = (
				globalThis as unknown as {
					document: { documentElement: { style: { getPropertyValue: (k: string) => string } } };
				}
			).document;
			return doc.documentElement.style.getPropertyValue("--tsukaima-save-bar-height");
		});
		const saveBarPx = Number.parseFloat(saveBarHeightVar);
		expect(saveBarPx).toBeGreaterThanOrEqual(40);

		await page.locator("#toast").evaluate((el) =>
			(el as unknown as { scrollIntoView: (o: { block: string }) => void }).scrollIntoView({
				block: "start",
			}),
		);
		await page
			.locator('[data-gallery="Toast"]')
			.getByRole("button", { name: "忘掉 1 条记忆" })
			.click();
		await expect(page.getByRole("button", { name: "撤销" })).toBeVisible();
		const toastBox = (await page.locator('[data-slot="toast"]').first().boundingBox())!;
		expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(844 - saveBarPx - 16);
	});
});
