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
const { TAB_BAR_HEIGHT_CSS_VAR } = await import("./tab-bar");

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

	test("resolves v2 and legacy routes to the right destination", () => {
		expect(resolveDestination("/")?.id).toBe("chats");
		expect(resolveDestination("/chat/abc")?.id).toBe("chats");
		expect(resolveDestination("/chat/abc")?.isDetail("/chat/abc")).toBe(true);
		expect(resolveDestination("/")?.isDetail("/")).toBe(false);

		expect(resolveDestination("/inbox")?.id).toBe("inbox");
		expect(resolveDestination("/inbox/request:1")?.id).toBe("inbox");
		expect(resolveDestination("/inbox/request:1")?.isDetail("/inbox/request:1")).toBe(true);

		expect(resolveDestination("/workspace")?.id).toBe("workspace");
		expect(resolveDestination("/workspace/ws-1")?.isDetail("/workspace/ws-1")).toBe(true);

		expect(resolveDestination("/tasks")?.id).toBe("tasks");
		expect(resolveDestination("/tasks/schedules/sch-1")?.isDetail("/tasks/schedules/sch-1")).toBe(
			true,
		);
		expect(resolveDestination("/tasks/goals/g-1")?.isDetail("/tasks/goals/g-1")).toBe(true);
		expect(resolveDestination("/goals/g-1")?.id).toBe("tasks");
		expect(resolveDestination("/tasks/history")?.id).toBe("tasks");

		expect(resolveDestination("/library/memories")?.id).toBe("library");
		expect(resolveDestination("/library/stickers")?.id).toBe("library");
		expect(resolveDestination("/library/stickers")?.isDetail("/library/stickers")).toBe(true);
		expect(resolveDestination("/plugins/sticker-meme")?.id).toBe("library");
		expect(resolveDestination("/memories")?.id).toBe("library");

		expect(resolveDestination("/contacts")?.id).toBe("contacts");
		expect(resolveDestination("/contacts/people/u-1")?.isDetail("/contacts/people/u-1")).toBe(true);
		expect(resolveDestination("/contacts/groups/g-1")?.isDetail("/contacts/groups/g-1")).toBe(true);
		expect(resolveDestination("/contacts/requests/r-1")?.isDetail("/contacts/requests/r-1")).toBe(
			true,
		);

		expect(resolveDestination("/plugins")?.id).toBe("plugins");
		expect(resolveDestination("/plugins/mcp")?.id).toBe("plugins");
		expect(resolveDestination("/plugins/mcp")?.isDetail("/plugins/mcp")).toBe(true);

		expect(resolveDestination("/settings/models")?.id).toBe("settings");
		expect(resolveDestination("/settings/appearance")?.id).toBe("settings");
		expect(resolveDestination("/settings/system")?.id).toBe("settings");
		expect(resolveDestination("/more")).toBeNull();
	});

	test("exports tab bar height CSS custom property name", () => {
		expect(TAB_BAR_HEIGHT_CSS_VAR.startsWith("--")).toBe(true);
	});
});
