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
				detail: "Opened sample app",
				goalId: "goal-syn-1",
				id: "ev-1",
				kind: "watcher.triggered",
				nodeId: "node-syn-a",
				occurredAtMs: nowMs - 120_000,
				targetId: "android:test-tablet-a",
			},
			{
				detail: "Dismissed update prompt",
				goalId: "goal-syn-1",
				id: "ev-2",
				kind: "watcher.triggered",
				nodeId: "node-syn-a",
				occurredAtMs: nowMs - 60_000,
				targetId: "android:test-tablet-a",
			},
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
						autopilot: { active: true, goal: "Daily check-in sequence" },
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
				: [
						{
							addedAt: "2026-12-28T00:00:00Z",
							endpoint: "192.0.2.10:5555",
							label: "Test Tablet A",
						},
					],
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
							connected: false,
							discoverWaydroid: true,
							endpoint: "203.0.113.20:22",
							hostId: "study-pc-b",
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
		await route.fulfill({
			body: SYNTHETIC_FRAME_SVG,
			contentType: "image/svg+xml",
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

test.describe("device-control v2 UI", () => {
	test("renders live stage, takeover, offline, nodes, bridges, tokens, settings and captures desktop screenshots", async ({
		page,
	}) => {
		const state: MockState = {
			emergencyCalls: 0,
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

		await expect(page.getByRole("heading", { name: "Test Tablet A" })).toBeVisible();
		await expect(page.getByRole("button", { name: "全局紧急停止" })).toBeVisible();
		await expect(page.getByText("接管之后")).toBeVisible();
		await expect(page.getByText("5 分钟")).toHaveCount(0);
		// Wait for live stage frame (the stage image, not the sidebar thumbnail) and real latency to appear
		await expect(page.locator("main img[alt='Test Tablet A'][draggable='false']")).toBeVisible({
			timeout: 10_000,
		});
		await expect(await hasHorizontalOverflow(page)).toBe(false);
		// Toggle SoM overlay so detected control bounding box shows on stage
		await page.getByRole("switch", { name: "显示识别到的控件" }).click();
		await page.waitForTimeout(300);
		await maybeShot(page, "device-live-desktop-light.png");

		// Dark mode live
		await setTheme(page, "dark");
		await page.waitForTimeout(150);
		await maybeShot(page, "device-live-desktop-dark.png");
		await setTheme(page, "light");

		// Takeover toggle
		await page.getByRole("button", { name: "我来接管" }).click();
		await expect(page.getByRole("button", { name: "交还控制权" })).toBeVisible();
		await maybeShot(page, "device-takeover-desktop-light.png");
		await setTheme(page, "dark");
		await page.waitForTimeout(150);
		await maybeShot(page, "device-takeover-desktop-dark.png");
		await setTheme(page, "light");

		// Offline device (no stale frame) — deduplicated single entry with last seen time
		await page.getByRole("link", { name: /Study PC B/u }).click();
		await expect(page.getByText("设备已离线")).toBeVisible();
		await expect(page.locator("img[alt='Study PC B']")).toHaveCount(0);
		await maybeShot(page, "device-offline-desktop-light.png");
		await setTheme(page, "dark");
		await page.waitForTimeout(150);
		await maybeShot(page, "device-offline-desktop-dark.png");
		await setTheme(page, "light");

		// Bridges panel
		await page.getByRole("link", { name: "连接方式" }).click();
		await expect(page.getByText("后端内置 Host ADB 直连与无线配对")).toBeVisible();
		await expect(page.getByRole("button", { name: "全局紧急停止" })).toBeVisible();
		await maybeShot(page, "device-bridges-desktop-light.png");
		await setTheme(page, "dark");
		await page.waitForTimeout(150);
		await maybeShot(page, "device-bridges-desktop-dark.png");
		await setTheme(page, "light");

		// Tokens panel + single-use secret + confirm revoke
		await page.getByRole("link", { name: "访问令牌" }).click();
		await expect(page.getByText("Test Node A Token")).toBeVisible();
		await expect(page.getByRole("button", { name: "全局紧急停止" })).toBeVisible();
		await maybeShot(page, "device-tokens-desktop-light.png");
		await setTheme(page, "dark");
		await page.waitForTimeout(150);
		await maybeShot(page, "device-tokens-desktop-dark.png");
		await setTheme(page, "light");

		// Settings panel
		await page.getByRole("link", { name: "安全边界" }).click();
		await expect(page.getByText("敏感应用拦截黑名单")).toBeVisible();
		await expect(page.getByRole("button", { name: "全局紧急停止" })).toBeVisible();
		await maybeShot(page, "device-settings-desktop-light.png");
		await setTheme(page, "dark");
		await page.waitForTimeout(150);
		await maybeShot(page, "device-settings-desktop-dark.png");
		await setTheme(page, "light");

		// Verify token issue (single-use secret) + confirm revoke
		await page.getByRole("link", { name: "访问令牌" }).click();
		await page.getByPlaceholder("例如：Linux 游戏主机 或 Android ADB 宿主机").fill("Temp CI Token");
		await page.getByRole("button", { name: "签发节点令牌" }).click();
		await expect(page.getByText(/tsk_m_synthetic_demo_0001/u).first()).toBeVisible();

		await page.getByRole("button", { name: "吊销" }).first().click();
		await expect(page.getByRole("alertdialog")).toBeVisible();
		await page.getByRole("button", { name: "吊销令牌" }).click();
		await expect(page.getByText("Test Node A Token")).toHaveCount(0);

		// One-click emergency stop with no dialog (P-PL-09)
		await page.getByRole("button", { name: "全局紧急停止" }).click();
		await expect.poll(() => state.emergencyCalls).toBe(1);
		await expect(page.getByRole("alertdialog")).toHaveCount(0);

		// Empty state (no devices)
		state.mode = "empty";
		const stack = await readStackRuntime();
		await page.goto(new URL("/plugins/device-control", stack.webUrl).toString());
		await expect(page.getByText("暂无已连接的设备节点")).toBeVisible();
		await expect(page.getByRole("button", { name: "全局紧急停止" })).toBeVisible();
		await maybeShot(page, "device-empty-desktop-light.png");
		await setTheme(page, "dark");
		await page.waitForTimeout(150);
		await maybeShot(page, "device-empty-desktop-dark.png");
	});

	test("keeps emergency stop visible and avoids horizontal overflow on mobile", async ({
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
			mode: "full",
			tokens: [
				{
					id: "tok-1",
					name: "Test Node A Token",
					scopes: ["ingress:device-control"],
					tokenPrefix: "tsk_m_aaa",
				},
			],
		};

		try {
			await installDeviceMocks(page, state);
			await openAuthenticatedPage(page, "/plugins/device-control");
			await setLocale(page, "zh-cn");
			await setTheme(page, "light");
			await page.reload();

			await expect(page.getByRole("button", { name: "全局紧急停止" })).toBeVisible();
			await expect(page.locator("main img[alt='Test Tablet A'][draggable='false']")).toBeVisible({
				timeout: 10_000,
			});
			await expect(await hasHorizontalOverflow(page)).toBe(false);
			await maybeShot(page, "device-live-mobile-light.png");

			await setTheme(page, "dark");
			await page.waitForTimeout(150);
			await maybeShot(page, "device-live-mobile-dark.png");
			await setTheme(page, "light");

			const stack = await readStackRuntime();
			await page.goto(new URL("/plugins/device-control?panel=bridges", stack.webUrl).toString());
			await expect(page.getByRole("button", { name: "全局紧急停止" })).toBeVisible();
			await expect(await hasHorizontalOverflow(page)).toBe(false);
			await maybeShot(page, "device-bridges-mobile-light.png");

			await page.goto(new URL("/plugins/device-control?panel=tokens", stack.webUrl).toString());
			await expect(page.getByRole("button", { name: "全局紧急停止" })).toBeVisible();
			await expect(await hasHorizontalOverflow(page)).toBe(false);
			await maybeShot(page, "device-tokens-mobile-light.png");

			await page.goto(new URL("/plugins/device-control?panel=settings", stack.webUrl).toString());
			await expect(page.getByRole("button", { name: "全局紧急停止" })).toBeVisible();
			await expect(await hasHorizontalOverflow(page)).toBe(false);
			await maybeShot(page, "device-settings-mobile-light.png");
		} finally {
			await context.close();
		}
	});
});
