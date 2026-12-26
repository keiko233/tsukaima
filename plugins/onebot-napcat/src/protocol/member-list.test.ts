import { describe, expect, test } from "bun:test";
import { parseOneBotGroupMemberList } from "./profile-info.ts";

describe("parseOneBotGroupMemberList", () => {
	const rawMembers = [
		{
			card: "Card Alpha",
			last_sent_time: 1_700_000_100,
			nickname: "Nick One",
			role: "member",
			title: "Builder",
			user_id: 10001,
		},
		{
			card: "",
			last_sent_time: 1_700_000_300,
			nickname: "Beta User",
			role: "owner",
			user_id: "10002",
		},
		{
			card: "Gamma",
			last_sent_time: 1_700_000_200,
			nickname: "Third",
			role: "admin",
			user_id: 10003,
		},
	];

	test("parses array and wrapped payloads sorted by most recent activity", () => {
		const result = parseOneBotGroupMemberList({ data: rawMembers }, "900001");
		expect(result.groupId).toBe("900001");
		expect(result.total).toBe(3);
		expect(result.matched).toBe(3);
		expect(result.truncated).toBe(false);
		expect(result.members.map((m) => m.userId)).toEqual(["10002", "10003", "10001"]);
		expect(result.members[0]).toMatchObject({
			displayName: "Beta User",
			lastSentTimeMs: 1_700_000_300_000,
			role: "owner",
			userId: "10002",
		});
		expect(result.members[2]).toMatchObject({
			card: "Card Alpha",
			displayName: "Card Alpha",
			nickname: "Nick One",
			title: "Builder",
		});
	});

	test("filters by card, nickname, userId, or title and respects limit", () => {
		expect(parseOneBotGroupMemberList(rawMembers, "900001", { query: "nick one" }).members).toEqual(
			[expect.objectContaining({ userId: "10001" })],
		);
		expect(parseOneBotGroupMemberList(rawMembers, "900001", { query: "builder" }).members).toEqual([
			expect.objectContaining({ userId: "10001" }),
		]);
		expect(parseOneBotGroupMemberList(rawMembers, "900001", { query: "10003" }).members).toEqual([
			expect.objectContaining({ userId: "10003" }),
		]);

		const limited = parseOneBotGroupMemberList({ members: rawMembers }, "900001", { limit: 2 });
		expect(limited.members).toHaveLength(2);
		expect(limited.matched).toBe(3);
		expect(limited.truncated).toBe(true);
	});
});
