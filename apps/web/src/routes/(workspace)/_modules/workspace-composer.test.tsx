import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ToastProvider } from "@tsukaima/ui";
import type { MessageSummary } from "@tsukaima/contracts";

let disconnected = false;
const uploadCalls: Array<{ conversationId?: string; file: File }> = [];
const queueItems: Array<{
	id: string;
	text: string;
	createdAt: string;
	delivery: "queue" | "steer";
}> = [];
const cancelCalls: Array<{ id: string; sessionId: string }> = [];
const promoteCalls: Array<{ id: string; sessionId: string }> = [];

mock.module("@/lib/use-event-stream", () => ({
	useEventStream: () => {},
	useConnection: () => ({
		connected: !disconnected,
		disconnected,
		lastEventAt: null,
		retry: () => {},
	}),
}));

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, prop) => (params?: Record<string, unknown>) => {
				if (prop === "workspace_composer_char_count") return `${params?.count} / 8000`;
				if (prop === "workspace_composer_send") return "Send";
				if (prop === "workspace_composer_queue") return "Queue";
				if (prop === "workspace_composer_steer") return "Steer";
				if (prop === "workspace_composer_interrupt_send") return "Interrupt and send";
				if (prop === "workspace_queue_send_now") return "Send now";
				if (prop === "workspace_queue_cancel") return "Cancel queued message";
				if (prop === "workspace_queue_label") return `Queued ${params?.index}`;
				return String(prop);
			},
		},
	),
}));

mock.module("@/lib/api", () => ({
	logLevels: ["debug", "info", "warn", "error"],
	client: {
		admin: {
			media: {
				upload: async (input: { conversationId?: string; file: File }) => {
					uploadCalls.push(input);
					return {
						kind: "image" as const,
						mediaId: "media-up-1",
						mimeType: input.file.type || "image/png",
						sizeBytes: input.file.size,
					};
				},
			},
		},
	},
	orpc: {
		admin: {
			sessions: {
				search: {
					queryOptions: ({ input }: { input: { query?: string; limit?: number } }) => ({
						queryKey: ["sessions", "search", input],
						queryFn: async () => [],
					}),
				},
				queue: {
					key: ({ input }: { input: { sessionId: string } }) => ["queue", input.sessionId],
					list: {
						queryOptions: ({ input }: { input: { sessionId: string } }) => ({
							queryKey: ["queue", input.sessionId],
							queryFn: async () => ({ available: true, items: [...queueItems] }),
						}),
					},
					cancel: {
						mutationOptions: (opts?: {
							onSuccess?: (res: { ok: boolean; status: string }) => void;
						}) => ({
							mutationFn: async (input: { id: string; sessionId: string }) => {
								cancelCalls.push(input);
								return { ok: true, status: "cancelled" as const };
							},
							onSuccess: opts?.onSuccess,
						}),
					},
					promote: {
						mutationOptions: (opts?: {
							onSuccess?: (res: { ok: boolean; status: string }) => void;
						}) => ({
							mutationFn: async (input: { id: string; sessionId: string }) => {
								promoteCalls.push(input);
								return { ok: true, status: "promoted" as const };
							},
							onSuccess: opts?.onSuccess,
						}),
					},
				},
				messages: {
					key: ({ input }: { input: { sessionId: string } }) => ["messages", input.sessionId],
				},
			},
		},
	},
}));

const { WorkspaceComposer } = await import("./workspace-composer");

async function withJsdom(run: (win: Window & typeof globalThis) => Promise<void>) {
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
	setGlobal("localStorage", win.localStorage);
	setGlobal("getComputedStyle", win.getComputedStyle.bind(win));
	setGlobal("requestAnimationFrame", (cb: FrameRequestCallback) =>
		setTimeout(() => cb(Date.now()), 0),
	);
	setGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
	setGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	for (const key of Object.getOwnPropertyNames(win).filter(
		(name) => /^[A-Z]/u.test(name) && !(name in globalThis),
	)) {
		setGlobal(key, (win as unknown as Record<string, unknown>)[key]);
	}

	disconnected = false;
	uploadCalls.length = 0;
	queueItems.length = 0;
	cancelCalls.length = 0;
	promoteCalls.length = 0;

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

function setTextareaValue(win: Window & typeof globalThis, el: HTMLTextAreaElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")?.set;
	const tracker = Reflect.get(el, "_valueTracker") as { setValue: (v: string) => void } | undefined;
	tracker?.setValue(el.value);
	setter?.call(el, value);
	el.dispatchEvent(new win.Event("input", { bubbles: true }));
}

function sentSummary(text: string, mode: "follow-up" | "steer" | "interrupt"): MessageSummary {
	return {
		contentText: text,
		deliveryMode: mode,
		deliveryStatus: "accepted",
		direction: "outbound",
		durableEntryId: null,
		id: "msg-1",
		kind: "webui",
		occurredAt: new Date().toISOString(),
		parts: [{ text, type: "text" }],
		platformMessageId: null,
		replyToMessageId: null,
		runId: null,
		segmentIndex: null,
		seq: 1,
		senderDisplayName: "",
		senderExternalId: "webui-admin",
		senderKind: "system",
		triggerClassification: "direct",
	};
}

async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
}

describe("WorkspaceComposer", () => {
	test("persists draft across remounts and clears on successful send", async () => {
		await withJsdom(async (win) => {
			const calls: Array<{ mode: string; text: string }> = [];
			const onSend = async (input: { mode: "follow-up" | "steer" | "interrupt"; text: string }) => {
				calls.push({ mode: input.mode, text: input.text });
				return sentSummary(input.text, input.mode);
			};

			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const client1 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root1 = createRoot(container);

			await act(async () => {
				root1.render(
					<QueryClientProvider client={client1}>
						<ToastProvider>
							<WorkspaceComposer
								isRunning={false}
								onSend={onSend}
								sending={false}
								sessionId="ws-1"
							/>
						</ToastProvider>
					</QueryClientProvider>,
				);
			});

			const ta1 = container.querySelector("textarea") as HTMLTextAreaElement;
			await act(async () => {
				setTextareaValue(win, ta1, "Draft note");
			});
			expect(win.localStorage.getItem("tsukaima.webui.draft.ws-1")).toBe("Draft note");

			await act(async () => root1.unmount());

			const container2 = win.document.createElement("div");
			win.document.body.appendChild(container2);
			const client2 = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root2 = createRoot(container2);
			await act(async () => {
				root2.render(
					<QueryClientProvider client={client2}>
						<ToastProvider>
							<WorkspaceComposer
								isRunning={false}
								onSend={onSend}
								sending={false}
								sessionId="ws-1"
							/>
						</ToastProvider>
					</QueryClientProvider>,
				);
			});

			const ta2 = container2.querySelector("textarea") as HTMLTextAreaElement;
			expect(ta2.value).toBe("Draft note");

			await act(async () => {
				ta2.focus();
				ta2.dispatchEvent(
					new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
				);
			});
			await flush();

			expect(calls).toEqual([{ mode: "follow-up", text: "Draft note" }]);
			expect(win.localStorage.getItem("tsukaima.webui.draft.ws-1")).toBeNull();
			await act(async () => root2.unmount());
		});
	});

	test("uses Enter for follow-up and Ctrl+Enter for steer while running, ignoring IME", async () => {
		await withJsdom(async (win) => {
			const calls: Array<{ mode: string; text: string }> = [];
			const onSend = async (input: { mode: "follow-up" | "steer" | "interrupt"; text: string }) => {
				calls.push({ mode: input.mode, text: input.text });
				return sentSummary(input.text, input.mode);
			};

			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root = createRoot(container);
			await act(async () => {
				root.render(
					<QueryClientProvider client={qc}>
						<ToastProvider>
							<WorkspaceComposer isRunning onSend={onSend} sending={false} sessionId="ws-run" />
						</ToastProvider>
					</QueryClientProvider>,
				);
			});

			const ta = container.querySelector("textarea") as HTMLTextAreaElement;
			await act(async () => {
				ta.focus();
				setTextareaValue(win, ta, "first");
			});
			await act(async () => {
				ta.dispatchEvent(
					new win.KeyboardEvent("keydown", {
						bubbles: true,
						cancelable: true,
						isComposing: true,
						key: "Enter",
					}),
				);
			});
			expect(calls).toHaveLength(0);

			await act(async () => {
				ta.dispatchEvent(
					new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
				);
			});
			await flush();
			expect(calls).toEqual([{ mode: "follow-up", text: "first" }]);

			await act(async () => {
				setTextareaValue(win, ta, "second");
			});
			await act(async () => {
				ta.dispatchEvent(
					new win.KeyboardEvent("keydown", {
						bubbles: true,
						cancelable: true,
						ctrlKey: true,
						key: "Enter",
					}),
				);
			});
			await flush();
			expect(calls).toEqual([
				{ mode: "follow-up", text: "first" },
				{ mode: "steer", text: "second" },
			]);
			await act(async () => root.unmount());
		});
	});

	test("keeps draft on uncertain status and enforces 8000 character cap", async () => {
		await withJsdom(async (win) => {
			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root = createRoot(container);
			await act(async () => {
				root.render(
					<QueryClientProvider client={qc}>
						<ToastProvider>
							<WorkspaceComposer
								isRunning={false}
								onSend={async (input) => ({
									...sentSummary(input.text, input.mode),
									deliveryStatus: "uncertain",
								})}
								sending={false}
								sessionId="ws-fail"
							/>
						</ToastProvider>
					</QueryClientProvider>,
				);
			});

			const ta = container.querySelector("textarea") as HTMLTextAreaElement;
			await act(async () => {
				setTextareaValue(win, ta, "keep me");
			});
			await act(async () => {
				ta.dispatchEvent(
					new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
				);
			});
			await flush();
			expect(win.localStorage.getItem("tsukaima.webui.draft.ws-fail")).toBe("keep me");

			await act(async () => {
				setTextareaValue(win, ta, "a".repeat(7501));
			});
			expect(container.textContent).toContain("7501 / 8000");

			await act(async () => {
				setTextareaValue(win, ta, "a".repeat(8001));
			});
			expect(container.textContent).toContain("8001 / 8000");
			const buttons = Array.from(container.querySelectorAll("button"));
			const sendBtn = buttons.find((b) => b.textContent?.includes("Send"));
			expect(sendBtn?.disabled).toBe(true);
			await act(async () => root.unmount());
		});
	});

	test("disables sending while offline while keeping drafting enabled, and manages queue", async () => {
		await withJsdom(async (win) => {
			disconnected = true;
			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root = createRoot(container);
			await act(async () => {
				root.render(
					<QueryClientProvider client={qc}>
						<ToastProvider>
							<WorkspaceComposer
								isRunning={false}
								onSend={async (input) => sentSummary(input.text, input.mode)}
								sending={false}
								sessionId="ws-offline"
							/>
						</ToastProvider>
					</QueryClientProvider>,
				);
			});
			const ta = container.querySelector("textarea") as HTMLTextAreaElement;
			expect(ta.disabled).toBe(false);
			await act(async () => {
				setTextareaValue(win, ta, "offline draft");
			});
			expect(win.localStorage.getItem("tsukaima.webui.draft.ws-offline")).toBe("offline draft");
			const sendBtn = Array.from(container.querySelectorAll("button")).find((b) =>
				b.textContent?.includes("Send"),
			);
			expect(sendBtn?.disabled).toBe(true);
			await act(async () => root.unmount());
		});

		await withJsdom(async (win) => {
			queueItems.push({
				createdAt: new Date().toISOString(),
				delivery: "queue",
				id: "q-1",
				text: "also update docs",
			});
			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root = createRoot(container);
			await act(async () => {
				root.render(
					<QueryClientProvider client={qc}>
						<ToastProvider>
							<WorkspaceComposer
								isRunning
								onSend={async (input) => sentSummary(input.text, input.mode)}
								sending={false}
								sessionId="ws-q"
							/>
						</ToastProvider>
					</QueryClientProvider>,
				);
			});
			await flush();
			expect(container.textContent).toContain("also update docs");

			const promoteBtn = Array.from(container.querySelectorAll("button")).find((b) =>
				b.textContent?.includes("Send now"),
			);
			await act(async () => {
				promoteBtn?.click();
			});
			await flush();
			expect(promoteCalls).toEqual([{ id: "q-1", sessionId: "ws-q" }]);

			const cancelBtn = container.querySelector(
				'button[aria-label="Cancel queued message"]',
			) as HTMLButtonElement;
			await act(async () => {
				cancelBtn?.click();
			});
			await flush();
			expect(cancelCalls).toEqual([{ id: "q-1", sessionId: "ws-q" }]);
			await act(async () => root.unmount());
		});
	});

	test("B1: keeps draft when send resolves undefined or fails, and preserves in-flight typing", async () => {
		await withJsdom(async (win) => {
			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root = createRoot(container);

			await act(async () => {
				root.render(
					<QueryClientProvider client={qc}>
						<ToastProvider>
							<WorkspaceComposer
								isRunning={false}
								onSend={async () => undefined}
								sending={false}
								sessionId="ws-undef"
							/>
						</ToastProvider>
					</QueryClientProvider>,
				);
			});
			const ta = container.querySelector("textarea") as HTMLTextAreaElement;
			await act(async () => setTextareaValue(win, ta, "do not lose me"));
			await act(async () => {
				ta.focus();
				ta.dispatchEvent(
					new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
				);
			});
			await flush();
			expect(ta.value).toBe("do not lose me");
			expect(win.localStorage.getItem("tsukaima.webui.draft.ws-undef")).toBe("do not lose me");
			await act(async () => root.unmount());
		});

		await withJsdom(async (win) => {
			let resolveSend!: (value: MessageSummary) => void;
			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root = createRoot(container);

			await act(async () => {
				root.render(
					<QueryClientProvider client={qc}>
						<ToastProvider>
							<WorkspaceComposer
								isRunning={false}
								onSend={() =>
									new Promise<MessageSummary>((resolve) => {
										resolveSend = resolve;
									})
								}
								sending={false}
								sessionId="ws-inflight"
							/>
						</ToastProvider>
					</QueryClientProvider>,
				);
			});
			const ta = container.querySelector("textarea") as HTMLTextAreaElement;
			await act(async () => setTextareaValue(win, ta, "first message"));
			await act(async () => {
				ta.focus();
				ta.dispatchEvent(
					new win.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }),
				);
			});
			await act(async () => setTextareaValue(win, ta, "first message typed while sending"));
			await act(async () => {
				resolveSend(sentSummary("first message", "follow-up"));
			});
			await flush();
			expect(ta.value).toBe(" typed while sending");
			expect(win.localStorage.getItem("tsukaima.webui.draft.ws-inflight")).toBe(
				" typed while sending",
			);
			await act(async () => root.unmount());
		});
	});

	test("B2: updates send button label and resets mode after send and run end", async () => {
		await withJsdom(async (win) => {
			const sentModes: string[] = [];
			const container = win.document.createElement("div");
			win.document.body.appendChild(container);
			const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const root = createRoot(container);

			const render = async (
				isRunning: boolean,
				modeRequest?: { mode: "steer" | "interrupt"; nonce: number },
			) => {
				await act(async () => {
					root.render(
						<QueryClientProvider client={qc}>
							<ToastProvider>
								<WorkspaceComposer
									isRunning={isRunning}
									modeRequest={modeRequest}
									onSend={async (input) => {
										sentModes.push(input.mode);
										return sentSummary(input.text, input.mode);
									}}
									sending={false}
									sessionId="ws-mode"
								/>
							</ToastProvider>
						</QueryClientProvider>,
					);
				});
			};

			await render(true);
			const findSendBtn = () =>
				container.querySelector(
					'button[aria-label="Queue"], button[aria-label="Steer"], button[aria-label="Interrupt and send"], button[aria-label="Send"]',
				) as HTMLButtonElement | null;

			expect(findSendBtn()?.getAttribute("aria-label")).toBe("Queue");
			await render(true, { mode: "interrupt", nonce: 1 });
			expect(findSendBtn()?.getAttribute("aria-label")).toBe("Interrupt and send");
			expect(findSendBtn()?.textContent).toContain("Interrupt and send");

			const ta = container.querySelector("textarea") as HTMLTextAreaElement;
			await act(async () => setTextareaValue(win, ta, "stop and do this"));
			await act(async () => findSendBtn()?.click());
			await flush();
			expect(sentModes).toEqual(["interrupt"]);
			expect(findSendBtn()?.getAttribute("aria-label")).toBe("Queue");

			await render(true, { mode: "steer", nonce: 2 });
			expect(findSendBtn()?.getAttribute("aria-label")).toBe("Steer");
			await render(false);
			expect(findSendBtn()?.getAttribute("aria-label")).toBe("Send");
			await render(true);
			expect(findSendBtn()?.getAttribute("aria-label")).toBe("Queue");
			await act(async () => root.unmount());
		});
	});
});
