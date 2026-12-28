import { expect, test } from "@playwright/test";
import { openAuthenticatedPage } from "./helpers.ts";
import {
	hasHorizontalOverflow,
	makeChats,
	makeGoal,
	makeSchedule,
	makeTask,
	maybeShot,
	rpcOk,
	setLocale,
	setTheme,
} from "./tasks-fixtures.ts";

test.describe("Review 8 fixes (P-TK-21, P-TK-22)", () => {
	test("verifies Now rows, goal Markdown/events/recovery/no-stage, phone composer, schedules list & form placeholder", async ({
		page,
	}) => {
		const nowIso = new Date().toISOString();
		const nowMs = Date.now();
		const laterIso = new Date(nowMs + 2 * 3_600_000).toISOString();
		const goal = makeGoal(nowIso, {
			failureReason: "**登录失败**：请先在 `tablet-1` 上完成确认 [查看说明](https://example.com)",
			id: "goal-r8",
			stage: "internal_stage_xyz",
			status: "needs_attention",
			summary: "### 当前进展\n- 已打开应用\n- **等待确认** 登录弹窗\n\n参见 `auth_prompt`",
			title: "每日签到巡检",
			checkpoint: {
				recovery: {
					attempts: 2,
					lastClassification: "recoverable_transient",
					lastReason: "网络连接 **暂时中断**",
					nextResumeAtMs: nowMs + 15 * 60_000,
					pending: true,
				},
				sideEffectPending: false,
			},
		});
		const schedule = makeSchedule(nowIso, {
			id: "sch-r8",
			nextRunAt: laterIso,
			targetSessionTitle: "周末露营群",
			title: "早间天气播报",
		});

		await page.route("**/rpc/admin/chats/list", (route) => rpcOk(route, makeChats(nowIso)));
		await page.route("**/rpc/admin/tasks/list", (route) =>
			rpcOk(route, { linkedAgents: [], tasks: [makeTask("tsk_r8", "running", nowMs)] }),
		);
		await page.route("**/rpc/admin/schedules/list", (route) =>
			rpcOk(route, { schedules: [schedule] }),
		);
		await page.route("**/rpc/admin/sessions/search", (route) =>
			rpcOk(route, [{ id: "sess-camp", kind: "group", title: "周末露营群" }]),
		);
		await page.route("**/rpc/admin/goals/list", (route) => rpcOk(route, [goal]));
		await page.route("**/rpc/admin/goals/get", (route) => rpcOk(route, goal));
		await page.route("**/rpc/admin/goals/events", (route) =>
			rpcOk(route, [
				{
					actorId: null,
					actorKind: "system",
					createdAt: nowIso,
					eventType: "created",
					goalId: goal.id,
					id: "ge-r8-1",
					idempotencyKey: null,
					payload: {},
					seq: 1,
				},
				{
					actorId: null,
					actorKind: "system",
					createdAt: nowIso,
					eventType: "started",
					goalId: goal.id,
					id: "ge-r8-2",
					idempotencyKey: null,
					payload: {},
					seq: 2,
				},
				{
					actorId: null,
					actorKind: "system",
					createdAt: nowIso,
					eventType: "internal_custom_event",
					goalId: goal.id,
					id: "ge-r8-3",
					idempotencyKey: null,
					payload: {},
					seq: 3,
				},
			]),
		);
		await page.route("**/rpc/admin/modelRouting/get", (route) => rpcOk(route, { roles: [] }));
		await page.route("**/rpc/admin/memory/list", (route) =>
			rpcOk(route, [
				{
					id: "mem-r8-1",
					summary:
						"**签到按钮** 位于第二屏底部，需要先向上滑动一段距离，如果出现 **更新提示弹窗** 则点击稍后提醒再继续执行签到流程。",
				},
			]),
		);

		// Wide: Now
		await page.setViewportSize({ width: 1440, height: 900 });
		await openAuthenticatedPage(page, "/tasks");
		await setLocale(page, "zh-cn");
		await setTheme(page, "light");
		await page.reload();
		await expect(page.getByText("每日签到巡检")).toBeVisible();
		await expect(page.getByText(/登录失败：请先在 tablet-1 上完成确认/)).toBeVisible();
		await expect(page.getByText("internal_stage_xyz")).toHaveCount(0);
		await expect(page.getByText("周末露营群，每天 08:00")).toBeVisible();
		await maybeShot(page, "review8-now-wide-1440.png");

		// Wide: Goal detail (P-TK-21, P-TK-22)
		await page.goto(new URL("/tasks/goals/goal-r8", page.url()).toString());
		await expect(page.getByRole("heading", { name: "每日签到巡检" })).toBeVisible();
		await expect(page.getByText("internal_stage_xyz")).toHaveCount(0);
		await expect(page.getByText("已创建")).toBeVisible();
		await expect(page.getByText("已开始")).toBeVisible();
		await expect(page.getByText("internal_custom_event")).toHaveCount(0);
		// P-TK-21: exactly one auto-recovery fact row, plus Next retry & Last reason.
		await expect(page.getByText("自动恢复")).toHaveCount(1);
		await expect(page.getByText("已用 2 次，最多 3 次")).toBeVisible();
		await expect(page.getByText("下次重试")).toBeVisible();
		await expect(page.getByText("最近原因")).toBeVisible();
		await expect(page.getByText("网络连接 暂时中断")).toBeVisible();
		// Markdown rendered in detail summary.
		await expect(page.locator("strong", { hasText: "等待确认" })).toBeVisible();
		await maybeShot(page, "review8-goal-detail-wide-1440.png");

		// Wide: Schedules list + blank form placeholder
		await page.goto(new URL("/tasks/schedules", page.url()).toString());
		await expect(page.getByRole("main").getByText("早间天气播报")).toBeVisible();
		await expect(page.getByRole("main").getByText("周末露营群，每天 08:00")).toBeVisible();
		await maybeShot(page, "review8-schedules-list-1440.png");

		await page.goto(new URL("/tasks/schedules?create=true", page.url()).toString());
		await expect(page.getByText("选择一个对话")).toBeVisible();
		await maybeShot(page, "review8-schedule-form-1440.png");

		// Compact (390 px): Now + Goal detail composer layout
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto(new URL("/tasks", page.url()).toString());
		await expect(
			page.getByRole("main").getByText(/登录失败：请先在 tablet-1 上完成确认/),
		).toBeVisible();
		await expect(page.getByText("internal_stage_xyz")).toHaveCount(0);
		await maybeShot(page, "review8-now-mobile-390.png");

		await page.goto(new URL("/tasks/goals/goal-r8", page.url()).toString());
		await expect(page.getByRole("heading", { name: "每日签到巡检" })).toBeVisible();
		expect(await hasHorizontalOverflow(page)).toBe(false);
		const sendButton = page.getByRole("button", { name: "发送" });
		const composerInput = page.getByRole("textbox", { name: /提醒它一句/ });
		const inputBox = await composerInput.boundingBox();
		const sendBox = await sendButton.boundingBox();
		expect(inputBox).not.toBeNull();
		expect(sendBox).not.toBeNull();
		// Input and Send stay on the same row.
		expect(Math.abs(inputBox!.y - sendBox!.y)).toBeLessThan(20);
		await maybeShot(page, "review8-goal-detail-mobile-390.png");
	});
});
