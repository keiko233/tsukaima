import { promises as fs } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";
import { openAuthenticatedPage } from "./helpers.ts";
import { readStackRuntime } from "./stack.ts";

const SHOT_DIR = process.env.LIBRARY_SHOT_DIR ?? "";

async function maybeShot(page: Page, name: string): Promise<void> {
	if (!SHOT_DIR) return;
	await fs.mkdir(SHOT_DIR, { recursive: true });
	await page.screenshot({ path: join(SHOT_DIR, name), fullPage: false });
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

// 1×1 transparent PNG synthetic data URL bytes.
const TINY_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR42mNk+M+AFzAwMTAwAAAwAAIAAn9sF6AAAAAASUVORK5CYII=",
	"base64",
);

function buildSyntheticSvg(label: string, bg: string, fg: string): Buffer {
	return Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" width="480" height="360" viewBox="0 0 480 360">
			<rect width="480" height="360" fill="${bg}"/>
			<circle cx="360" cy="96" r="38" fill="${fg}" opacity="0.85"/>
			<polygon points="80,290 220,120 350,290" fill="${fg}" opacity="0.5"/>
			<text x="24" y="330" font-family="sans-serif" font-size="18" fill="${fg}">${label}</text>
		</svg>`,
		"utf8",
	);
}

function buildSyntheticMedia(nowIso: string) {
	const tenMinAgo = new Date(Date.parse(nowIso) - 10 * 60_000).toISOString();
	const hourAgo = new Date(Date.parse(nowIso) - 60 * 60_000).toISOString();
	const dayAgo = new Date(Date.parse(nowIso) - 24 * 60 * 60_000).toISOString();

	return [
		{
			createdAt: tenMinAgo,
			durationMs: null,
			expiresAt: null,
			favorite: true,
			height: 360,
			id: "syn-media-1",
			kind: "image",
			latestOrigin: {
				conversationId: "sess-syn-1",
				createdAt: tenMinAgo,
				id: "orig-1",
				mediaId: "syn-media-1",
				messageId: "msg-1",
				model: "synthetic-image-v1",
				origin: "generated",
				parameters: { seed: 42 },
				prompt: "Synthetic mountain camp sketch with pine trees and warm lantern",
				provider: "synthetic",
				runId: "run-1",
			},
			mimeType: "image/png",
			originCount: 1,
			origins: ["generated"],
			sha256: "sha-syn-1",
			sizeBytes: 1_240_000,
			source: "generated",
			width: 480,
		},
		{
			createdAt: hourAgo,
			durationMs: 32_000,
			expiresAt: null,
			favorite: false,
			height: 360,
			id: "syn-media-2",
			kind: "video",
			latestOrigin: {
				conversationId: "sess-syn-1",
				createdAt: hourAgo,
				id: "orig-2",
				mediaId: "syn-media-2",
				messageId: null,
				model: "synthetic-video-v1",
				origin: "generated",
				parameters: null,
				prompt: "Synthetic sunset lake pan",
				provider: "synthetic",
				runId: null,
			},
			mimeType: "video/mp4",
			originCount: 1,
			origins: ["generated"],
			sha256: "sha-syn-2",
			sizeBytes: 3_400_000,
			source: "generated",
			width: 480,
		},
		{
			createdAt: hourAgo,
			durationMs: 14_000,
			expiresAt: null,
			favorite: false,
			height: null,
			id: "syn-media-3",
			kind: "audio",
			latestOrigin: {
				conversationId: null,
				createdAt: hourAgo,
				id: "orig-3",
				mediaId: "syn-media-3",
				messageId: null,
				model: "synthetic-tts",
				origin: "generated",
				parameters: null,
				prompt: "Synthetic morning voice clip",
				provider: "synthetic",
				runId: null,
			},
			mimeType: "audio/ogg",
			originCount: 1,
			origins: ["generated"],
			sha256: "sha-syn-3",
			sizeBytes: 420_000,
			source: "generated",
			width: null,
		},
		{
			createdAt: dayAgo,
			durationMs: null,
			expiresAt: null,
			favorite: false,
			height: 360,
			id: "syn-media-4",
			kind: "image",
			latestOrigin: {
				conversationId: null,
				createdAt: dayAgo,
				id: "orig-4",
				mediaId: "syn-media-4",
				messageId: null,
				model: null,
				origin: "device_screenshot",
				parameters: null,
				prompt: null,
				provider: null,
				runId: null,
			},
			mimeType: "image/png",
			originCount: 1,
			origins: ["device_screenshot"],
			sha256: "sha-syn-4",
			sizeBytes: 640_000,
			source: "channel",
			width: 480,
		},
	];
}

async function mockLibraryRoutes(
	page: Page,
	items: ReturnType<typeof buildSyntheticMedia>,
	options?: {
		readonly onDelete?: (body: { mediaIds: string[]; allowMessageReferences?: boolean }) => unknown;
	},
) {
	await page.route(
		(url) => url.pathname.startsWith("/media/"),
		async (route: Route) => {
			const url = route.request().url();
			if (url.includes("syn-media-1")) {
				await route.fulfill({
					body: buildSyntheticSvg("Camp Sketch", "#C6D6C7", "#3B607C"),
					contentType: "image/svg+xml",
					status: 200,
				});
				return;
			}
			if (url.includes("syn-media-4")) {
				await route.fulfill({
					body: buildSyntheticSvg("Device Shot", "#2F4858", "#E0B66E"),
					contentType: "image/svg+xml",
					status: 200,
				});
				return;
			}
			await route.fulfill({
				body: TINY_PNG,
				contentType: "image/png",
				status: 200,
			});
		},
	);

	await page.route("**/rpc/admin/media/facets", async (route: Route) => {
		await route.fulfill({
			contentType: "application/json",
			json: {
				json: {
					byKind: { audio: 1, file: 0, image: 2, sticker: 0, video: 1 },
					byOrigin: {
						avatar: 0,
						device_screenshot: 1,
						generated: 3,
						outbound_file: 0,
						received: 0,
						uploaded: 0,
					},
					favoriteCount: items.filter((i) => i.favorite).length,
					models: [{ count: 1, model: "synthetic-image-v1" }],
					totalBytes: items.reduce((sum, i) => sum + i.sizeBytes, 0),
					totalCount: items.length,
				},
			},
			status: 200,
		});
	});

	await page.route("**/rpc/admin/media/list", async (route: Route) => {
		const req = route.request().postDataJSON() as {
			readonly json?: {
				readonly favorite?: boolean;
				readonly origin?: string;
				readonly kind?: string;
				readonly query?: string;
			};
		};
		const input = req?.json ?? {};
		const filtered = items.filter((item) => {
			if (input.favorite === true && !item.favorite) return false;
			if (input.origin && !item.origins.includes(input.origin)) return false;
			if (input.kind && item.kind !== input.kind) return false;
			if (
				input.query &&
				!(item.latestOrigin?.prompt ?? "").toLowerCase().includes(input.query.toLowerCase())
			) {
				return false;
			}
			return true;
		});
		await route.fulfill({
			contentType: "application/json",
			json: { json: { items: filtered, nextCursor: null } },
			status: 200,
		});
	});

	await page.route("**/rpc/admin/media/get", async (route: Route) => {
		const req = route.request().postDataJSON() as { readonly json?: { readonly mediaId?: string } };
		const id = req?.json?.mediaId;
		const match = items.find((item) => item.id === id) ?? null;
		await route.fulfill({
			contentType: "application/json",
			json: {
				json:
					match === null
						? null
						: {
								...match,
								originRecords: match.latestOrigin ? [match.latestOrigin] : [],
								referenced: match.id === "syn-media-1",
								usages:
									match.id === "syn-media-1"
										? [
												{
													conversationId: "sess-syn-1",
													kind: "message",
													label: "Synthetic camp chat",
													recordId: "msg-1",
													table: "messages",
												},
											]
										: [],
							},
			},
			status: 200,
		});
	});

	if (options?.onDelete) {
		await page.route("**/rpc/admin/media/delete", async (route: Route) => {
			const req = route.request().postDataJSON() as {
				readonly json: { mediaIds: string[]; allowMessageReferences?: boolean };
			};
			const output = options.onDelete!(req.json);
			await route.fulfill({
				contentType: "application/json",
				json: { json: output },
				status: 200,
			});
		});
	}
}

function fulfillJson(route: Route, json: unknown) {
	return route.fulfill({ contentType: "application/json", json: { json }, status: 200 });
}

async function mockStickerRoutes(
	page: Page,
	candidateReviewCalls: Record<string, unknown>[] = [],
): Promise<void> {
	const synStickerSvg = buildSyntheticSvg("Hello", "#E4ECF2", "#3B607C").toString("base64");
	const baseItem = {
		createdAt: "2026-12-28T00:00:00.000Z",
		mimeType: "image/svg+xml",
		packId: "syn-pack-1",
		revokedAt: null,
		sourceConversationId: null,
		updatedAt: "2026-12-28T00:00:00.000Z",
	};

	await page.route("**/rpc/admin/plugins/rpc", async (route: Route) => {
		const req = route.request().postDataJSON() as {
			readonly json?: { readonly method?: string; readonly params?: Record<string, unknown> };
		};
		switch (req?.json?.method) {
			case "sticker-meme.packs.list":
				return fulfillJson(route, {
					packs: [
						{
							createdAt: baseItem.createdAt,
							enabled: true,
							id: "syn-pack-1",
							itemCount: 2,
							metadata: {},
							name: "Synthetic Pack",
							personaIds: [],
							source: "imported",
							tags: ["demo"],
							updatedAt: baseItem.updatedAt,
						},
					],
				});
			case "sticker-meme.stats":
				return fulfillJson(route, {
					approved: 2,
					items: 2,
					packs: 1,
					pending: 1,
					rejected: 0,
					revoked: 0,
					sends: 0,
					usage: 43,
					usageByPack: [{ itemCount: 2, packId: "syn-pack-1", sends: 43 }],
				});
			case "sticker-meme.candidates.list":
				return fulfillJson(route, {
					items: [
						{
							...baseItem,
							description: "Synthetic candidate waiting for review.",
							emotions: ["happy"],
							enabled: true,
							hash: "hash-cand-1",
							height: 512,
							id: "syn-cand-1",
							keywords: ["wave"],
							lastUsedAt: null,
							mediaId: "syn-m-cand",
							name: "Synthetic Candidate",
							reviewStatus: "pending",
							score: 0.5,
							sourceConversationId: "sess-syn-1",
							useCount: 0,
							width: 512,
						},
					],
				});
			case "sticker-meme.candidates.review":
				candidateReviewCalls.push(req?.json?.params ?? {});
				return fulfillJson(route, { ok: true });
			case "sticker-meme.items.list":
				return fulfillJson(route, {
					items: [
						{
							...baseItem,
							description: "Synthetic calm greeting sticker.",
							emotions: ["calm"],
							enabled: true,
							hash: "hash-1",
							height: 256,
							id: "syn-sticker-1",
							keywords: ["hello"],
							lastUsedAt: "2026-12-27T10:00:00.000Z",
							mediaId: "syn-m-1",
							name: "Synthetic Wave",
							reviewStatus: "approved",
							score: 0.9,
							useCount: 12,
							width: 256,
						},
						{
							...baseItem,
							description: "Synthetic paused sticker.",
							emotions: ["quiet"],
							enabled: false,
							hash: "hash-2",
							height: 256,
							id: "syn-sticker-2",
							keywords: ["pause"],
							lastUsedAt: null,
							mediaId: "syn-m-2",
							name: "Synthetic Pause",
							reviewStatus: "approved",
							score: 0.5,
							useCount: 7,
							width: 256,
						},
					],
				});
			case "sticker-meme.preview":
				return fulfillJson(route, {
					dataBase64: synStickerSvg,
					mediaId: "syn-m-1",
					mimeType: "image/svg+xml",
				});
			default:
				return route.continue();
		}
	});
}

test.describe("v2 library desktop", () => {
	test.use({ viewport: { width: 1440, height: 900 } });

	test("redirects /library to /library/media, filters persist across reload (P-LB-10)", async ({
		page,
	}) => {
		const items = buildSyntheticMedia(new Date().toISOString());
		await mockLibraryRoutes(page, items);

		await openAuthenticatedPage(page, "/library");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		await expect(page).toHaveURL(/\/library\/media/u);
		await expect(page.getByText("Synthetic mountain camp sketch")).toBeVisible();
		// L8: Footer is text only with no empty meter bar.
		await expect(page.getByText(/Media uses/u)).toBeVisible();
		await expect(page.locator("nav [role='meter']")).toHaveCount(0);
		await maybeShot(page, "gallery-desktop-en-light.png");

		// Switch to zh-CN light & dark shots.
		await setLocale(page, "zh-cn");
		await page.reload();
		await expect(page.getByRole("heading", { name: "全部媒体" })).toBeVisible();
		// CP-04: zh-CN times use 24-hour HH:mm and Chinese dates, never AM/PM or English month names.
		const zhMainText = await page.getByRole("main").innerText();
		expect(zhMainText).not.toMatch(/\b(AM|PM|Dec)\b/u);
		expect(zhMainText).toContain("昨天");
		await maybeShot(page, "gallery-desktop-zh-light.png");

		await setTheme(page, "dark");
		await page.reload();
		await expect(page.getByRole("heading", { name: "全部媒体" })).toBeVisible();
		await maybeShot(page, "gallery-desktop-zh-dark.png");

		// Filter by favorite + prompt and verify URL persists across reload (P-LB-10).
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();
		await page.getByRole("link", { name: /Favorites/u }).click();
		await expect(page).toHaveURL(/favorite=true/u);

		const searchBox = page.getByPlaceholder("Search prompts");
		await searchBox.fill("mountain");
		await expect(page).toHaveURL(/q=mountain/u);

		await page.reload();
		await expect(page).toHaveURL(/favorite=true/u);
		await expect(page).toHaveURL(/q=mountain/u);
		await expect(page.getByText("Synthetic mountain camp sketch")).toBeVisible();
		await expect(page.getByText("Synthetic sunset lake pan")).toHaveCount(0);
	});

	test("shows detail screen and two-step delete for message-only reference (P-LB-04, P-LB-11)", async ({
		page,
	}) => {
		const items = buildSyntheticMedia(new Date().toISOString());
		let calls = 0;
		await mockLibraryRoutes(page, items, {
			onDelete: (body) => {
				calls += 1;
				if (!body.allowMessageReferences) {
					return {
						deleted: 0,
						failed: 0,
						freedBytes: 0,
						notFound: 0,
						referenced: 1,
						results: [
							{
								freedBytes: 0,
								mediaId: "syn-media-1",
								reason: "messages",
								referenceKind: "messages",
								status: "referenced",
							},
						],
					};
				}
				return {
					deleted: 1,
					failed: 0,
					freedBytes: 1_240_000,
					notFound: 0,
					referenced: 0,
					results: [
						{
							freedBytes: 1_240_000,
							mediaId: "syn-media-1",
							reason: null,
							referenceKind: null,
							status: "deleted",
						},
					],
				};
			},
		});

		await page.route("**/rpc/admin/chats/list", async (route: Route) => {
			await route.fulfill({
				contentType: "application/json",
				json: {
					json: [
						{
							channelId: "ch-demo",
							createdAt: "2026-12-28T00:00:00.000Z",
							id: "chat-syn-1",
							kind: "group",
							muted: 0,
							pinned: 0,
							platformConversationId: "ext-chat-syn-1",
							sessions: [
								{
									channelId: "ch-demo",
									chatObjectId: "chat-syn-1",
									createdAt: "2026-12-28T00:00:00.000Z",
									durableConversationId: "dur-syn-1",
									id: "sess-syn-1",
									isReceiving: 1,
									kind: "group",
									platformConversationId: "ext-chat-syn-1",
									status: "active",
									title: "Main",
									updatedAt: "2026-12-28T00:00:00.000Z",
								},
							],
							status: "active",
							title: "Camp Group",
							updatedAt: "2026-12-28T00:00:00.000Z",
						},
					],
				},
				status: 200,
			});
		});

		await openAuthenticatedPage(page, "/library/media/syn-media-1");
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		await expect(
			page.getByText("Synthetic mountain camp sketch with pine trees and warm lantern"),
		).toBeVisible();
		// L13: Direct open populates position, enables next arrow, and titles panel Details.
		await expect(page.getByText("1 / 4")).toBeVisible();
		await expect(page.getByRole("heading", { name: "Details" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Next item" })).toBeEnabled();
		await maybeShot(page, "media-detail-en-light.png");

		// L12: Send dialog placeholder and confirm button text before and after picking a chat.
		await page.getByRole("button", { name: "Send to chat" }).click();
		const sendDialog = page.getByRole("dialog");
		await expect(sendDialog).toBeVisible();
		await expect(sendDialog.getByRole("combobox")).toContainText("Pick a chat");
		await expect(sendDialog.getByRole("button", { name: "Send", exact: true })).toBeVisible();
		await sendDialog.getByRole("combobox").click();
		await page.getByRole("option", { name: /Camp Group/u }).click();
		await expect(sendDialog.getByRole("button", { name: "Send to “Camp Group”" })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(sendDialog).toHaveCount(0);

		// P-LB-16: Delete lives in the overflow menu after Favorite and panel toggle.
		await page.getByRole("button", { name: "More actions" }).click();
		await page.getByRole("menuitem", { name: "Delete" }).click();
		await expect(page.getByText("Delete 1 file?")).toBeVisible();
		await page.getByRole("button", { name: "Delete 1 file" }).click();

		// Second dialog appears because media is still in transcripts (P-LB-04, P-LB-11).
		await expect(page.getByText("1 is still in transcripts")).toBeVisible();
		await page.getByRole("button", { name: "Delete anyway" }).click();
		await expect(page).toHaveURL(/\/library\/media$/u);
		expect(calls).toBe(2);
	});

	test("forgets a memory and restores it via Undo toast (P-LB-12)", async ({ page }) => {
		const stack = await readStackRuntime();
		const res = await page.request.post(`${stack.serverUrl}/rpc/admin/memory/create`, {
			data: {
				json: {
					content: "Synthetic memory content for library forget undo test.",
					kind: "fact",
					scope: "global",
					status: "active",
					summary:
						"Synthetic Library Undo Memory with a very long summary line to confirm ellipsis truncation",
				},
			},
			headers: { origin: stack.webUrl },
		});
		expect(res.ok()).toBe(true);
		const created = (await res.json()) as { json: { id: string } };
		const memoryId = created.json.id;

		try {
			await openAuthenticatedPage(page, "/library/memories?status=active");
			await setLocale(page, "en");
			await setTheme(page, "light");
			await page.reload();

			const row = page.locator(`[data-memory-id="${memoryId}"]`);
			await expect(row).toBeVisible();
			await expect(page.getByText("1 memory, 0 to review")).toBeVisible();
			await maybeShot(page, "memory-desktop-en-light.png");

			await row.getByRole("button", { name: "Forget" }).click();
			await expect(row).toHaveCount(0);

			const undoBtn = page.getByRole("button", { name: "Undo" });
			await expect(undoBtn).toBeVisible();
			await undoBtn.click();

			await expect(row).toBeVisible();
		} finally {
			await page.request.post(`${stack.serverUrl}/rpc/admin/memory/revoke`, {
				data: { json: { id: memoryId } },
				headers: { origin: stack.webUrl },
			});
		}
	});

	test("legacy /memories and /plugins/sticker-meme redirect with params (P-LB-13)", async ({
		page,
	}) => {
		const stack = await readStackRuntime();
		const candidateReviewCalls: Record<string, unknown>[] = [];
		await mockStickerRoutes(page, candidateReviewCalls);

		await openAuthenticatedPage(page, "/memories?scope=project&projectId=syn-proj&status=pending");
		await expect(page).toHaveURL(/\/library\/memories\?.*scope=project/u);
		await expect(page).toHaveURL(/projectId=syn-proj/u);
		await expect(page).toHaveURL(/status=pending/u);

		await page.goto(
			new URL("/plugins/sticker-meme?panel=library&view=all", stack.webUrl).toString(),
		);
		await expect(page).toHaveURL(/\/library\/stickers\?panel=library&view=all/u);
		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();
		// L2: Header sums useCount (usage=43) even when send-token sends=0.
		await expect(page.getByText("1 pack, 2 stickers, sent 43 times")).toBeVisible();
		await expect(page.getByRole("button", { name: /Synthetic Wave/u })).toBeVisible();
		await page.getByRole("button", { name: /Synthetic Wave/u }).click();
		await expect(page.getByRole("heading", { name: "Synthetic Wave" })).toBeVisible();
		// Inspector top must touch the tab bar bottom border with no gap strip.
		const tabListBox = await page.getByRole("tablist").locator("..").boundingBox();
		const inspectorBox = await page
			.locator("aside")
			.filter({ hasText: "Synthetic Wave" })
			.boundingBox();
		expect(
			Math.abs((inspectorBox?.y ?? 0) - ((tabListBox?.y ?? 0) + (tabListBox?.height ?? 0))),
		).toBeLessThanOrEqual(1);
		await maybeShot(page, "stickers-desktop-en-light.png");

		// L1: SaveBar shows interpolated count (never "undefined").
		const nameInput = page.getByRole("textbox", { name: "Name" });
		await nameInput.fill("Synthetic Wave Renamed");
		const saveBar = page.locator("[data-slot='save-bar']");
		await expect(saveBar).toBeVisible();
		await expect(saveBar).toContainText("1 unsaved");
		await expect(saveBar).not.toContainText("undefined");

		// L4: Switching sticker, pack chip, or tab guards dirty draft.
		await page.getByRole("button", { name: /Synthetic Pause/u }).click();
		await expect(page.getByRole("alertdialog")).toBeVisible();
		await page.getByRole("button", { name: "Stay here" }).click();
		await expect(nameInput).toHaveValue("Synthetic Wave Renamed");

		await page.getByRole("button", { name: /Synthetic Pack/u }).click();
		await expect(page.getByRole("alertdialog")).toBeVisible();
		await page.getByRole("button", { name: "Stay here" }).click();

		await page.getByRole("tab", { name: /Waiting for review/u }).click();
		await expect(page.getByRole("alertdialog")).toBeVisible();
		await page.getByRole("button", { name: "Don't save" }).click();

		// L5 & L6: Candidate delete opens ConfirmDialog before calling RPC; preview fits its box.
		await expect(page.getByText("Synthetic Candidate", { exact: true })).toBeVisible();
		await maybeShot(page, "stickers-candidates-desktop-en-light.png");
		const previewBox = await page
			.locator("img[alt='Synthetic Candidate']")
			.locator("..")
			.boundingBox();
		const previewImgBox = await page.locator("img[alt='Synthetic Candidate']").boundingBox();
		expect(previewImgBox?.height ?? 0).toBeLessThanOrEqual((previewBox?.height ?? 0) + 1);

		await page.getByRole("button", { name: "Delete" }).click();
		// The unsaved-changes dialog may still be animating out, so match this one by name.
		const deleteDialog = page.getByRole("alertdialog", { name: "Delete “Synthetic Candidate”?" });
		await expect(deleteDialog).toBeVisible();
		expect(candidateReviewCalls).toHaveLength(0);
		await deleteDialog.getByRole("button", { name: "Delete" }).click();
		await expect.poll(() => candidateReviewCalls.length).toBe(1);
	});
});

test.describe("v2 library compact (390px touch)", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("renders 2-column grid, chips, and vertical-only detail scroll at 390px (P-LB-15)", async ({
		page,
	}) => {
		const items = buildSyntheticMedia(new Date().toISOString());
		await mockLibraryRoutes(page, items);

		await openAuthenticatedPage(page, "/library/media");
		await setLocale(page, "zh-cn");
		await setTheme(page, "light");
		await page.reload();

		await expect(page.getByRole("button", { name: "全部", exact: true })).toBeVisible();
		expect(await hasHorizontalOverflow(page)).toBe(false);
		// L15: On touch devices, media tile button keeps its full 4:3 box (not clamped to 44px).
		const firstTileBtn = page.locator("article button[aria-label]").first();
		const firstTileWrap = firstTileBtn.locator("..");
		const tileBtnBox = await firstTileBtn.boundingBox();
		const tileWrapBox = await firstTileWrap.boundingBox();
		expect(tileBtnBox?.height ?? 0).toBeGreaterThan(80);
		expect(Math.abs((tileBtnBox?.height ?? 0) - (tileWrapBox?.height ?? 0))).toBeLessThanOrEqual(2);
		await maybeShot(page, "gallery-mobile-zh-light.png");

		await setTheme(page, "dark");
		await page.reload();
		expect(await hasHorizontalOverflow(page)).toBe(false);
		await maybeShot(page, "gallery-mobile-zh-dark.png");

		// L15 (stickers on 390px touch): sticker tile button keeps full square+label height.
		await mockStickerRoutes(page);
		await page.goto(new URL("/library/stickers", (await readStackRuntime()).webUrl).toString());
		const stickerTile = page.getByRole("button", { name: /Synthetic Wave/u });
		await expect(stickerTile).toBeVisible();
		expect((await stickerTile.boundingBox())?.height ?? 0).toBeGreaterThan(100);
		expect(await hasHorizontalOverflow(page)).toBe(false);
		await maybeShot(page, "stickers-mobile-zh-light.png");

		// L14: Memories on compact has one header (记忆). The scope chips wrap, so none hide off screen.
		await page.goto(new URL("/library/memories", (await readStackRuntime()).webUrl).toString());
		await expect(page.getByRole("heading", { name: "记忆" })).toBeVisible();
		expect(await page.locator("header").count()).toBe(1);
		const chipGroup = page.getByRole("group", { name: /作用域|Scope/u });
		const chipEdges = await chipGroup
			.locator("button")
			.evaluateAll((els) =>
				els.map(
					(el) =>
						(el as { getBoundingClientRect: () => { right: number } }).getBoundingClientRect()
							.right,
				),
			);
		expect(Math.max(...chipEdges)).toBeLessThanOrEqual(390);
		expect(await hasHorizontalOverflow(page)).toBe(false);
		await maybeShot(page, "memories-mobile-zh-light.png");

		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.goto(
			new URL("/library/media/syn-media-1", (await readStackRuntime()).webUrl).toString(),
		);
		await expect(page.getByRole("button", { name: "Back to media" })).toBeVisible();
		// P-LB-16: On compact, prev/next sit on the sides of the stage, not inside the header.
		await expect(page.locator("header").getByRole("button", { name: "Next item" })).toHaveCount(0);
		await expect(page.getByRole("button", { name: "Next item" })).toBeVisible();
		await expect(page.getByRole("button", { name: "Previous item" })).toBeVisible();
		expect(await hasHorizontalOverflow(page)).toBe(false);
		await maybeShot(page, "media-detail-mobile-en-light.png");
	});
});
