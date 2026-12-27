import { describe, expect, mock, test } from "bun:test";

mock.module("@/lib/api", () => ({
	client: {},
	logLevels: ["debug", "info", "warn", "error"],
	orpc: {},
}));
mock.module("@/plugins/registry", () => ({
	pluginOverlayLoader: () => undefined,
	pluginUiLoader: () => undefined,
}));
mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, prop) => () => String(prop),
		},
	),
}));

const { BOTTOM_DESTINATIONS, MOBILE_TAB_DESTINATIONS, PRIMARY_DESTINATIONS, resolveDestination } =
	await import("./destinations");

describe("shell destinations", () => {
	test("keeps fixed primary destinations in IA-01 order", () => {
		expect(PRIMARY_DESTINATIONS.map((destination) => destination.id)).toEqual([
			"inbox",
			"chats",
			"workspace",
			"tasks",
			"library",
			"contacts",
		]);
	});

	test("keeps bottom destinations in IA-03 order", () => {
		expect(BOTTOM_DESTINATIONS.map((destination) => destination.id)).toEqual([
			"plugins",
			"settings",
		]);
	});

	test("keeps mobile tab destinations in IA-08 order", () => {
		expect(MOBILE_TAB_DESTINATIONS.map((destination) => destination.id)).toEqual([
			"inbox",
			"chats",
			"workspace",
			"tasks",
		]);
	});

	test("resolves v2 and legacy routes to the right destination and P-SH-29 list/detail state", () => {
		// Chats: list is /
		expect(resolveDestination("/")?.id).toBe("chats");
		expect(resolveDestination("/")?.isDetail("/")).toBe(false);
		expect(resolveDestination("/chat/abc")?.id).toBe("chats");
		expect(resolveDestination("/chat/abc")?.isDetail("/chat/abc")).toBe(true);

		// Inbox: list is /inbox (kind stays on list)
		expect(resolveDestination("/inbox")?.id).toBe("inbox");
		expect(resolveDestination("/inbox")?.isDetail("/inbox", { kind: "request" })).toBe(false);
		expect(resolveDestination("/inbox/request:1")?.id).toBe("inbox");
		expect(resolveDestination("/inbox/request:1")?.isDetail("/inbox/request:1")).toBe(true);

		// Workspace: list is /workspace
		expect(resolveDestination("/workspace")?.id).toBe("workspace");
		expect(resolveDestination("/workspace")?.isDetail("/workspace")).toBe(false);
		expect(resolveDestination("/workspace/ws-1")?.isDetail("/workspace/ws-1")).toBe(true);

		// Tasks: list is /tasks without taskId
		expect(resolveDestination("/tasks")?.id).toBe("tasks");
		expect(resolveDestination("/tasks")?.isDetail("/tasks", {})).toBe(false);
		expect(resolveDestination("/tasks")?.isDetail("/tasks", { taskId: "" })).toBe(false);
		expect(resolveDestination("/tasks")?.isDetail("/tasks", { taskId: "task-1" })).toBe(true);
		expect(resolveDestination("/tasks/history")?.isDetail("/tasks/history")).toBe(true);
		expect(resolveDestination("/tasks/schedules")?.isDetail("/tasks/schedules")).toBe(true);
		expect(resolveDestination("/tasks/schedules/sch-1")?.isDetail("/tasks/schedules/sch-1")).toBe(
			true,
		);
		expect(resolveDestination("/tasks/goals")?.isDetail("/tasks/goals")).toBe(true);
		expect(resolveDestination("/tasks/goals/g-1")?.isDetail("/tasks/goals/g-1")).toBe(true);
		expect(resolveDestination("/goals")?.id).toBe("tasks");
		expect(resolveDestination("/goals")?.isDetail("/goals")).toBe(true);
		expect(resolveDestination("/goals/g-1")?.isDetail("/goals/g-1")).toBe(true);

		// Library: list is /library
		expect(resolveDestination("/library")?.id).toBe("library");
		expect(resolveDestination("/library")?.isDetail("/library")).toBe(false);
		expect(resolveDestination("/library/")?.isDetail("/library/")).toBe(false);
		expect(resolveDestination("/library/memories")?.id).toBe("library");
		expect(
			resolveDestination("/library/memories")?.isDetail("/library/memories", { status: "pending" }),
		).toBe(true);
		expect(resolveDestination("/library/stickers")?.id).toBe("library");
		expect(resolveDestination("/library/stickers")?.isDetail("/library/stickers")).toBe(true);
		expect(resolveDestination("/plugins/sticker-meme")?.id).toBe("library");
		expect(resolveDestination("/plugins/sticker-meme")?.isDetail("/plugins/sticker-meme")).toBe(
			true,
		);
		expect(resolveDestination("/memories")?.id).toBe("library");
		expect(resolveDestination("/memories")?.isDetail("/memories", { status: "pending" })).toBe(
			true,
		);

		// Contacts: list is /contacts (filter stays on list)
		expect(resolveDestination("/contacts")?.id).toBe("contacts");
		expect(resolveDestination("/contacts")?.isDetail("/contacts", { filter: "groups" })).toBe(
			false,
		);
		expect(resolveDestination("/contacts/people/u-1")?.isDetail("/contacts/people/u-1")).toBe(true);
		expect(resolveDestination("/contacts/groups/g-1")?.isDetail("/contacts/groups/g-1")).toBe(true);
		expect(resolveDestination("/contacts/requests/r-1")?.isDetail("/contacts/requests/r-1")).toBe(
			true,
		);

		// Plugins: list is /plugins
		expect(resolveDestination("/plugins")?.id).toBe("plugins");
		expect(resolveDestination("/plugins")?.isDetail("/plugins")).toBe(false);
		expect(resolveDestination("/plugins/mcp")?.id).toBe("plugins");
		expect(resolveDestination("/plugins/mcp")?.isDetail("/plugins/mcp")).toBe(true);

		// Settings: list is /settings
		expect(resolveDestination("/settings")?.id).toBe("settings");
		expect(resolveDestination("/settings")?.isDetail("/settings")).toBe(false);
		expect(resolveDestination("/settings/")?.isDetail("/settings/")).toBe(false);
		expect(resolveDestination("/settings/models")?.id).toBe("settings");
		expect(resolveDestination("/settings/models")?.isDetail("/settings/models")).toBe(true);
		expect(resolveDestination("/settings/appearance")?.isDetail("/settings/appearance")).toBe(true);
		expect(resolveDestination("/settings/system")?.isDetail("/settings/system")).toBe(true);
		expect(resolveDestination("/more")).toBeNull();
	});
});
