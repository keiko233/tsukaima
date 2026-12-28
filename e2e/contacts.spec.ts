import { promises as fs } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";
import { openAuthenticatedPage } from "./helpers.ts";

const SHOT_DIR = process.env.CONTACTS_SHOT_DIR ?? "";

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

interface SyntheticContactsState {
	channelConnected: boolean;
	groups: Array<Record<string, unknown>>;
	users: Array<Record<string, unknown>>;
	requests: Array<Record<string, unknown>>;
	lastRespondPayload: Record<string, unknown> | null;
	lastUserUpdatePayload: Record<string, unknown> | null;
	memberCountOverride?: number;
}

function createSyntheticState(nowIso: string): SyntheticContactsState {
	const hourAgo = new Date(Date.parse(nowIso) - 60 * 60_000).toISOString();
	const twoDaysAgo = new Date(Date.parse(nowIso) - 2 * 24 * 60 * 60_000).toISOString();
	return {
		channelConnected: true,
		groups: [
			{
				channelId: "ch-demo",
				createdAt: twoDaysAgo,
				id: "grp-camp",
				memberCount: 5,
				platformConversationId: "ext-grp-camp",
				sessionCount: 2,
				status: "active",
				title: "Weekend Camp",
				updatedAt: hourAgo,
			},
			{
				channelId: "ch-demo",
				createdAt: twoDaysAgo,
				id: "grp-book",
				memberCount: 1,
				platformConversationId: "ext-grp-book",
				sessionCount: 1,
				status: "active",
				title: "Reading Club",
				updatedAt: twoDaysAgo,
			},
		],
		users: [
			{
				aliases: ["Hill"],
				chats: [
					{
						channelId: "ch-demo",
						createdAt: twoDaysAgo,
						id: "chat-1",
						kind: "private",
						muted: 0,
						pinned: 0,
						platformConversationId: "ext-chat-1",
						sessions: [
							{
								channelId: "ch-demo",
								chatObjectId: "chat-1",
								createdAt: twoDaysAgo,
								durableConversationId: "dur-1",
								id: "sess-1",
								isReceiving: 1,
								kind: "private",
								platformConversationId: "ext-chat-1",
								status: "active",
								title: "Main session",
								updatedAt: hourAgo,
							},
						],
						status: "active",
						title: "Mountain Chat",
						updatedAt: hourAgo,
					},
				],
				displayName: "Mountain",
				groups: [
					{
						channelId: "ch-demo",
						createdAt: twoDaysAgo,
						id: "grp-camp",
						kind: "group",
						muted: 0,
						pinned: 0,
						platformConversationId: "ext-grp-camp",
						status: "active",
						title: "Weekend Camp",
						updatedAt: hourAgo,
					},
				],
				id: "usr-mountain",
				identities: [
					{
						displayName: "Mountain",
						externalId: "ext-user-01",
						id: "ident-1",
						platform: "demo",
						platformAccountId: "acct-demo",
					},
				],
				kind: "human",
				notes: "Organizes weekend trails.",
				preferredName: null,
				trustLevel: "normal",
			},
			{
				aliases: [],
				chats: [],
				displayName: "Helper Bot",
				groups: [],
				id: "usr-bot",
				identities: [
					{
						displayName: "Helper Bot",
						externalId: "ext-bot-02",
						id: "ident-2",
						platform: "demo",
						platformAccountId: "acct-demo",
					},
				],
				kind: "bot",
				notes: null,
				preferredName: null,
				trustLevel: "trusted",
			},
		],
		requests: [
			{
				accountId: "acct-demo",
				channelId: "ch-demo",
				comment: "Met in the weekend group, asking about routes.",
				createdAt: hourAgo,
				errorMessage: null,
				flag: "flag-1",
				groupExternalId: null,
				id: "req-friend",
				kind: "friend",
				rawJson: null,
				requesterDisplayName: "Mountain",
				requesterExternalId: "ext-user-01",
				resolutionAction: null,
				resolutionReason: null,
				resolvedAt: null,
				status: "pending",
				subType: null,
				updatedAt: hourAgo,
			},
			{
				accountId: "acct-demo",
				channelId: "ch-demo",
				comment: "Would love to join the reading club.",
				createdAt: hourAgo,
				errorMessage: null,
				flag: "flag-2",
				groupExternalId: "ext-grp-book",
				id: "req-join",
				kind: "group-add",
				rawJson: null,
				requesterDisplayName: "River",
				requesterExternalId: "ext-user-03",
				resolutionAction: null,
				resolutionReason: null,
				resolvedAt: null,
				status: "pending",
				subType: null,
				updatedAt: hourAgo,
			},
			{
				accountId: "acct-demo",
				channelId: "ch-demo",
				comment: null,
				createdAt: twoDaysAgo,
				errorMessage: null,
				flag: "flag-3",
				groupExternalId: "ext-grp-camp",
				id: "req-old",
				kind: "group-add",
				rawJson: null,
				requesterDisplayName: "Mountain",
				requesterExternalId: "ext-user-01",
				resolutionAction: "approve",
				resolutionReason: null,
				resolvedAt: twoDaysAgo,
				status: "approved",
				subType: null,
				updatedAt: twoDaysAgo,
			},
		],
		lastRespondPayload: null,
		lastUserUpdatePayload: null,
	};
}

function makeJsonResponse(route: Route, payload: unknown): Promise<void> {
	return route.fulfill({
		contentType: "application/json",
		json: { json: payload },
		status: 200,
	});
}

async function mockContactsRpc(page: Page, state: SyntheticContactsState): Promise<void> {
	await page.route("**/rpc/admin/diagnostics/status", (route) =>
		makeJsonResponse(route, {
			channels: [
				{
					connected: state.channelConnected,
					configured: true,
					eventCount: 1,
					id: "ch-demo",
					kind: "onebot-v11",
					lastErrorClass: null,
					reconnectAttempts: 0,
				},
			],
		}),
	);

	await page.route("**/rpc/admin/groups/list", (route) => makeJsonResponse(route, state.groups));

	await page.route("**/rpc/admin/groups/get", async (route) => {
		const body = route.request().postDataJSON() as { json?: { groupId?: string } };
		const groupId = body?.json?.groupId;
		const group = state.groups.find((entry) => entry.id === groupId) ?? null;
		if (!group) return makeJsonResponse(route, null);
		const memberCount = state.memberCountOverride ?? 2;
		const members = Array.from({ length: memberCount }, (_, idx) => ({
			displayName: idx === 0 ? "Mountain" : `Member ${idx + 1} with a long synthetic display name`,
			platformRole: idx === 0 ? "admin" : "member",
			role: idx === 0 ? "owner" : "member",
			userId: idx === 0 ? "usr-mountain" : `usr-m-${idx + 1}`,
		}));
		return makeJsonResponse(route, {
			...group,
			memberCount: members.length,
			members,
			sessions: [
				{
					channelId: "ch-demo",
					chatObjectId: String(group.id),
					createdAt: String(group.createdAt),
					durableConversationId: "dur-g1",
					id: "sess-g1",
					isReceiving: 1,
					kind: "group",
					platformConversationId: String(group.platformConversationId),
					status: "active",
					title: "General chat",
					updatedAt: String(group.updatedAt),
				},
			],
		});
	});

	await page.route("**/rpc/admin/users/list", (route) =>
		makeJsonResponse(
			route,
			state.users.map(({ aliases: _a, chats: _c, groups: _g, ...summary }) => summary),
		),
	);

	await page.route("**/rpc/admin/users/get", (route) => {
		const body = route.request().postDataJSON() as { json?: { userId?: string } };
		const userId = body?.json?.userId;
		return makeJsonResponse(route, state.users.find((entry) => entry.id === userId) ?? null);
	});

	await page.route("**/rpc/admin/users/update", (route) => {
		const body = route.request().postDataJSON() as { json: Record<string, unknown> };
		state.lastUserUpdatePayload = body.json;
		const user = state.users.find((entry) => entry.id === body.json.userId);
		if (!user) return makeJsonResponse(route, null);
		if (typeof body.json.trustLevel === "string") user.trustLevel = body.json.trustLevel;
		return makeJsonResponse(route, user);
	});

	await page.route("**/rpc/admin/memory/list", (route) =>
		makeJsonResponse(route, [
			{
				confidence: 0.9,
				content: "Prefers trail routes with water stops.",
				conversationId: null,
				createdAt: new Date().toISOString(),
				createdBy: "agent",
				dedupeKey: null,
				embeddingModel: null,
				evidenceJson: null,
				expiresAt: null,
				extractionModel: null,
				extractionPromptVersion: null,
				id: "mem-1",
				importance: 0.8,
				kind: "preference",
				pinned: false,
				projectId: null,
				revokedAt: null,
				scope: "user",
				sourceActivityId: null,
				sourceConversationId: null,
				sourceEntryId: null,
				sourceMessageId: null,
				status: "active",
				subjectUserId: "usr-mountain",
				summary: "Prefers routes with water stops",
				updatedAt: new Date().toISOString(),
				visibility: "admin",
			},
		]),
	);

	await page.route("**/rpc/admin/requests/list", (route) => {
		const body = route.request().postDataJSON() as { json?: { status?: string } };
		const status = body?.json?.status ?? "pending";
		const rows =
			status === "pending"
				? state.requests.filter((entry) => entry.status === "pending")
				: status === "processed"
					? state.requests.filter((entry) => entry.status !== "pending")
					: state.requests;
		return makeJsonResponse(route, rows);
	});

	await page.route("**/rpc/admin/requests/get", (route) => {
		const body = route.request().postDataJSON() as { json?: { requestId?: string } };
		const requestId = body?.json?.requestId;
		return makeJsonResponse(route, state.requests.find((entry) => entry.id === requestId) ?? null);
	});

	await page.route("**/rpc/admin/requests/respond", (route) => {
		const body = route.request().postDataJSON() as {
			json: { requestId: string; action: "approve" | "reject"; reason?: string };
		};
		state.lastRespondPayload = body.json;
		const target = state.requests.find((entry) => entry.id === body.json.requestId);
		if (!target) return makeJsonResponse(route, null);
		target.status = body.json.action === "approve" ? "approved" : "rejected";
		target.resolutionAction = body.json.action;
		target.resolutionReason = body.json.reason ?? null;
		target.resolvedAt = new Date().toISOString();
		return makeJsonResponse(route, target);
	});

	await page.route("**/rpc/admin/inbox/list", (route) => {
		const pending = state.requests.filter((entry) => entry.status === "pending");
		return makeJsonResponse(route, {
			failedSources: [],
			handled: [],
			items: pending.map((req) => ({
				blocking: false,
				channelConnected: state.channelConnected,
				context: { chatTitle: null, sessionId: null, sessionTitle: null, surface: null },
				expiresAt: null,
				id: `request:${String(req.id)}`,
				kind: "request",
				request: req,
				since: String(req.createdAt),
				source: "request",
			})),
		});
	});
}

test.describe("v2 contacts desktop", () => {
	test.use({ viewport: { width: 1440, height: 900 } });

	test("renders sidebar groups, kind lines, search, and trust label-only select (P-CT-01, P-CT-02, P-CT-05)", async ({
		page,
	}) => {
		const state = createSyntheticState(new Date().toISOString());
		await mockContactsRpc(page, state);

		await openAuthenticatedPage(page, "/contacts/requests/req-friend");
		await setLocale(page, "zh-cn");
		await setTheme(page, "light");
		await page.reload();

		await expect(page.getByText("想进「Reading Club」")).toBeVisible();
		await expect(page.getByText("只是标记，不会改变对方能做什么")).toBeVisible();
		await maybeShot(page, "contacts-desktop-zh-light.png");

		await setTheme(page, "dark");
		await page.reload();
		await expect(page.getByText("只是标记，不会改变对方能做什么")).toBeVisible();
		await maybeShot(page, "contacts-desktop-zh-dark.png");

		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.reload();

		await expect(page.getByText("Wants to join “Reading Club”")).toBeVisible();
		await expect(page.getByText("1 person, 1 session")).toBeVisible();
		await expect(page.getByText("5 people, 2 sessions")).toBeVisible();
		await expect(
			page.getByText("A label only. It does not change what this person can do"),
		).toBeVisible();
		await maybeShot(page, "contacts-desktop-en-light.png");

		// Trust select options must never say Block (P-CT-05).
		const trustTrigger = page.getByRole("combobox", { name: "Trust" });
		await trustTrigger.click();
		await expect(page.getByRole("option", { name: "Not trusted" })).toBeVisible();
		await expect(page.getByRole("option", { name: /Block/iu })).toHaveCount(0);
		await page.getByRole("option", { name: "Watch" }).click();
		await expect
			.poll(() => state.lastUserUpdatePayload)
			.toMatchObject({
				trustLevel: "restricted",
				userId: "usr-mountain",
			});

		// Search filters and Clear search restores results (P-CT-02).
		const search = page.getByRole("searchbox", { name: "Search people and groups" });
		await search.fill("nonexistent-xyz");
		await expect(page.getByText("No people or groups match")).toBeVisible();
		await page.getByRole("button", { name: "Clear search" }).click();
		await expect(page.getByText("Weekend Camp").first()).toBeVisible();
	});

	test("confirms decline with reason, guards unsaved reason, and updates badge without reload (P-CT-07, P-CT-08)", async ({
		page,
	}) => {
		const state = createSyntheticState(new Date().toISOString());
		await mockContactsRpc(page, state);

		await openAuthenticatedPage(page, "/contacts/requests/req-friend");
		await setLocale(page, "en");
		await page.reload();

		const nav = page.getByRole("navigation", { name: "Main navigation" });
		await expect(nav.getByText("2")).toBeVisible();

		// Open approve confirm dialog and ensure it names the channel display name, not its id (CT1).
		await page.getByRole("button", { name: "Approve" }).click();
		const approveDialog = page.getByRole("alertdialog");
		await expect(approveDialog).toBeVisible();
		await expect(approveDialog).toContainText("OneBot / NapCat");
		await expect(approveDialog).not.toContainText("ch-demo");
		await page.keyboard.press("Escape");
		await expect(approveDialog).toHaveCount(0);

		// Open decline with reason dialog and test unsaved reason discard guard + channel display name (CT1).
		await page.getByRole("button", { name: "Decline with a reason" }).click();
		const dialog = page.getByRole("dialog");
		await expect(dialog).toBeVisible();
		await expect(dialog).toContainText("OneBot / NapCat");
		await expect(dialog).not.toContainText("ch-demo");
		await dialog.getByRole("textbox").fill("Not accepting requests right now");
		await page.keyboard.press("Escape");
		await expect(page.getByRole("alertdialog")).toBeVisible();
		await page.getByRole("button", { name: "Keep writing" }).click();
		await expect(dialog.getByRole("textbox")).toHaveValue("Not accepting requests right now");

		// Confirm decline and verify reason reached respond + badge dropped from 2 to 1.
		await dialog.getByRole("button", { name: "Reject request" }).click();
		await expect
			.poll(() => state.lastRespondPayload)
			.toMatchObject({
				action: "reject",
				reason: "Not accepting requests right now",
				requestId: "req-friend",
			});
		await expect(nav.getByText("1")).toBeVisible();
	});

	test("disables request actions when channel is offline (P-CT-09)", async ({ page }) => {
		const state = createSyntheticState(new Date().toISOString());
		state.channelConnected = false;
		await mockContactsRpc(page, state);

		await openAuthenticatedPage(page, "/contacts/requests/req-friend");
		await setLocale(page, "en");
		await page.reload();

		await expect(page.getByText("Connect the channel before handling this request.")).toBeVisible();
		await expect(page.getByRole("button", { name: "Approve" })).toBeDisabled();
		await expect(page.getByRole("button", { name: "Reject" })).toBeDisabled();
	});

	test("paginates group members in pages of 100 and shows first-run empty state", async ({
		page,
	}) => {
		const state = createSyntheticState(new Date().toISOString());
		state.memberCountOverride = 105;
		await mockContactsRpc(page, state);

		await openAuthenticatedPage(page, "/contacts/groups/grp-camp");
		await setLocale(page, "en");
		await page.reload();

		await expect(page.getByText("Page 1 of 2")).toBeVisible();
		await expect(page.getByRole("cell", { name: "Owner" })).toBeVisible();
		await expect(page.getByRole("cell", { name: "Admin" })).toBeVisible();
		await expect(page.getByRole("cell", { name: "Member", exact: true }).first()).toBeVisible();
		await expect(page.getByText("Active", { exact: true })).toBeVisible();
		await maybeShot(page, "contacts-desktop-group-en-light.png");
		await page.getByRole("button", { name: "Next" }).click();
		await expect(page.getByText("Page 2 of 2")).toBeVisible();
		await expect(page.getByRole("link", { name: /Member 105/u })).toBeVisible();

		await page.goto(new URL("/contacts/people/usr-mountain", page.url()).toString());
		await expect(page.getByRole("heading", { name: "Mountain" })).toBeVisible();
		await expect(page.getByText("Organizes weekend trails.")).toBeVisible();
		await maybeShot(page, "contacts-desktop-person-en-light.png");

		// Empty state when no contacts exist.
		state.groups = [];
		state.users = [];
		state.requests = [];
		await page.goto(new URL("/contacts", page.url()).toString());
		await expect(
			page.getByText(
				"No contacts yet. People and groups appear once a channel is connected and receives messages.",
			),
		).toBeVisible();
		await expect(page.getByRole("link", { name: "View channels" })).toBeVisible();
	});
});

test.describe("v2 contacts compact (390px touch)", () => {
	test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

	test("keeps member table scrollable inside its box and buttons >= 44px (P-CT-10)", async ({
		page,
	}) => {
		const state = createSyntheticState(new Date().toISOString());
		state.memberCountOverride = 5;
		await mockContactsRpc(page, state);

		await openAuthenticatedPage(page, "/contacts");
		await setLocale(page, "zh-cn");
		await setTheme(page, "light");
		await page.reload();
		await expect(page.getByText("Weekend Camp")).toBeVisible();
		expect(await hasHorizontalOverflow(page)).toBe(false);
		await maybeShot(page, "contacts-mobile-list-zh-light.png");

		await setTheme(page, "dark");
		await page.reload();
		await expect(page.getByText("Weekend Camp")).toBeVisible();
		await maybeShot(page, "contacts-mobile-list-zh-dark.png");

		await setLocale(page, "en");
		await setTheme(page, "light");
		await page.goto(new URL("/contacts/requests/req-friend", page.url()).toString());
		const approveBtn = page.getByRole("button", { name: "Approve" });
		await expect(approveBtn).toBeVisible();
		expect((await approveBtn.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
		expect(await hasHorizontalOverflow(page)).toBe(false);
		await maybeShot(page, "contacts-mobile-request-en-light.png");

		await page.goto(new URL("/contacts/groups/grp-camp", page.url()).toString());
		await expect(page.getByRole("table", { name: "Known members" })).toBeVisible();
		expect(await hasHorizontalOverflow(page)).toBe(false);
		await maybeShot(page, "contacts-mobile-group-en-light.png");
		await page.getByRole("button", { name: "Contacts", exact: true }).click();
		await expect(page).toHaveURL(/\/contacts$/u);
	});
});
