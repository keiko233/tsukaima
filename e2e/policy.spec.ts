import { expect, test } from "@playwright/test";
import { createLocalChat, openAuthenticatedPage } from "./helpers.ts";

test.describe("conversation policy and approval state", () => {
	test("inspects, updates, and reloads an audited conversation policy revision", async ({
		page,
	}) => {
		await openAuthenticatedPage(page);
		const title = `E2E policy ${Date.now()}`;
		await createLocalChat(page, title);

		// The conversation policy lives in the session panel's Behaviour tab.
		const panel = page.getByRole("complementary", { name: "Session panel" });
		await panel.getByRole("tab", { name: "Behaviour" }).click();
		await panel.getByRole("button", { name: /When to speak/u }).click();

		const privateAccess = panel.getByRole("radiogroup", { name: "In direct chats" });
		await expect(privateAccess.getByRole("radio", { name: "Open" })).toBeChecked();
		await privateAccess.getByRole("radio", { name: "Allowlist only" }).click();
		await expect(privateAccess.getByRole("radio", { name: "Allowlist only" })).toBeChecked();
		await panel.getByLabel("Allowlist IDs").fill("e2e-approved-peer");
		await page.getByRole("button", { name: "Save", exact: true }).click();
		await expect(page.getByText("Policy saved")).toBeVisible();

		// The Related tab carries the WebUI's audit view for policy revisions.
		await panel.getByRole("tab", { name: "Related" }).click();
		await expect(panel.getByRole("heading", { name: "Policy history" })).toBeVisible();
		const historyRows = panel
			.getByRole("list")
			.getByRole("listitem")
			.filter({ hasText: /Version \d+/u });
		await expect(historyRows).toHaveCount(1);
		await expect(historyRows.filter({ hasText: "Active" })).toHaveCount(1);

		await page.reload();
		await expect(page.getByRole("heading", { name: title })).toBeVisible();
		const reloadedPanel = page.getByRole("complementary", { name: "Session panel" });
		await reloadedPanel.getByRole("tab", { name: "Behaviour" }).click();
		await reloadedPanel.getByRole("button", { name: /When to speak/u }).click();
		await expect(
			reloadedPanel
				.getByRole("radiogroup", { name: "In direct chats" })
				.getByRole("radio", { name: "Allowlist only" }),
		).toBeChecked();
		await expect(reloadedPanel.getByLabel("Allowlist IDs")).toHaveValue("e2e-approved-peer");
		// A second save must append a revision and keep exactly one active row.
		await reloadedPanel.getByLabel("Allowlist IDs").fill("e2e-approved-peer-2");
		await page.getByRole("button", { name: "Save", exact: true }).click();
		await expect(page.getByText("Policy saved")).toBeVisible();
		await reloadedPanel.getByRole("tab", { name: "Related" }).click();
		await expect(historyRows).toHaveCount(2);
		await expect(historyRows.filter({ hasText: "Version 2" })).toHaveCount(1);
		await expect(historyRows.filter({ hasText: "Active" })).toHaveCount(1);
	});

	test("marks modified behaviour row, counts it in banner, and resets to default (P-CH-24)", async ({
		page,
	}) => {
		await openAuthenticatedPage(page);
		const title = `E2E reset ${Date.now()}`;
		await createLocalChat(page, title);

		const panel = page.getByRole("complementary", { name: "Session panel" });
		await panel.getByRole("tab", { name: "Behaviour" }).click();

		const busySelect = panel.getByRole("combobox", { name: "Messages during a run" });
		await busySelect.click();
		await page.getByRole("option", { name: "Queue until the run ends" }).click();

		await expect(panel.getByText("This session overrides 1 settings")).toBeVisible();
		await expect(panel.getByText("Modified", { exact: true })).toBeVisible();
		await page.getByRole("button", { name: "Save", exact: true }).click();
		await expect(page.getByText("Policy saved").first()).toBeVisible();

		await panel.getByRole("button", { name: "Reset to default" }).first().click();
		await page.getByRole("button", { name: "Save", exact: true }).click();
		await expect(page.getByText("Policy saved").first()).toBeVisible();
		await expect(panel.getByText("This session overrides")).toHaveCount(0);
	});

	test("keeps unsaved behaviour draft when switching panel tabs (S1)", async ({ page }) => {
		await openAuthenticatedPage(page);
		const title = `E2E draft ${Date.now()}`;
		await createLocalChat(page, title);

		const panel = page.getByRole("complementary", { name: "Session panel" });
		await panel.getByRole("tab", { name: "Behaviour" }).click();
		const busySelect = panel.getByRole("combobox", { name: "Messages during a run" });
		await busySelect.click();
		await page.getByRole("option", { name: "Queue until the run ends" }).click();
		await expect(panel.getByText("This session overrides 1 settings")).toBeVisible();

		// Switch away to Overview and Related, then come back to Behaviour without saving.
		await panel.getByRole("tab", { name: "Overview" }).click();
		await panel.getByRole("tab", { name: "Related" }).click();
		await panel.getByRole("tab", { name: "Behaviour" }).click();

		await expect(panel.getByRole("combobox", { name: "Messages during a run" })).toHaveText(
			"Queue until the run ends",
		);
		await expect(panel.getByText("This session overrides 1 settings")).toBeVisible();
		await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();
	});
});
