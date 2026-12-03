import { expect, test, type Page } from "@playwright/test";

const owner = { userId: "default_user_id", username: "gateway-owner", userRole: "proxy_admin" };
const policy = {
  id: "fixture-policy",
  name: "Email redaction",
  enabled: false,
  rules: [{ name: "Emails", action: "redact", pattern: "@example.com", enabled: true, flags: [], targets: ["input"] }],
  assignments: [{ target_type: "team", target_id: "team-fixture" }, { target_type: "key", target_id: "key-fixture" }]
};

async function mockOwner(page: Page) {
  await page.route("**/api/session", (route) => route.fulfill({ json: owner }));
  await page.route("**/api/capabilities", (route) => route.fulfill({ json: { huaweiCallback: "active" } }));
}

async function expectDialogFits(page: Page) {
  const dialog = page.getByRole("dialog");
  const box = await dialog.boundingBox();
  const viewport = page.viewportSize()!;
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
}

test.beforeEach(async ({ page, isMobile }) => {
  await page.setViewportSize(isMobile ? { width: 390, height: 844 } : { width: 1440, height: 900 });
});

test("sign-in and required password change show errors, pending states and recovery", async ({ page }) => {
  const forced = { ...owner, requiresPasswordChange: true };
  let loginAttempts = 0;
  let changeAttempts = 0;
  await page.route("**/api/session", (route) => route.fulfill({ status: 401, json: {} }));
  await page.route("**/api/login", async (route) => {
    loginAttempts++;
    if (loginAttempts === 1) await route.fulfill({ status: 401, json: { error: "Upstream credentials rejected" } });
    else if (loginAttempts === 2) await route.fulfill({ status: 429, json: {} });
    else await route.fulfill({ json: forced });
  });
  let releasePasswordRequest!: () => void;
  const passwordRequest = new Promise<void>((resolve) => { releasePasswordRequest = resolve; });
  await page.route("**/api/password/change", async (route) => {
    changeAttempts++;
    expect(route.request().postDataJSON()).toEqual({ current_password: "old-fixture-password", new_password: "new-fixture-password" });
    if (changeAttempts === 1) {
      await passwordRequest;
      await route.fulfill({ status: 400, json: { error: "Choose a different password" } });
    } else {
      await route.fulfill({ json: { ok: true } });
    }
  });

  await page.goto("/skills");
  await expect(page).toHaveTitle("Sign in · Huawei MaaS LiteLLM");
  const favicon = await page.locator('link[rel="icon"]').getAttribute("href");
  const icon = await page.request.get(favicon!);
  expect(icon.ok()).toBe(true);
  expect(icon.headers()["content-type"]).toContain("image/svg+xml");

  await page.getByLabel("Username").fill(owner.username);
  const password = page.getByLabel("Password", { exact: true });
  await password.fill("old-fixture-password");
  await page.getByRole("button", { name: "Show", exact: true }).click();
  await expect(password).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "Hide", exact: true }).click();
  await expect(password).toHaveAttribute("type", "password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toHaveText("The username or password is incorrect.");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toHaveText("Too many sign-in attempts. Wait a moment and try again.");
  await page.getByRole("button", { name: "Sign in" }).click();

  await expect(page).toHaveTitle("Change password · Huawei MaaS LiteLLM");
  await page.getByLabel("Current password", { exact: true }).fill("old-fixture-password");
  await page.getByLabel("New password", { exact: true }).fill("new-fixture-password");
  await page.getByRole("button", { name: "Change password" }).click();
  try {
    await expect(page.getByRole("button", { name: "Changing password" })).toBeDisabled();
    await expect(page.getByLabel("New password", { exact: true })).toHaveAttribute("readonly", "");
  } finally {
    releasePasswordRequest();
  }
  await expect(page.getByRole("alert")).toHaveText("Choose a different password");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByRole("status")).toHaveText("Password changed. Sign in with your new password.");
  await expect(page.getByLabel("Username")).toHaveValue(owner.username);
});

test("account identity and mobile navigation support focus and route changes", async ({ page }) => {
  await mockOwner(page);
  await page.route("**/api/prompt-policies", (route) => route.fulfill({ json: { policies: [] } }));
  await page.route("**/api/skills", (route) => route.fulfill({ json: { skills: [] } }));
  let logoutAttempts = 0;
  await page.route("**/api/logout", (route) => route.fulfill(++logoutAttempts === 1
    ? { status: 502, json: { error: "Sign-out failed. Try again." } }
    : { json: { ok: true } }));
  await page.goto("/policies");
  await expect(page.getByRole("heading", { name: "Policies", exact: true })).toBeVisible();
  const nav = page.getByRole("navigation", { name: "Main navigation" });
  const menu = page.locator(".menu-toggle");
  if (await menu.isVisible()) await menu.click();
  await expect(page.locator(".account-identity").getByText(owner.username)).toBeVisible();
  await expect(page.locator(".account-identity").getByText("Proxy admin")).toBeVisible();
  await expect(nav.getByRole("link", { name: "Policies" })).toHaveAttribute("aria-current", "page");
  if (await menu.isVisible()) {
    await nav.getByRole("link", { name: "Skills" }).focus();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(menu).toBeFocused();
    await menu.click();
  }
  await nav.getByRole("link", { name: "Skills" }).click();
  await expect(page.getByRole("main")).toBeFocused();
  await expect(page).toHaveTitle("Skills · Huawei MaaS LiteLLM");
  await expect(page.getByText("No skills yet")).toBeVisible();
  if (await menu.isVisible()) {
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await menu.click();
  }
  const logout = page.getByRole("button", { name: "Logout", exact: true });
  await logout.click();
  await expect(page.getByRole("alert")).toHaveText("Sign-out failed. Try again.");
  await logout.click();
  await expect(page).toHaveTitle("Sign in · Huawei MaaS LiteLLM");
});

test("policy rules, assignment labels, and delete confirmation handle keyboard and errors", async ({ page }) => {
  await mockOwner(page);
  let deletes = 0;
  await page.route("**/api/prompt-policies**", (route) => {
    if (route.request().method() === "DELETE") {
      deletes++;
      return route.fulfill(deletes === 1 ? { status: 500, json: { error: "Could not delete policy" } } : { status: 204 });
    }
    return route.fulfill({ json: { policies: deletes < 2 ? [policy] : [] } });
  });
  await page.route("**/api/teams", (route) => route.fulfill({ json: [{ team_id: "team-fixture", team_alias: "Safety team" }] }));
  await page.route("**/api/keys?**", (route) => route.fulfill({ json: { keys: [{ token: "key-fixture", key_alias: "Development key" }] } }));
  await page.goto("/policies");
  await expect(page.getByRole("cell", { name: "Disabled" })).toBeVisible();

  const edit = page.getByRole("button", { name: "Edit policy" });
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "Edit policy" });
  await expect(dialog.getByLabel("Name", { exact: true })).toBeFocused();
  await expect(dialog.getByLabel("Safety team")).toBeChecked();
  await expect(dialog.getByLabel("Development key")).toBeChecked();
  await expectDialogFits(page);

  await dialog.getByRole("button", { name: "Add rule" }).click();
  const secondRule = dialog.getByRole("group", { name: "Rule 2" });
  await expect(secondRule.getByLabel("Rule name")).toBeFocused();
  await secondRule.getByLabel("Action").selectOption("append");
  await expect(secondRule.getByLabel("Append text")).toBeVisible();
  await secondRule.getByLabel("Action").selectOption("block");
  await expect(secondRule.getByLabel("Append text")).toHaveCount(0);
  await secondRule.getByRole("button", { name: "Remove rule 2" }).click();
  await expect(secondRule).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(edit).toBeFocused();

  const deletePolicy = page.getByRole("button", { name: "Delete policy" });
  await deletePolicy.click();
  const confirm = page.getByRole("dialog", { name: "Delete policy?" });
  await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  expect(deletes).toBe(0);

  await deletePolicy.click();
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(confirm.getByRole("alert")).toHaveText("Could not delete policy");
  await confirm.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(page.getByText("No policies yet")).toBeVisible();
  expect(deletes).toBe(2);
});

test("skills show empty assignments and preserve edits while saving", async ({ page }) => {
  await mockOwner(page);
  let teamLoads = 0;
  let saveAttempts = 0;
  let releaseSave!: () => void;
  const save = new Promise<void>((resolve) => { releaseSave = resolve; });
  await page.route("**/api/skills", async (route) => {
    if (route.request().method() === "POST") {
      saveAttempts++;
      expect(route.request().postDataJSON()).toMatchObject({ name: "Formatting", instructions: "Return plain text.", assignments: [] });
      await save;
      await route.fulfill({ status: 400, json: { error: "A skill already uses this name" } });
    } else await route.fulfill({ json: { skills: [] } });
  });
  await page.route("**/api/teams", (route) => route.fulfill(++teamLoads === 1
    ? { status: 502, json: { error: "Teams unavailable" } }
    : { json: [] }));
  await page.route("**/api/keys?**", (route) => route.fulfill({ json: { keys: [] } }));
  await page.goto("/skills");
  const opener = page.getByRole("button", { name: "Create skill" });
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Create skill" });
  await expect(dialog.getByText("No keys available.")).toBeVisible();
  await dialog.getByLabel("Name", { exact: true }).fill("Formatting");
  await dialog.getByLabel("Instructions").fill("Return plain text.");
  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect(dialog.getByText("No teams available.")).toBeVisible();
  expect(saveAttempts).toBe(0);
  await expectDialogFits(page);
  await dialog.getByRole("button", { name: "Create skill" }).click();
  try {
    await expect(dialog.getByRole("button", { name: "Saving" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
  } finally {
    releaseSave();
  }
  await expect(dialog.getByRole("alert")).toHaveText("A skill already uses this name");
  await expect(dialog.getByLabel("Instructions")).toHaveValue("Return plain text.");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(opener).toBeFocused();
});

test("search providers recover after failure and connection results follow current settings", async ({ page }) => {
  await mockOwner(page);
  let providerLoads = 0;
  let releaseProviders!: () => void;
  const providers = new Promise<void>((resolve) => { releaseProviders = resolve; });
  await page.route("**/api/search-tools", (route) => route.fulfill({
    json: { search_tools: [{ search_tool_id: "legacy", search_tool_name: "legacy-search", has_api_key: true, litellm_params: { search_provider: "legacy" } }] }
  }));
  await page.route("**/api/search-tools/providers", async (route) => {
    if (++providerLoads === 1) {
      await providers;
      await route.fulfill({ status: 502, json: { error: "Providers unavailable" } });
    } else await route.fulfill({ json: { providers: [{ provider_name: "tavily", ui_friendly_name: "Tavily" }] } });
  });
  await page.route("**/api/search-tools/test-connection", (route) => route.fulfill({ json: { status: "success" } }));
  await page.goto("/search-tools");
  await page.getByRole("button", { name: "Create search tool" }).click();
  const dialog = page.getByRole("dialog", { name: "Create search tool" });
  const provider = dialog.getByLabel("Search provider");
  try {
    await expect(provider).toBeDisabled();
    await expect(provider.locator("option:checked")).toHaveText("Loading providers…");
    await expect(dialog.getByRole("button", { name: "Create search tool" })).toBeDisabled();
  } finally {
    releaseProviders();
  }
  await expect(dialog.getByRole("alert")).toContainText("Providers unavailable");
  await dialog.getByRole("button", { name: "Retry" }).click();
  await provider.selectOption({ label: "Tavily" });
  await expect(dialog.getByRole("button", { name: "Test connection" })).toBeDisabled();
  await dialog.getByLabel("API key").fill("fixture-key");
  await dialog.getByRole("button", { name: "Test connection" }).click();
  await expect(dialog.getByRole("status")).toContainText("Connection successful");
  await dialog.getByLabel("API base").fill("https://example.test/search");
  await expect(dialog.getByRole("status")).toHaveCount(0);
  await expectDialogFits(page);
  await dialog.getByRole("button", { name: "Cancel" }).click();

  await page.getByRole("button", { name: "Edit search tool" }).click();
  const edit = page.getByRole("dialog", { name: "Edit search tool" });
  await expect(edit.getByLabel("Search provider")).toHaveValue("legacy");
  await expect(edit.getByLabel("API key")).toHaveValue("");
  await expect(edit.getByLabel("API key")).toHaveAttribute("placeholder", "Enter a replacement key");
});
