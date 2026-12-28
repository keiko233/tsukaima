import { describe, expect, mock, test } from "bun:test";
import { act, createRef, useState, type MouseEvent } from "react";
import { createRoot } from "react-dom/client";
import {
	Menu,
	MenuContent,
	MenuItem,
	MenuTrigger,
	SaveBar,
	UnsavedChangesProvider,
	useUnsavedChanges,
	useUnsavedGuard,
} from "@tsukaima/ui";

async function withJsdom(
	run: (win: Window & typeof globalThis) => Promise<void>,
	options?: { compact?: boolean },
) {
	// @ts-expect-error jsdom ships no type declarations
	const { JSDOM } = (await import("jsdom")) as unknown as {
		JSDOM: new (html: string, options: { url: string }) => { window: Window & typeof globalThis };
	};
	const { window: win } = new JSDOM("<!doctype html><body></body>", {
		url: "http://127.0.0.1:7420/",
	});
	const prev = new Map<string, PropertyDescriptor | undefined>();
	const setGlobal = (key: string, value: unknown) => {
		if (!prev.has(key)) prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	};
	setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	setGlobal("window", win);
	setGlobal("document", win.document);
	setGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0));
	setGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
	setGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	setGlobal("matchMedia", (query: string) => ({
		matches: options?.compact === true && query.includes("767px"),
		media: query,
		onchange: null,
		addEventListener: () => {},
		removeEventListener: () => {},
		addListener: () => {},
		removeListener: () => {},
		dispatchEvent: () => false,
	}));
	win.matchMedia = globalThis.matchMedia;
	for (const key of Object.getOwnPropertyNames(win).filter(
		(name) => /^[A-Z]/u.test(name) && !(name in globalThis),
	)) {
		setGlobal(key, (win as unknown as Record<string, unknown>)[key]);
	}

	try {
		await run(win);
	} finally {
		for (const [key, desc] of prev.entries()) {
			if (desc === undefined) Reflect.deleteProperty(globalThis, key);
			else Object.defineProperty(globalThis, key, desc);
		}
		win.close();
	}
}

function findButton(root: ParentNode, text: string): HTMLButtonElement | undefined {
	return Array.from(root.querySelectorAll("button")).find((btn) =>
		btn.textContent?.includes(text),
	) as HTMLButtonElement | undefined;
}

describe("overlay behaviour in jsdom", () => {
	test("SaveBar with name requires strict true from onSave before leaving", async () => {
		await withJsdom(async (win) => {
			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const root = createRoot(container);
			let left = 0;
			let saveResult: unknown = undefined;

			function Harness() {
				const guard = useUnsavedGuard();
				return (
					<div>
						<SaveBar
							name="Model routing"
							dirtyCount={1}
							onSave={async () => saveResult as boolean}
							onDiscard={() => {}}
						/>
						<button type="button" onClick={() => guard.run(() => { left += 1; })}>
							Leave page
						</button>
					</div>
				);
			}

			try {
				await act(async () => {
					root.render(
						<UnsavedChangesProvider>
							<Harness />
						</UnsavedChangesProvider>,
					);
				});

				await act(async () => findButton(container, "Leave page")?.click());
				expect(win.document.querySelector('[role="alertdialog"]')).not.toBeNull();

				// undefined must NOT count as saved
				saveResult = undefined;
				await act(async () => findButton(win.document, "Save and leave")?.click());
				expect(left).toBe(0);
				expect(win.document.querySelector('[role="alertdialog"]')).not.toBeNull();
				expect(win.document.querySelector('[role="alert"]')?.textContent).toContain(
					"Could not save changes",
				);

				// false must NOT count as saved
				saveResult = false;
				await act(async () => findButton(win.document, "Save and leave")?.click());
				expect(left).toBe(0);

				// strict true allows leaving
				saveResult = true;
				await act(async () => findButton(win.document, "Save and leave")?.click());
				expect(left).toBe(1);
			} finally {
				await act(async () => root.unmount());
			}
		});
	});

	test("UnsavedChangesProvider marks entries clean before proceed and re-tracks when dirty again", async () => {
		await withJsdom(async (win) => {
			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const root = createRoot(container);
			let navigated = 0;
			let setDirtyFn: ((next: boolean) => void) | undefined;

			function Harness() {
				const [dirty, setDirty] = useState(true);
				setDirtyFn = setDirty;
				const guard = useUnsavedGuard();
				useUnsavedChanges({
					dirty,
					name: "Pacing",
					count: dirty ? 2 : 0,
					save: async () => true,
					discard: () => setDirty(false),
				});
				return (
					<button
						type="button"
						onClick={() =>
							guard.run(() => {
								// Calling guard.run synchronously inside proceed must NOT prompt a second time
								guard.run(() => {
									navigated += 1;
								});
							})
						}
					>
						Navigate away
					</button>
				);
			}

			try {
				await act(async () => {
					root.render(
						<UnsavedChangesProvider>
							<Harness />
						</UnsavedChangesProvider>,
					);
				});

				await act(async () => findButton(container, "Navigate away")?.click());
				expect(win.document.querySelector('[role="alertdialog"]')).not.toBeNull();
				await act(async () => findButton(win.document, "Don't save")?.click());
				expect(navigated).toBe(1);
				expect(win.document.querySelector('[role="alertdialog"]')).toBeNull();

				// Becoming dirty again must prompt again
				await act(async () => setDirtyFn?.(true));
				await act(async () => findButton(container, "Navigate away")?.click());
				expect(win.document.querySelector('[role="alertdialog"]')).not.toBeNull();
				await act(async () => findButton(win.document, "Save and leave")?.click());
				expect(navigated).toBe(2);
				expect(win.document.querySelector('[role="alertdialog"]')).toBeNull();
			} finally {
				await act(async () => root.unmount());
			}
		});
	});

	test("SaveBar Ctrl+S fires only for focused surface and stays silent under an open dialog", async () => {
		await withJsdom(async (win) => {
			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const root = createRoot(container);
			let savedA = 0;
			let savedB = 0;

			function Harness({ modalOpen }: { modalOpen: boolean }) {
				return (
					<div>
						<section data-testid="a">
							<button type="button" data-testid="focus-a">A</button>
							<SaveBar
								dirtyCount={1}
								onSave={() => {
									savedA += 1;
								}}
								onDiscard={() => {}}
							/>
						</section>
						<section data-testid="b">
							<button type="button" data-testid="focus-b">B</button>
							<SaveBar
								dirtyCount={1}
								onSave={() => {
									savedB += 1;
								}}
								onDiscard={() => {}}
							/>
						</section>
						{modalOpen ? <div role="dialog">Modal</div> : null}
					</div>
				);
			}

			try {
				await act(async () => root.render(<Harness modalOpen={false} />));

				// Neither focused -> last mounted (B) saves
				await act(async () => {
					win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }));
				});
				expect(savedA).toBe(0);
				expect(savedB).toBe(1);

				// Focus inside surface A -> only A saves
				const focusA = container.querySelector('[data-testid="focus-a"]') as HTMLButtonElement;
				focusA.focus();
				await act(async () => {
					win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }));
				});
				expect(savedA).toBe(1);
				expect(savedB).toBe(1);

				// Open dialog over both -> neither saves
				await act(async () => root.render(<Harness modalOpen />));
				await act(async () => {
					win.dispatchEvent(new win.KeyboardEvent("keydown", { key: "s", ctrlKey: true, cancelable: true }));
				});
				expect(savedA).toBe(1);
				expect(savedB).toBe(1);
			} finally {
				await act(async () => root.unmount());
			}
		});
	});

	test("Menu on compact preserves trigger props, uses aria-haspopup=dialog, passes click event and honors defaultPrevented", async () => {
		await withJsdom(
			async (win) => {
				const container = win.document.createElement("div");
				win.document.body.appendChild(container);
				const root = createRoot(container);
				const triggerRef = createRef<HTMLButtonElement>();
				let triggerStopped = false;
				let preventTrigger = true;
				let itemStopped = false;
				let itemSelected = 0;

				try {
					await act(async () => {
						root.render(
							<Menu>
								<MenuTrigger
									ref={triggerRef}
									id="compact-trigger"
									aria-label="More options"
									render={
										<button
											type="button"
											onClick={(event: MouseEvent<HTMLButtonElement>) => {
												event.stopPropagation();
												triggerStopped = true;
												if (preventTrigger) event.preventDefault();
											}}
										>
											Actions
										</button>
									}
								/>
								<MenuContent title="Sheet actions">
									<MenuItem
										onSelect={() => {
											itemSelected += 1;
										}}
										render={
											<button
												type="button"
												onClick={(event: MouseEvent<HTMLButtonElement>) => {
													event.stopPropagation();
													event.preventDefault();
													itemStopped = true;
												}}
											/>
										}
									>
										Blocked item
									</MenuItem>
								</MenuContent>
							</Menu>,
						);
					});

					const trigger = win.document.getElementById("compact-trigger") as HTMLButtonElement | null;
					expect(trigger).not.toBeNull();
					expect(triggerRef.current).toBe(trigger);
					expect(trigger?.getAttribute("aria-label")).toBe("More options");
					expect(trigger?.getAttribute("aria-haspopup")).toBe("dialog");

					// defaultPrevented stops opening
					await act(async () => trigger?.click());
					expect(triggerStopped).toBe(true);
					expect(trigger?.getAttribute("aria-expanded")).toBe("false");

					// allowing click opens sheet
					preventTrigger = false;
					await act(async () => trigger?.click());
					expect(trigger?.getAttribute("aria-expanded")).toBe("true");

					// MenuItem passes event and honors defaultPrevented
					const item = findButton(win.document, "Blocked item");
					expect(item).not.toBeUndefined();
					await act(async () => item?.click());
					expect(itemStopped).toBe(true);
					expect(itemSelected).toBe(0);
					expect(trigger?.getAttribute("aria-expanded")).toBe("true");
				} finally {
					await act(async () => root.unmount());
				}
			},
			{ compact: true },
		);
	});

	test("UnsavedChangesBlocker prompts once per blocked navigation across rerenders", async () => {
		let blockerState: { status: "idle" | "blocked"; proceed: () => void; reset: () => void } = {
			status: "blocked",
			proceed: () => {},
			reset: () => {},
		};
		const actualRouter = await import("@tanstack/react-router");
		mock.module("@tanstack/react-router", () => ({
			...actualRouter,
			useBlocker: () => ({ ...blockerState }),
		}));
		const { UnsavedChangesBlocker } = await import("./unsaved-changes-blocker.tsx");

		await withJsdom(async (win) => {
			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const root = createRoot(container);
			let saveAttempts = 0;

			function DirtyForm() {
				useUnsavedChanges({
					dirty: true,
					name: "Schedule",
					count: 1,
					save: async () => {
						saveAttempts += 1;
						return false;
					},
					discard: () => {},
				});
				return null;
			}

			try {
				await act(async () => {
					root.render(
						<UnsavedChangesProvider>
							<DirtyForm />
							<UnsavedChangesBlocker />
						</UnsavedChangesProvider>,
					);
				});
				expect(win.document.querySelector('[role="alertdialog"]')).not.toBeNull();

				// Trigger a save error inside the dialog
				await act(async () => findButton(win.document, "Save and leave")?.click());
				expect(saveAttempts).toBe(1);
				expect(win.document.querySelector('[role="alert"]')).not.toBeNull();

				// Rerender with a brand-new blocker object reference while still blocked -> error stays
				blockerState = { status: "blocked", proceed: () => {}, reset: () => {} };
				await act(async () => {
					root.render(
						<UnsavedChangesProvider>
							<DirtyForm />
							<UnsavedChangesBlocker />
						</UnsavedChangesProvider>,
					);
				});
				expect(win.document.querySelector('[role="alert"]')).not.toBeNull();

				// Reset to idle then block again -> prompts cleanly with no stale error
				blockerState = { status: "idle", proceed: () => {}, reset: () => {} };
				await act(async () => {
					root.render(
						<UnsavedChangesProvider>
							<DirtyForm />
							<UnsavedChangesBlocker />
						</UnsavedChangesProvider>,
					);
				});
				blockerState = { status: "blocked", proceed: () => {}, reset: () => {} };
				await act(async () => {
					root.render(
						<UnsavedChangesProvider>
							<DirtyForm />
							<UnsavedChangesBlocker />
						</UnsavedChangesProvider>,
					);
				});
				expect(win.document.querySelector('[role="alertdialog"]')).not.toBeNull();
				expect(win.document.querySelector('[role="alert"]')).toBeNull();
			} finally {
				await act(async () => root.unmount());
			}
		});
	});
});
