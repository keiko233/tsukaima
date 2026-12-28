import { describe, expect, mock, test } from "bun:test";
import type { GroupSummary, RequestRow, UserSummary } from "@tsukaima/contracts";
import contactsEn from "../../../../messages/contacts/en.json";
import contactsZh from "../../../../messages/contacts/zh-cn.json";
import rootEn from "../../../../messages/en.json";
import rootZh from "../../../../messages/zh-cn.json";

let currentLocale: "en" | "zh-cn" = "en";

const catalogs: Record<"en" | "zh-cn", Record<string, string>> = {
	en: { ...rootEn, ...contactsEn },
	"zh-cn": { ...rootZh, ...contactsZh },
};

function interpolate(template: string, params?: Record<string, unknown>): string {
	if (!params) return template;
	return template.replace(/\{(\w+)\}/gu, (_match, key: string) =>
		String(params[key] ?? `{${key}}`),
	);
}

mock.module("@/paraglide/runtime", () => ({
	getLocale: () => currentLocale,
	setLocale: (locale: "en" | "zh-cn") => {
		currentLocale = locale;
	},
}));

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, prop) => (params?: Record<string, unknown>) => {
				const key = String(prop);
				const template = catalogs[currentLocale][key] ?? key;
				return interpolate(template, params);
			},
		},
	),
}));

const {
	CONTACTS_USER_TRUST_LEVELS,
	buildRequestHistoryEntries,
	findMatchingUser,
	groupMemberRoleLabel,
	groupMetaLine,
	groupSessionStatusLabel,
	isRequestChannelConnected,
	matchesGroupSearch,
	matchesRequestSearch,
	matchesUserSearch,
	memberCountLabel,
	memoryCountLabel,
	normalizeTrustLevel,
	paginateMembers,
	parseContactsFilter,
	requestKindLine,
	resolveChannelDisplayName,
	resolveRequestDisplayName,
	resolveUserDisplayName,
	resolveUserIdentityLine,
	trustLevelLabel,
} = await import("./contacts-helpers");

const GROUPS: readonly GroupSummary[] = [
	{
		channelId: "ch-demo",
		createdAt: "2026-12-01T00:00:00.000Z",
		id: "grp-1",
		memberCount: 5,
		platformConversationId: "ext-grp-100",
		sessionCount: 2,
		status: "active",
		title: "Weekend Camp",
		updatedAt: "2026-12-20T00:00:00.000Z",
	},
];

const USERS: readonly UserSummary[] = [
	{
		displayName: "Alex Mercer",
		id: "usr-1",
		identities: [
			{
				displayName: "Alex M",
				externalId: "ext-user-101",
				id: "ident-1",
				platform: "demo",
				platformAccountId: "acct-demo",
			},
		],
		kind: "human",
		notes: null,
		preferredName: "Al",
		trustLevel: "normal",
	},
];

function makeRequest(overrides: Partial<RequestRow> = {}): RequestRow {
	return {
		accountId: "acct-demo",
		channelId: "ch-demo",
		comment: "Hello from the camp group",
		createdAt: "2026-12-28T05:00:00.000Z",
		errorMessage: null,
		flag: "flag-1",
		groupExternalId: null,
		id: "req-1",
		kind: "friend",
		rawJson: null,
		requesterDisplayName: "Mountain",
		requesterExternalId: "ext-user-101",
		resolutionAction: null,
		resolutionReason: null,
		resolvedAt: null,
		status: "pending",
		subType: null,
		updatedAt: "2026-12-28T05:00:00.000Z",
		...overrides,
	};
}

describe("contacts helpers", () => {
	test("parses only valid contacts filter values", () => {
		expect(parseContactsFilter("people")).toBe("people");
		expect(parseContactsFilter("groups")).toBe("groups");
		expect(parseContactsFilter("requests")).toBe("all");
		expect(parseContactsFilter(undefined)).toBe("all");
	});

	test("resolves P-CT-01 kind lines using matching group title or external id", () => {
		currentLocale = "en";
		expect(requestKindLine(makeRequest({ kind: "friend" }), GROUPS)).toBe("Wants to be a contact");
		expect(
			requestKindLine(makeRequest({ kind: "group-add", groupExternalId: "ext-grp-100" }), GROUPS),
		).toBe("Wants to join “Weekend Camp”");
		expect(
			requestKindLine(
				makeRequest({ kind: "group-invite", groupExternalId: "ext-grp-999" }),
				GROUPS,
			),
		).toBe("Invites you to “ext-grp-999”");

		currentLocale = "zh-cn";
		expect(
			requestKindLine(makeRequest({ kind: "group-add", groupExternalId: "ext-grp-100" }), GROUPS),
		).toBe("想进「Weekend Camp」");
	});

	test("uses plural variants in English counts", () => {
		currentLocale = "en";
		expect(memberCountLabel(1)).toBe("1 person");
		expect(memberCountLabel(5)).toBe("5 people");
		expect(groupMetaLine(1, 1)).toBe("1 person, 1 session");
		expect(groupMetaLine(5, 2)).toBe("5 people, 2 sessions");
		expect(memoryCountLabel(1)).toBe("1 memory");
		expect(memoryCountLabel(3)).toBe("3 memories");
	});

	test("never labels any trust level as Block or 拉黑 (P-CT-05)", () => {
		currentLocale = "en";
		const enLabels = CONTACTS_USER_TRUST_LEVELS.map((level) => trustLevelLabel(level));
		expect(enLabels).toEqual(["Normal", "Trusted", "Watch", "Not trusted"]);
		for (const label of enLabels) {
			expect(label.toLowerCase()).not.toContain("block");
		}

		currentLocale = "zh-cn";
		const zhLabels = CONTACTS_USER_TRUST_LEVELS.map((level) => trustLevelLabel(level));
		expect(zhLabels).toEqual(["普通", "信任", "留意", "不信任"]);
		for (const label of zhLabels) {
			expect(label).not.toContain("拉黑");
		}

		expect(normalizeTrustLevel("unknown-level")).toBe("normal");
		expect(normalizeTrustLevel("blocked")).toBe("blocked");
	});

	test("filters users, groups, and requests by name and external id (P-CT-02)", () => {
		expect(resolveUserDisplayName(USERS[0]!)).toBe("Al");
		expect(resolveUserIdentityLine(USERS[0]!)).toBe("demo ext-user-101");
		expect(matchesUserSearch(USERS[0]!, "mercer")).toBe(true);
		expect(matchesUserSearch(USERS[0]!, "ext-user-101")).toBe(true);
		expect(matchesUserSearch(USERS[0]!, "missing")).toBe(false);

		expect(matchesGroupSearch(GROUPS[0]!, "weekend")).toBe(true);
		expect(matchesGroupSearch(GROUPS[0]!, "ext-grp-100")).toBe(true);
		expect(matchesGroupSearch(GROUPS[0]!, "other")).toBe(false);

		const joinReq = makeRequest({ kind: "group-add", groupExternalId: "ext-grp-100" });
		expect(resolveRequestDisplayName(joinReq)).toBe("Mountain");
		expect(matchesRequestSearch(joinReq, GROUPS, "weekend camp")).toBe(true);
		expect(matchesRequestSearch(joinReq, GROUPS, "ext-user-101")).toBe(true);
		expect(matchesRequestSearch(joinReq, GROUPS, "nope")).toBe(false);
	});

	test("matches user and channel connectivity strictly by id", () => {
		expect(findMatchingUser(USERS, "ext-user-101")?.id).toBe("usr-1");
		expect(findMatchingUser(USERS, "ext-other")).toBeUndefined();

		expect(isRequestChannelConnected([{ id: "ch-other", connected: true }], "ch-demo")).toBe(false);
		expect(
			isRequestChannelConnected(
				[
					{ id: "ch-demo", connected: true },
					{ id: "ch-other", connected: false },
				],
				"ch-demo",
			),
		).toBe(true);
		expect(isRequestChannelConnected(undefined, "ch-demo")).toBe(false);
	});

	test("builds newest-first request history entries", () => {
		currentLocale = "en";
		const pending = makeRequest({
			id: "req-new",
			createdAt: "2026-12-28T06:00:00.000Z",
			status: "pending",
		});
		const approved = makeRequest({
			id: "req-old",
			kind: "group-add",
			groupExternalId: "ext-grp-100",
			createdAt: "2026-12-27T10:00:00.000Z",
			resolvedAt: "2026-12-27T12:00:00.000Z",
			status: "approved",
			resolutionReason: "Known member",
		});

		const entries = buildRequestHistoryEntries([approved, pending], GROUPS, (iso) => ({
			label: iso.slice(11, 16),
			full: iso,
		}));
		expect(entries.map((entry) => entry.id)).toEqual([
			"req-new:received",
			"req-old:resolved",
			"req-old:received",
		]);
		expect(entries[0]?.state).toBe("wait");
		expect(entries[1]?.state).toBe("ok");
		expect(entries[1]?.detail).toBe("Known member");
	});

	test("paginates members in chunks of 100", () => {
		const members = Array.from({ length: 205 }, (_, i) => ({ id: `m-${i}` }));
		const p1 = paginateMembers(members, 1);
		expect(p1.page).toBe(1);
		expect(p1.pageCount).toBe(3);
		expect(p1.items).toHaveLength(100);
		expect(p1.items[0]?.id).toBe("m-0");

		const p3 = paginateMembers(members, 99);
		expect(p3.page).toBe(3);
		expect(p3.items).toHaveLength(5);
		expect(p3.items[0]?.id).toBe("m-200");
	});

	test("resolves channel display name without leaking channel id (CT1)", () => {
		currentLocale = "en";
		expect(
			resolveChannelDisplayName("ch-internal-99", [{ id: "ch-internal-99", kind: "onebot-v11" }]),
		).toBe("OneBot / NapCat");
		expect(
			resolveChannelDisplayName("ch-internal-99", [
				{ displayName: "Field Radio", id: "ch-internal-99", kind: "custom" },
			]),
		).toBe("Field Radio");
		expect(
			resolveChannelDisplayName("ch-internal-99", [{ id: "ch-internal-99", kind: "demo" }]),
		).toBe("this channel");
		expect(resolveChannelDisplayName("ch-missing", [])).toBe("this channel");

		currentLocale = "zh-cn";
		expect(resolveChannelDisplayName("ch-internal-99", [])).toBe("当前渠道");
	});

	test("translates group member roles and session statuses (CT2)", () => {
		currentLocale = "en";
		expect(groupMemberRoleLabel("owner")).toBe("Owner");
		expect(groupMemberRoleLabel("admin")).toBe("Admin");
		expect(groupMemberRoleLabel("member")).toBe("Member");
		expect(groupSessionStatusLabel("active")).toBe("Active");
		expect(groupSessionStatusLabel("archived")).toBe("Archived");

		currentLocale = "zh-cn";
		expect(groupMemberRoleLabel("owner")).toBe("群主");
		expect(groupMemberRoleLabel("admin")).toBe("管理员");
		expect(groupMemberRoleLabel("member")).toBe("成员");
		expect(groupSessionStatusLabel("active")).toBe("进行中");
		expect(groupSessionStatusLabel("archived")).toBe("已归档");
	});
});
