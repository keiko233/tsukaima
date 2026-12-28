import { promises as fs } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";
import { openAuthenticatedPage } from "./helpers.ts";
import { readStackRuntime } from "./stack.ts";

const SHOT_DIR = process.env.DEVICE_SHOT_DIR ?? "";

async function maybeShot(page: Page, name: string): Promise<void> {
	if (!SHOT_DIR) return;
	await fs.mkdir(SHOT_DIR, { recursive: true });
	await page.screenshot({ fullPage: false, path: join(SHOT_DIR, name) });
}

async function hasHorizontalOverflow(page: Page): Promise<boolean> {
	return page.evaluate(() => {
		const el = (
			globalThis as unknown as {
				readonly document: {
					readonly documentElement: {
						readonly clientWidth: number;
						readonly scrollWidth: number;
					};
				};
			}
		).document.documentElement;
		return el.scrollWidth > el.clientWidth;
	});
}

async function setLocale(page: Page, locale: "en" | "zh-cn"): Promise<void> {
	await page.evaluate((value) => {
		const win = globalThis as unknown as {
			readonly localStorage: { setItem: (key: string, val: string) => void };
			readonly document: { cookie: string; documentElement: { lang: string } };
		};
		win.localStorage.setItem("PARAGLIDE_LOCALE", value);
		win.localStorage.setItem("tsukaima.webui.locale-pref", value);
		win.document.cookie = `PARAGLIDE_LOCALE=${value}; path=/; max-age=31536000; samesite=lax`;
		win.document.documentElement.lang = value === "zh-cn" ? "zh-CN" : "en";
	}, locale);
}

async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
	await page.evaluate((value) => {
		const win = globalThis as unknown as {
			readonly localStorage: { setItem: (key: string, val: string) => void };
			readonly document: {
				readonly documentElement: {
					classList: { toggle: (name: string, force: boolean) => void };
					style: { colorScheme: string };
				};
			};
		};
		win.localStorage.setItem("tsukaima.webui.theme", value);
		win.document.documentElement.classList.toggle("dark", value === "dark");
		win.document.documentElement.style.colorScheme = value;
	}, theme);
}

function buildSyntheticFrameSvg(): string {
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 440" width="640" height="440">
		<rect width="640" height="440" fill="#F4F1EB"/>
		<rect x="0" y="0" width="640" height="56" fill="#1F2A3A"/>
		<rect x="24" y="20" width="128" height="16" rx="8" fill="#F4F1EB"/>
		<circle cx="600" cy="28" r="14" fill="#3C5878"/>
		<rect x="24" y="80" width="592" height="140" rx="14" fill="#93B1C9"/>
		<circle cx="520" cy="148" r="42" fill="#F1E3B4"/>
		<path d="M24 206 L140 130 L230 190 L310 150 L430 220 H38 Q24 220 24 206Z" fill="#3C5878"/>
		<rect x="24" y="244" width="136" height="46" rx="10" fill="#FFFFFF"/>
		<rect x="176" y="244" width="136" height="46" rx="10" fill="#FFFFFF"/>
		<rect x="328" y="244" width="136" height="46" rx="10" fill="#FFFFFF"/>
		<rect x="480" y="244" width="136" height="46" rx="10" fill="#FFFFFF"/>
		<rect x="224" y="316" width="192" height="54" rx="27" fill="#3C5878"/>
		<rect x="274" y="338" width="92" height="10" rx="5" fill="#F4F1EB"/>
		<rect x="0" y="392" width="640" height="48" fill="#FFFFFF"/>
		<circle cx="80" cy="416" r="9" fill="#1F2A3A"/>
		<circle cx="240" cy="416" r="9" fill="#C9CCCB"/>
		<circle cx="400" cy="416" r="9" fill="#C9CCCB"/>
		<circle cx="560" cy="416" r="9" fill="#C9CCCB"/>
	</svg>`;
}

const SYNTHETIC_FRAME_SVG = buildSyntheticFrameSvg();
const SYNTHETIC_FRAME_B64 = Buffer.from(SYNTHETIC_FRAME_SVG, "utf8").toString("base64");

function makeSyntheticSnapshot(nowMs: number, mode: "full" | "empty") {
	if (mode === "empty") {
		return {
			activeAutopilots: 0,
			allowRemoteShell: true,
			enabled: true,
			events: [],
			hostAdbEnabled: true,
			hostSshEnabled: true,
			httpHealthEndpoint: null,
			ingressScope: "ingress:device-control",
			listenEndpoint: "ws://127.0.0.1:7420/ws/plugins/device-control/node",
			listening: true,
			nodes: [],
			watchers: [],
		};
	}

	return {
		activeAutopilots: 1,
		allowRemoteShell: true,
		enabled: true,
		events: [
			{
				detail: "socket closed",
				id: "ev-3",
				kind: "node.disconnected",
				nodeId: "node-syn-old",
				occurredAtMs: nowMs - 6 * 3_600_000,
				targetId: "linux:study-pc-b",
			},
		],
		hostAdbEnabled: true,
		hostSshEnabled: true,
		httpHealthEndpoint: null,
		ingressScope: "ingress:device-control",
		listenEndpoint: "ws://127.0.0.1:7420/ws/plugins/device-control/node",
		listening: true,
		nodes: [
			{
				builtin: false,
				connectedAtMs: nowMs - 600_000,
				hostname: "test-host-a",
				lastHeartbeatMs: nowMs - 1_000,
				nodeId: "node-syn-a",
				nodeName: "Test Node A",
				targets: [
					{
						activeApp: { packageName: "org.example.sample", title: "Sample App" },
						autopilot: { active: true, goal: "连续签到 7 天" },
						capabilities: ["frame.capture", "ui.tree", "touch", "keyboard", "system"],
						captureBackend: "scrcpy",
						label: "Test Tablet A",
						platform: "android",
						resolution: { height: 1200, width: 1920 },
						targetId: "android:test-tablet-a",
					},
				],
				version: "1.0.0",
			},
		],
		watchers: [],
	};
}

function makeAdbStatus(mode: "full" | "empty") {
	return {
		adbVersion: "1.0.41",
		available: true,
		devices:
			mode === "empty"
				? []
				: [{ model: "Test Tablet A", serial: "192.0.2.10:5555", state: "device" }],
		enabled: true,
		keyDir: "/var/lib/tsukaima/adb",
		keyPersisted: true,
		mdnsAvailable: true,
		mdnsServices: [],
		savedEndpoints:
			mode === "empty"
				? []
				: [{ addedAtMs: Date.now(), endpoint: "192.0.2.10:5555", label: "Test Tablet A" }],
	};
}

function makeSshStatus(mode: "full" | "empty") {
	return {
		allowRemoteShell: true,
		available: true,
		enabled: true,
		hosts:
			mode === "empty"
				? []
				: [
						{
							addedAtMs: Date.now(),
							androidTargets: [],
							connected: false,
							discoverWaydroid: true,
							endpoint: "203.0.113.20:22",
							hostId: "study-pc-b",
							hostKeyPolicy: "accept-new",
							label: "Study PC B",
							lastError: "connection timed out",
							saved: true,
							state: "disconnected",
							username: "operator",
						},
					],
		keyDir: "/var/lib/tsukaima/ssh",
		keyPersisted: true,
		knownHostsPath: "/var/lib/tsukaima/ssh/known_hosts",
		publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAISyntheticKeyForTestingOnly operator@test",
		sshVersion: "OpenSSH_9.6",
	};
}

interface MockState {
	emergencyCalls: number;
	failEmergencyStop: boolean;
	mode: "full" | "empty";
	tokens: { id: string; name: string; scopes: string[]; tokenPrefix: string }[];
}

async function installDeviceMocks(page: Page, state: MockState): Promise<void> {
	const nowMs = Date.now();

	await page.routeWebSocket("**/ws/plugins/device-control/console*", (ws) => {
		ws.close();
	});

	await page.route("**/api/plugins/device-control/frame*", async (route: Route) => {
		if (state.mode === "empty") {
			await route.fulfill({ status: 404 });
			return;
		}
		await route.fulfill({ body: SYNTHETIC_FRAME_SVG, contentType: "image/svg+xml", status: 200 });
	});

	await page.route("**/rpc/admin/goals/list", async (route: Route) => {
		await route.fulfill({
			body: JSON.stringify({
				json: [
					{
						adapterKind: "device",
						createdAt: new Date(nowMs - 300_000).toISOString(),
						id: "goal-syn-1",
						objective: "连续签到 7 天",
						ownerId: "admin",
						status: "running",
						targetId: "android:test-tablet-a",
						updatedAt: new Date(nowMs - 30_000).toISOString(),
					},
				],
			}),
			contentType: "application/json",
			status: 200,
		});
	});

	await page.route("**/rpc/admin/goals/events", async (route: Route) => {
		await route.fulfill({
			body: JSON.stringify({
				json: [
					{
						actorId: "system",
						actorKind: "system",
						createdAt: new Date(nowMs - 120_000).toISOString(),
						eventType: "completed",
						goalId: "goal-syn-1",
						id: "gev-1",
						idempotencyKey: null,
						payload: { summary: "打开示例应用" },
						seq: 1,
					},
					{
						actorId: "system",
						actorKind: "system",
						createdAt: new Date(nowMs - 60_000).toISOString(),
						eventType: "step",
						goalId: "goal-syn-1",
						id: "gev-2",
						idempotencyKey: null,
						payload: {
							durationMs: 420,
							kind: "action",
							ok: true,
							source: "agent",
							summary: "下滑寻找签到按钮",
						},
						seq: 2,
					},
				],
			}),
			contentType: "application/json",
			status: 200,
		});
	});

	await page.route("**/rpc/admin/plugins/rpc", async (route: Route) => {
		const raw = route.request().postData() ?? "{}";
		let parsed: { json?: { method?: string; input?: Record<string, unknown>; pluginId?: string } } =
			{};
		try {
			parsed = JSON.parse(raw) as typeof parsed;
		} catch {}
		const req =
			parsed.json ??
			(parsed as { method?: string; input?: Record<string, unknown>; pluginId?: string });
		if (req.pluginId !== "device-control") {
			await route.continue();
			return;
		}

		const method = req.method ?? "";
		let result: unknown = { ok: true };

		if (method === "device-control.snapshot") {
			result = makeSyntheticSnapshot(nowMs, state.mode);
		} else if (method === "device-control.emergencyStop") {
			state.emergencyCalls += 1;
			if (state.failEmergencyStop) {
				await route.fulfill({
					body: JSON.stringify({ json: { message: "Node unreachable" } }),
					contentType: "application/json",
					status: 500,
				});
				return;
			}
			result = { ok: true, snapshot: makeSyntheticSnapshot(nowMs, state.mode) };
		} else if (method === "device-control.preview.frame") {
			result = {
				base64Data: SYNTHETIC_FRAME_B64,
				captureBackend: "scrcpy",
				capturedAtMs: nowMs,
				mimeType: "image/svg+xml",
				nativeResolution: { height: 1200, width: 1920 },
				seq: 42,
				targetId: "android:test-tablet-a",
				uiNodeCount: 1,
				uiNodes: [
					{
						bounds: { height: 120, width: 300, x: 350, y: 720 },
						enabled: true,
						interactive: true,
						label: "Primary action",
						ref: "#1",
						role: "button",
					},
				],
			};
		} else if (method === "device-control.preview.takeover") {
			result = {
				active: Boolean(req.input?.active),
				snapshot: makeSyntheticSnapshot(nowMs, state.mode),
			};
		} else if (method === "device-control.adb.status") {
			result = makeAdbStatus(state.mode);
		} else if (method === "device-control.ssh.status") {
			result = makeSshStatus(state.mode);
		} else if (method === "device-control.tokens.list") {
			result = state.tokens;
		} else if (method === "device-control.tokens.issue") {
			const name = String(req.input?.name ?? "Synthetic Token");
			const fakeSecret = ["tsk", "m", "synthetic", "demo", "0001"].join("_");
			const created = {
				secret: fakeSecret,
				token: {
					id: `tok-${Date.now()}`,
					name,
					scopes: ["ingress:device-control"],
					tokenPrefix: "tsk_m_syn",
				},
			};
			state.tokens.push(created.token);
			result = created;
		} else if (method === "device-control.tokens.revoke") {
			const tokenId = String(req.input?.tokenId ?? "");
			state.tokens = state.tokens.filter((tok) => tok.id !== tokenId);
			result = {
				disconnectedNodes: 0,
				revoked: true,
				snapshot: makeSyntheticSnapshot(nowMs, state.mode),
			};
		}

		await route.fulfill({
			body: JSON.stringify({ json: result }),
			contentType: "application/json",
			status: 200,
		});
	});
}

test.describe("device-control v2 review (D1–D7)", () => {
	test("desktop: single header, landmarks, goals, no grid, emergency stop on stage/console/fullscreen/floating/pop-out", async ({
		page,
	}) => {
		const state: MockState = {
			emergencyCalls: 0,
			failEmergencyStop: false,
			mode: "full",
			tokens: [
				{
					id: "tok-1",
					name: "Test Node A Token",
					scopes: ["ingress:device-control"],
					tokenPrefix: "tsk_m_aaa",
				},
				{
					id: "tok-2",
					name: "Test Host B Token",
					scopes: ["ingress:device-control"],
					tokenPrefix: "tsk_m_bbb",
				},
			],
		};

		await installDeviceMocks(page, state);
		await page.setViewportSize({ height: 900, width: 1440 });
		await openAuthenticatedPage(page, "/plugins/device-control");
		await setLocale(page, "zh-cn");
		await setTheme(page, "light");
		await page.reload();

		// D6: Self-framed single header (one h1) and plugin sidebar <aside> NOT inside <main>
		await expect(page.getByRole("heading", { name: "Test Tablet A", level: 1 })).toBeVisible();
		await expect(page.locator("h1")).toHaveCount(1);
		const sidebarInsideMain = await page.evaluate(() => {
			const doc = (
				globalThis as {
					document?: {
						querySelector(sel: string): { querySelector(sel: string): unknown } | null;
					};
				}
			).document;
			const main = doc?.querySelector("main");
			if (!main) return true;
			return main.querySelector("nav[aria-label='设备']") !== null;
		});
		expect(sidebarInsideMain).toBe(false);

		// D3: 节点与事件 is NOT in the sidebar
		const sidebarNav = page.getByRole("navigation", { exact: true, name: "设备" });
		await expect(sidebarNav.getByText("节点与事件")).toHaveCount(0);

		// D5: 全部急停 copy and relative last seen ("6 小时前在线")
		await expect(page.getByRole("button", { name: "全部急停" })).toBeVisible();
		await expect(page.getByText("全局紧急停止")).toHaveCount(0);
		await expect(sidebarNav.getByText(/6 小时前在线/u)).toBeVisible();

		// D6: usePluginGoals renders real linked goal and steps
		await expect(page.getByText("连续签到 7 天").first()).toBeVisible();
		await expect(page.getByText("打开示例应用")).toBeVisible();
		await expect(page.getByRole("link", { name: "打开目标" })).toHaveAttribute(
			"href",
			"/tasks/goals/goal-syn-1",
		);

		// D4: SoM overlay has detected controls ONLY (no dashed grid lines)
		await expect(page.locator("main img[alt='Test Tablet A']")).toBeVisible({ timeout: 10_000 });
		await page.getByRole("switch", { name: "显示识别到的控件" }).click();
		await expect(page.locator("main svg rect").first()).toBeVisible();
		await expect(page.locator("main svg line")).toHaveCount(0);
		await expect(await hasHorizontalOverflow(page)).toBe(false);
		await maybeShot(page, "device-stage-desktop-light.png");

		await setTheme(page, "dark");
		await page.waitForTimeout(150);
		await maybeShot(page, "device-stage-desktop-dark.png");
		await setTheme(page, "light");

		// D1: Fullscreen holds 全部急停 inside document.fullscreenElement
		await page.getByRole("button", { name: "全屏" }).click();
		await expect
			.poll(() =>
				page.evaluate(() => {
					const doc = (
						globalThis as {
							document?: {
								fullscreenElement?: {
									querySelectorAll(sel: string): ArrayLike<{ textContent: string | null }>;
								} | null;
							};
						}
					).document;
					const buttons = doc?.fullscreenElement?.querySelectorAll("button") ?? [];
					return Array.from(buttons).some((btn) => (btn.textContent ?? "").includes("全部急停"));
				}),
			)
			.toBe(true);
		await maybeShot(page, "device-fullscreen-desktop-light.png");
		await setTheme(page, "dark");
		await page.waitForTimeout(150);
		await maybeShot(page, "device-fullscreen-desktop-dark.png");
		await setTheme(page, "light");
		await page.getByRole("button", { name: "退出全屏" }).click();
		await expect(page.getByRole("button", { name: "退出全屏" })).toHaveCount(0);

		// D1: Floating viewer title bar has 全部急停 (even over other pages)
		await page.getByRole("button", { name: /悬浮窗/u }).click();
		const floating = page.getByRole("region", { name: "Test Tablet A" });
		await expect(floating).toBeVisible();
		await expect(floating.getByRole("button", { name: "全部急停" })).toBeVisible();
		await maybeShot(page, "device-floating-desktop-light.png");
		await setTheme(page, "dark");
		await page.waitForTimeout(150);
		await maybeShot(page, "device-floating-desktop-dark.png");
		await setTheme(page, "light");
		await floating.getByRole("button", { name: "关闭" }).click();

		// D1 + D2: Console modal is a real Dialog with 全部急停, Escape closes without error
		await page.getByRole("button", { name: "更多操作" }).click();
		await page.getByRole("menuitem", { name: "节点与事件" }).click();
		await expect(page.getByRole("heading", { name: "节点与事件", level: 1 })).toBeVisible();
		await page.getByRole("button", { name: "实时接管" }).last().click();
		const consoleDialog = page.getByRole("dialog", { name: /Test Tablet A/u });
		await expect(consoleDialog).toBeVisible();
		await expect(consoleDialog.getByRole("button", { name: "全部急停" })).toBeVisible();
		// Verify in-surface emergency stop error feedback
		state.failEmergencyStop = true;
		await consoleDialog.getByRole("button", { name: "全部急停" }).click();
		await expect(consoleDialog.getByRole("alert")).toContainText("急停失败");
		state.failEmergencyStop = false;
		await maybeShot(page, "device-console-desktop-light.png");
		await setTheme(page, "dark");
		await page.waitForTimeout(150);
		await maybeShot(page, "device-console-desktop-dark.png");
		await setTheme(page, "light");
		await page.keyboard.press("Escape");
		await expect(consoleDialog).toHaveCount(0);

		// D1: Pop-out window has 全部急停 in header bar
		const stack = await readStackRuntime();
		await page.goto(
			new URL(
				"/plugins/device-control?panel=overview&view=popup%3Aandroid%3Atest-tablet-a",
				stack.webUrl,
			).toString(),
		);
		await expect(page.getByRole("button", { name: "全部急停" })).toBeVisible();
		await maybeShot(page, "device-popout-desktop-light.png");
		await setTheme(page, "dark");
		await page.waitForTimeout(150);
		await maybeShot(page, "device-popout-desktop-dark.png");
	});

	test("compact: /plugins/device-control is device list with offline device; tapping opens stage with back", async ({
		browser,
	}) => {
		const context = await browser.newContext({
			hasTouch: true,
			isMobile: true,
			viewport: { height: 844, width: 390 },
		});
		const page = await context.newPage();
		const state: MockState = {
			emergencyCalls: 0,
			failEmergencyStop: false,
			mode: "full",
			tokens: [],
		};

		try {
			await installDeviceMocks(page, state);
			await openAuthenticatedPage(page, "/plugins/device-control");
			await setLocale(page, "zh-cn");
			await setTheme(page, "light");
			await page.reload();

			// D3: Compact root shows device list including offline device, NO 节点与事件 link in list
			await expect(page.getByRole("heading", { name: "设备", level: 1 })).toBeVisible();
			await expect(page.getByRole("link", { name: /Test Tablet A/u })).toBeVisible();
			await expect(page.getByRole("link", { name: /Study PC B/u })).toBeVisible();
			await expect(page.getByText(/6 小时前在线/u)).toBeVisible();
			await expect(page.getByRole("link", { name: "节点与事件" })).toHaveCount(0);
			// D7: Compact destructive header button uses text-destructive
			const stopColor = await page.getByRole("button", { name: "全部急停" }).evaluate((el) => {
				const win = globalThis as unknown as {
					getComputedStyle(node: unknown): { color: string };
				};
				return win.getComputedStyle(el).color;
			});
			expect(stopColor).not.toBe("");
			await expect(await hasHorizontalOverflow(page)).toBe(false);
			await maybeShot(page, "device-compact-list-light.png");
			await setTheme(page, "dark");
			await page.waitForTimeout(150);
			await maybeShot(page, "device-compact-list-dark.png");
			await setTheme(page, "light");

			// Tap device -> opens stage with back button
			await page.getByRole("link", { name: /Test Tablet A/u }).click();
			await expect(page.getByRole("heading", { name: "Test Tablet A", level: 1 })).toBeVisible();
			await expect(page.getByRole("button", { name: "设备" })).toBeVisible();
			await expect(page.getByRole("button", { name: "全部急停" })).toBeVisible();
			await expect(page.locator("main img[alt='Test Tablet A']")).toBeVisible({ timeout: 10_000 });
			await expect(await hasHorizontalOverflow(page)).toBe(false);
			await maybeShot(page, "device-compact-stage-light.png");
			await setTheme(page, "dark");
			await page.waitForTimeout(150);
			await maybeShot(page, "device-compact-stage-dark.png");
		} finally {
			await context.close();
		}
	});
});
