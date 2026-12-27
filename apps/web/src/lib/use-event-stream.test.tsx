import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";

mock.module("./api", () => ({
	client: {},
	logLevels: ["debug", "info", "warn", "error"],
	orpc: {
		admin: {
			chats: { key: () => ["chats"] },
			diagnostics: {
				logs: { queryKey: () => ["logs"] },
				status: { queryKey: () => ["status"] },
			},
			goals: { key: () => ["goals"] },
			groups: { key: () => ["groups"] },
			inbox: { key: () => ["inbox"] },
			requests: { key: () => ["requests"] },
			schedules: { key: () => ["schedules"] },
			sessions: {
				contextStats: { key: () => ["contextStats"] },
				get: { key: () => ["sessions-get"] },
				key: () => ["sessions"],
				messages: { key: () => ["messages"] },
				queue: { key: () => ["queue"] },
			},
			tasks: { key: () => ["tasks"] },
			tools: { key: () => ["tools"] },
			users: { key: () => ["users"] },
			workspace: { key: () => ["workspace"] },
		},
	},
}));

// Module mocks outlive this file, so keep every export that other tests import.
const actualRuntimeUrl = { ...(await import("./runtime-url")) };
mock.module("./runtime-url", () => ({
	...actualRuntimeUrl,
	runtimeUrl: (path: string) => `http://127.0.0.1:7420${path}`,
}));

const { useConnection, useEventStream } = await import("./use-event-stream");

class FakeEventSource {
	static readonly CONNECTING = 0;
	static readonly OPEN = 1;
	static readonly CLOSED = 2;
	static instances: FakeEventSource[] = [];

	readyState = FakeEventSource.CONNECTING;
	private listeners = new Map<string, Set<(event: Event) => void>>();

	constructor(public readonly url: string) {
		FakeEventSource.instances.push(this);
	}

	addEventListener(type: string, listener: (event: Event) => void) {
		const bucket = this.listeners.get(type) ?? new Set();
		bucket.add(listener);
		this.listeners.set(type, bucket);
	}

	removeEventListener(type: string, listener: (event: Event) => void) {
		this.listeners.get(type)?.delete(listener);
	}

	emit(type: string, data?: string) {
		const event = data === undefined ? new Event(type) : ({ data } as MessageEvent<string>);
		for (const listener of this.listeners.get(type) ?? []) listener(event);
	}

	close() {
		this.readyState = FakeEventSource.CLOSED;
	}
}

describe("useEventStream reconnect on CLOSED (P-SH-17)", () => {
	test("reopens every 3 s after EventSource enters CLOSED (e.g. proxy 502) and clears on snapshot", async () => {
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

		const timers = new Map<number, () => void>();
		let nextTimerId = 1;
		setGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		setGlobal("window", win);
		setGlobal("document", win.document);
		setGlobal("EventSource", FakeEventSource);
		setGlobal("setTimeout", (cb: () => void) => {
			const id = nextTimerId++;
			timers.set(id, cb);
			return id;
		});
		setGlobal("clearTimeout", (id: number) => {
			timers.delete(id);
		});

		FakeEventSource.instances = [];
		const container = win.document.createElement("div");
		win.document.body.appendChild(container);
		const root = createRoot(container);
		const queryClient = new QueryClient();
		let latestConnection = { connected: true, disconnected: false };

		function Harness() {
			useEventStream(true);
			const connection = useConnection();
			latestConnection = connection;
			return null;
		}

		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={queryClient}>
						<Harness />
					</QueryClientProvider>,
				);
			});

			expect(FakeEventSource.instances).toHaveLength(1);
			const first = FakeEventSource.instances[0]!;
			first.readyState = FakeEventSource.CLOSED;

			await act(async () => {
				first.emit("error");
			});

			// Flush the 3 s timers: marks disconnected AND reopens EventSource.
			await act(async () => {
				for (const [id, fn] of Array.from(timers.entries())) {
					timers.delete(id);
					fn();
				}
			});

			expect(latestConnection.disconnected).toBe(true);
			expect(FakeEventSource.instances).toHaveLength(2);

			// Recovery snapshot clears disconnected state and stops reconnecting.
			const second = FakeEventSource.instances[1]!;
			second.readyState = FakeEventSource.OPEN;
			await act(async () => {
				second.emit(
					"snapshot",
					JSON.stringify({
						lifecycle: { stage: "ready", startedAtMs: 0, state: "ready" },
						processedMessages: 0,
						timestamp: "2026-12-28T00:00:00.000Z",
						type: "snapshot",
					}),
				);
			});

			expect(latestConnection.disconnected).toBe(false);
			expect(timers.size).toBe(0);
		} finally {
			await act(async () => root.unmount());
			for (const [key, desc] of prev.entries()) {
				if (desc === undefined) Reflect.deleteProperty(globalThis, key);
				else Object.defineProperty(globalThis, key, desc);
			}
			win.close();
		}
	});
});
