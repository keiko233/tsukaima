import type { Page, Route } from "@playwright/test";

export async function setTheme(page: Page, theme: "light" | "dark"): Promise<void> {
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

export async function setLocale(page: Page, locale: "en" | "zh-cn"): Promise<void> {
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

export async function hasHorizontalOverflow(page: Page): Promise<boolean> {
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
		return el.scrollWidth > el.clientWidth + 1;
	});
}

export async function fulfillJson(route: Route, data: unknown): Promise<void> {
	await route.fulfill({
		body: JSON.stringify({ json: data }),
		contentType: "application/json",
		status: 200,
	});
}

export function buildLargeDiff(lineCount: number): string {
	const rows: string[] = [
		"diff --git a/apps/web/src/large-file.ts b/apps/web/src/large-file.ts",
		"--- a/apps/web/src/large-file.ts",
		"+++ b/apps/web/src/large-file.ts",
		`@@ -1,${lineCount} +1,${lineCount} @@`,
	];
	for (let i = 1; i <= lineCount; i += 1) {
		if (i % 10 === 0) {
			rows.push(`-export const item_${i} = "old_value_${i}";`);
			rows.push(
				`+export const item_${i} = "new_value_${i}_with_longer_horizontal_content_for_scroll";`,
			);
		} else {
			rows.push(` export const keep_${i} = ${i};`);
		}
	}
	return rows.join("\n");
}

export function buildWorkspaceFixtures() {
	const nowIso = new Date().toISOString();
	const codingSession = {
		baseline: null,
		channelId: null,
		chat: {
			id: "chat-ws-coding",
			kind: "workspace",
			platformConversationId: null,
			status: "active",
			title: "Settings form validation",
		},
		createdAt: nowIso,
		id: "ws-coding-1",
		isReceiving: true,
		kind: "workspace",
		status: "active",
		title: "Settings form validation",
		updatedAt: nowIso,
	};
	const codingSummary = {
		baseRef: "fix/settings-form",
		chatObjectId: "chat-ws-coding",
		createdAt: nowIso,
		goal: "Add required and range validation to settings form",
		id: "ws-coding-1",
		latestMessage: {
			contentText: "Updating form.tsx and validation tests",
			deliveryMode: "follow-up",
			deliveryStatus: "sent",
			direction: "outbound",
			durableEntryId: null,
			id: "m-latest",
			kind: "webui",
			occurredAt: nowIso,
			parts: [{ text: "Updating form.tsx and validation tests", type: "text" }],
			platformMessageId: null,
			replyToMessageId: null,
			runId: null,
			segmentIndex: null,
			seq: 1,
			senderDisplayName: "",
			senderExternalId: "tsukaima",
			senderKind: "assistant",
			triggerClassification: "direct",
		},
		parentSessionId: null,
		repositoryRoot: "/repo/synthetic",
		tags: ["settings", "validation"],
		taskId: "task-coding-1",
		taskStatus: "in_progress",
		title: "Settings form validation",
		updatedAt: nowIso,
		workspaceKind: "coding",
	};
	const codingDetail = {
		proposals: [
			{
				changedFiles: ["apps/web/src/form.tsx", "apps/web/src/form.test.tsx"],
				id: "prop-1",
				requiresRestart: true,
				status: "pending_approval",
				title: "Add settings form validation",
			},
		],
		references: [],
		session: codingSession,
		targetBranch: "fix/settings-form",
		todos: [
			{
				content: "Inspect existing form structure",
				createdAt: nowIso,
				id: "t-1",
				sortOrder: 0,
				status: "completed",
				updatedAt: nowIso,
			},
			{
				content: "Add range validation",
				createdAt: nowIso,
				id: "t-2",
				sortOrder: 1,
				status: "in_progress",
				updatedAt: nowIso,
			},
		],
		workspace: codingSummary,
	};

	const sandboxSession = {
		...codingSession,
		chat: { ...codingSession.chat, id: "chat-ws-sandbox", title: "Sandbox analysis" },
		id: "ws-sandbox-1",
		title: "Sandbox analysis",
	};
	const sandboxSummary = {
		...codingSummary,
		baseRef: "",
		chatObjectId: "chat-ws-sandbox",
		goal: "Parse CSV in sandbox",
		id: "ws-sandbox-1",
		repositoryRoot: "",
		tags: ["csv"],
		taskId: "task-sandbox-1",
		taskStatus: "completed",
		title: "Sandbox analysis",
		workspaceKind: "sandbox",
	};
	const sandboxDetail = {
		proposals: [],
		references: [],
		session: sandboxSession,
		todos: [],
		workspace: sandboxSummary,
	};

	const maintenanceSession = {
		...codingSession,
		chat: { ...codingSession.chat, id: "chat-ws-maint", title: "Nightly hygiene" },
		id: "ws-maint-1",
		title: "Nightly hygiene",
	};
	const maintenanceSummary = {
		...codingSummary,
		baseRef: "",
		chatObjectId: "chat-ws-maint",
		goal: "Clean expired media",
		id: "ws-maint-1",
		repositoryRoot: "",
		tags: ["hygiene"],
		taskId: "task-maint-1",
		taskStatus: "awaiting_approval",
		title: "Nightly hygiene",
		workspaceKind: "maintenance",
	};
	const maintenanceDetail = {
		proposals: [],
		references: [],
		session: maintenanceSession,
		todos: [],
		workspace: maintenanceSummary,
	};

	const sampleDiff = [
		"diff --git a/apps/web/src/form.tsx b/apps/web/src/form.tsx",
		"--- a/apps/web/src/form.tsx",
		"+++ b/apps/web/src/form.tsx",
		"@@ -41,4 +41,5 @@",
		" interface FieldProps {",
		"-  value: string;",
		"+  value: string | undefined;",
		"+  rule?: ValidationRule;",
		"   onChange(next: string): void;",
		" }",
	].join("\n");

	const messagesPage = {
		hasMore: false,
		messages: [
			{
				contentText: "Add required and range validation to the settings form, plus unit tests.",
				deliveryMode: "follow-up",
				deliveryStatus: "sent",
				direction: "inbound",
				durableEntryId: null,
				id: "m-user-1",
				kind: "webui",
				occurredAt: new Date(Date.parse(nowIso) - 120_000).toISOString(),
				parts: [
					{
						text: "Add required and range validation to the settings form, plus unit tests.",
						type: "text",
					},
				],
				platformMessageId: null,
				replyToMessageId: null,
				runId: null,
				segmentIndex: null,
				seq: 1,
				senderDisplayName: "Admin",
				senderExternalId: "webui-admin",
				senderKind: "user",
				triggerClassification: "direct",
			},
			{
				contentText: "Inspecting the existing form component, then updating validation and tests.",
				deliveryMode: "follow-up",
				deliveryStatus: "sent",
				direction: "outbound",
				durableEntryId: null,
				id: "m-asst-1",
				kind: "webui",
				occurredAt: new Date(Date.parse(nowIso) - 60_000).toISOString(),
				parts: [
					{
						text: "Inspecting the existing form component, then updating validation and tests.",
						type: "text",
					},
				],
				platformMessageId: null,
				replyToMessageId: null,
				runId: "run-1",
				segmentIndex: 0,
				seq: 2,
				senderDisplayName: "Tsukaima",
				senderExternalId: "tsukaima",
				senderKind: "assistant",
				triggerClassification: "direct",
			},
		],
		nextCursor: null,
		runSegments: [
			{
				durationMs: 49_000,
				id: "seg-1",
				roundCount: 1,
				rounds: [
					{
						durationMs: 49_000,
						roundIndex: 0,
						toolCalls: [
							{
								argumentsText: '{"path":"apps/web/src/form.tsx"}',
								isError: false,
								output: sampleDiff,
								toolName: "edit_file",
							},
							{
								argumentsText: '{"cmd":"bun test apps/web/src/form.test.tsx"}',
								isError: true,
								output: "Range check: empty value should stay undefined",
								toolName: "run_command",
							},
						],
					},
				],
				roundsLoaded: true,
				runId: "run-1",
				segmentIndex: 0,
				seq: 2,
				status: "completed",
				stepCount: 2,
				triggerKind: "initial",
				triggerMessageId: "m-user-1",
			},
		],
	};

	const contextStats = {
		autocompact: {
			backgroundTokens: 16_000,
			bufferTokens: 8_000,
			enabled: true,
			keepRecentTokens: 12_000,
		},
		baseline: null,
		baselineSummary: null,
		categories: {
			memoriesTokens: 2_000,
			messagesTokens: 18_000,
			otherSystemTokens: 2_500,
			personaTokens: 3_000,
			policyTokens: 1_500,
			toolsTokens: 12_000,
			turnContextTokens: 1_000,
		},
		compacted: false,
		contextWindow: 128_000,
		deferredToolsTokens: 0,
		freeSpaceTokens: 88_000,
		measuredUsageTokens: 40_000,
		memories: { enabled: true, items: [], recentCount: 0, warmTopics: [] },
		messageCount: 2,
		model: { modelId: "coding-model", providerId: "provider" },
		personaName: null,
		sections: [],
		tokenSource: "estimated",
		tools: [],
		usedPercent: 31,
		usedTokens: 40_000,
	};

	return {
		codingDetail,
		codingSession,
		codingSummary,
		contextStats,
		maintenanceDetail,
		maintenanceSession,
		maintenanceSummary,
		messagesPage,
		nowIso,
		sandboxDetail,
		sandboxSession,
		sandboxSummary,
	};
}
