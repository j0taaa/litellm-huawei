import { expect, test, type Locator, type Page } from "@playwright/test";

const exampleKey = {
  token: "fixture-key-identifier",
  key_alias: "Build key",
  key_name: "sk-...build",
  team_id: "fixture-team-id",
  team_alias: "Build team"
};
const exampleModel = {
  model_name: "example-model",
  display_name: "Example display name",
  litellm_params: { model: "openrouter/example-model", custom_llm_provider: "openrouter", api_base: "https://example.test/v1" },
  model_info: { id: "fixture-model-id", max_input_tokens: 1_000_000, input_cost_per_token: 0.0000003 }
};

test.beforeEach(async ({ page }, testInfo) => {
  await page.setViewportSize(testInfo.project.name === "mobile" ? { width: 390, height: 844 } : { width: 1440, height: 900 });
  await page.route("**/api/config", route => route.fulfill({ json: {} }));
  await page.route("**/api/session", (route) => route.fulfill({ json: { userId: "fixture-admin", userRole: "proxy_admin" } }));
  await page.route("**/api/capabilities", (route) => route.fulfill({ json: { huaweiCallback: "active" } }));
  await page.route("**/api/teams", (route) => route.fulfill({ json: { teams: [{ team_id: exampleKey.team_id, team_alias: exampleKey.team_alias, rpm_limit: 31 }] } }));
  await page.route("**/api/models", (route) => route.fulfill({ json: { data: [exampleModel] } }));
  await page.route("**/api/prompt-policies", (route) => route.fulfill({ json: { policies: [] } }));
  await page.route("**/api/skills", (route) => route.fulfill({ json: { skills: [] } }));
  await page.route("**/api/search-tools", (route) => route.fulfill({ json: { search_tools: [] } }));
});

async function expectDialogFits(page: Page, dialog: Locator, action: Locator) {
  const viewport = page.viewportSize()!;
  const box = (await dialog.boundingBox())!;
  const button = (await action.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
  expect(button.y + button.height).toBeLessThanOrEqual(box.y + box.height);
  await expect.poll(() => dialog.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(0);
}

test("management table actions align and model identifiers fit at desktop and mobile widths", async ({ page }, testInfo) => {
  await page.route("**/api/keys?**", (route) => route.fulfill({ json: { keys: [exampleKey] } }));
  const modelName = "deepseek-v4.1-flash-1017";
  const displayName = "DeepSeek V4.1 Flash 1017";
  const upstream = `openai/${modelName}`;
  await page.route("**/api/models", (route) => route.fulfill({ json: { data: [{
    ...exampleModel, model_name: modelName, display_name: displayName,
    litellm_params: { model: upstream, custom_llm_provider: "openai" }
  }] } }));
  await page.route("**/api/prompt-policies", (route) => route.fulfill({ json: { policies: [{
    id: "policy", name: "Action policy", enabled: true, rules: [], assignments: []
  }] } }));
  await page.route("**/api/skills", (route) => route.fulfill({ json: { skills: [{
    id: "skill", name: "Action skill", enabled: true, assignments: []
  }] } }));
  await page.route("**/api/search-tools", (route) => route.fulfill({ json: { search_tools: [{
    search_tool_name: "Action search", search_tool_id: "search", search_tool_type: "tavily",
    litellm_params: { search_provider: "tavily" }
  }] } }));
  await page.route("**/api/search-tools/providers", (route) => route.fulfill({ json: { providers: [] } }));
  const widths = testInfo.project.name === "mobile" ? [390] : [1440, 1280];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    for (const route of ["/keys", "/models", "/teams", "/policies", "/skills", "/search-tools"]) {
      await page.goto(route);
      const cell = page.locator('td[data-label="Actions"]').first();
      const actions = cell.locator(".row-actions");
      await expect(actions, `${route} at ${width}px`).toBeVisible();
      const rightEdge = await actions.evaluate((element) => element.getBoundingClientRect().right);
      const cellEdge = await cell.evaluate((element) => element.getBoundingClientRect().right - parseFloat(getComputedStyle(element).paddingRight));
      expect(Math.abs(rightEdge - cellEdge), `${route} at ${width}px`).toBeLessThan(1);
      if (width > 920) {
        const heading = page.getByRole("columnheader", { name: "Actions" });
        const labelEdge = await heading.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return range.getBoundingClientRect().right;
        });
        expect(Math.abs(rightEdge - labelEdge), `${route} at ${width}px`).toBeLessThan(1);
      }
      if (route === "/models") {
        for (const identifier of [modelName, displayName, upstream]) {
          const text = page.getByTitle(identifier, { exact: true });
          await expect(text).toBeVisible();
          await expect(text).toHaveCSS("white-space", "nowrap");
          expect(await text.evaluate((element) => element.scrollWidth - element.clientWidth), `${identifier} at ${width}px`).toBeLessThanOrEqual(0);
        }
      }
    }
  }
});

test("key search resets the page, and canceling deactivation or deletion sends no write", async ({ page }) => {
  let writes = 0;
  await page.route("**/api/keys**", (route) => {
    const params = new URL(route.request().url()).searchParams;
    if (route.request().method() !== "GET") {
      writes++;
      return route.fulfill({ json: {} });
    }
    if (params.get("search") === "missing") {
      expect(params.get("page")).toBe("1");
      return route.fulfill({ json: { keys: [], total_count: 0, total_pages: 0 } });
    }
    const key = params.get("page") === "2" ? { ...exampleKey, key_alias: "Another key", expires: "2000-01-01T00:00:00Z" } : exampleKey;
    return route.fulfill({ json: { keys: [key], total_count: 26, total_pages: 2 } });
  });
  await page.goto("/keys");
  const row = page.getByRole("row", { name: /Build key/ });
  await expect(row.getByRole("cell", { name: "Build team" })).toBeVisible();
  const cancel = async (button: Locator, text: string) => {
    const handled = page.waitForEvent("dialog").then(async (dialog) => {
      expect(dialog.message()).toContain(text);
      await dialog.dismiss();
    });
    await button.click();
    await handled;
  };
  await cancel(row.getByRole("button", { name: "Deactivate key" }), "until you reactivate it");
  await cancel(row.getByRole("button", { name: "Delete key" }), "permanently revokes access");
  expect(writes).toBe(0);
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page.getByText("Page 2 of 2")).toBeVisible();
  await expect(page.getByRole("cell", { name: "Expired" })).toBeVisible();
  await page.getByRole("searchbox", { name: "Search keys" }).fill("missing");
  await expect(page.getByText("No keys match your search.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Next" })).toBeHidden();
});

test("key forms fit, restore focus on Escape, and show the generated value once", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const secret = "sk-example-fixture-key-for-layout-and-clipboard-testing-only";
  await page.route("**/api/keys**", (route) => {
    return route.fulfill({ json: route.request().method() === "POST" ? { key: secret } : { keys: [exampleKey], total_count: 1, total_pages: 1 } });
  });
  await page.goto("/keys");
  const create = page.getByRole("button", { name: "Create key" });
  await create.click();
  let dialog = page.getByRole("dialog", { name: "Create key" });
  await expect(dialog.getByLabel("Alias")).toBeFocused();
  await dialog.getByLabel("Restrict access by schedule").check();
  await dialog.getByLabel("Limit daily hours").check();
  await expectDialogFits(page, dialog, dialog.getByRole("button", { name: "Create key" }));
  await page.keyboard.press("Escape");
  await expect(create).toBeFocused();

  const clone = page.getByRole("button", { name: "Clone key" });
  await clone.click();
  dialog = page.getByRole("dialog", { name: "Clone key" });
  await expect(dialog.getByLabel("Alias")).toHaveValue("Build key copy");
  await dialog.getByRole("button", { name: "Clone key" }).click();
  const result = page.getByRole("dialog", { name: "Key created" });
  await expect(result.getByText("You can only view it once.", { exact: false })).toBeVisible();
  await expect(result.getByText(secret)).toBeVisible();
  const copy = result.getByRole("button", { name: "Copy key" });
  await expect(copy).toBeFocused();
  await copy.click();
  await expect(result.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(secret);
  await result.getByRole("button", { name: "Done" }).click();
  await expect(page.getByText(secret)).toBeHidden();
});

test("teams preserve saved rate and assignments and explain unavailable callback controls", async ({ page }) => {
  await page.route("**/api/capabilities", (route) => route.fulfill({ json: { huaweiCallback: "inactive" } }));
  let savedRate: number | undefined;
  await page.route(`**/api/teams/${exampleKey.team_id}`, (route) => {
    savedRate = route.request().postDataJSON().rpm_limit;
    return route.fulfill({ json: {} });
  });
  await page.goto("/teams");
  const edit = page.getByRole("button", { name: "Edit team" });
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "Edit team" });
  await expect(dialog.getByText("require an active Huawei callback", { exact: false })).toBeVisible();
  await expect(dialog.getByLabel("Set token quota")).toBeDisabled();
  expect(await dialog.getByLabel("Max TPS").evaluate((input: HTMLInputElement) => input.validity.valid)).toBe(true);
  const [searchCard, imageCard] = await dialog.locator(".callback-controls > fieldset").evaluateAll((cards) =>
    cards.map((card) => ({ x: card.getBoundingClientRect().x, y: card.getBoundingClientRect().y }))
  );
  if (page.viewportSize()!.width > 560) {
    expect(searchCard.y).toBe(imageCard.y);
    expect(searchCard.x).toBeLessThan(imageCard.x);
  } else {
    expect(searchCard.x).toBe(imageCard.x);
    expect(searchCard.y).toBeLessThan(imageCard.y);
  }
  const models = dialog.getByRole("group", { name: "Model access" });
  await models.getByRole("button", { name: "Select all" }).click();
  await expect(models.getByRole("checkbox", { name: exampleModel.model_name })).toBeChecked();
  await models.getByRole("button", { name: "Clear" }).click();
  await expect(models.getByRole("checkbox", { name: exampleModel.model_name })).not.toBeChecked();
  await expectDialogFits(page, dialog, dialog.getByRole("button", { name: "Save changes" }));
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(edit).toBeFocused();
  await edit.click();
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog).toBeHidden();
  expect(savedRate).toBe(31);
});

test("models format prices and limits and identify the OpenRouter preset", async ({ page }) => {
  await page.route("**/api/models/sync", (route) => route.fulfill({ json: { models: 4, created: 0, updated: 1, deleted: 2 } }));
  await page.goto("/models");
  const row = page.getByRole("row", { name: /example-model/ });
  await expect(row.getByRole("cell", { name: "$0.30" })).toBeVisible();
  await expect(row.getByText("1M", { exact: true })).toHaveAttribute("title", "1,000,000 tokens");
  await expect(row.getByText(exampleModel.display_name)).toBeVisible();
  expect((await row.getByText(exampleModel.display_name).boundingBox())!.x).toBe((await row.getByText(exampleModel.model_name, { exact: true }).boundingBox())!.x);
  const add = page.getByRole("button", { name: "Add OpenRouter" });
  await add.click();
  const dialog = page.getByRole("dialog", { name: "Add OpenRouter model" });
  await expect(dialog.getByLabel("LiteLLM provider")).toHaveValue("openrouter");
  await dialog.getByLabel("Use pricing ranges").check();
  await dialog.getByRole("button", { name: "Add input range" }).click();
  await expect(dialog.getByLabel("Input range 3 from tokens")).toHaveValue("1000001");
  await expect(dialog.getByLabel("Input range 3 to tokens")).toHaveValue("");
  await expectDialogFits(page, dialog, dialog.getByRole("button", { name: "Add OpenRouter model" }));
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(add).toBeFocused();
  page.once("dialog", (confirmation) => confirmation.accept());
  await page.getByRole("button", { name: "Sync catalog" }).click();
  await expect(page.getByRole("status")).toContainText("4 in catalog, 0 added, 1 updated, 2 removed.");
});

test("assignment data loads before edits can replace existing assignments", async ({ page }) => {
  const policy = { id: "fixture-policy", name: "Redact fixture IDs", assignments: [{ target_type: "key", target_id: exampleKey.token }] };
  let releasePolicies!: () => void;
  const awaitPolicies = new Promise<void>((resolve) => { releasePolicies = resolve; });
  await page.route("**/api/prompt-policies", async (route) => {
    await awaitPolicies;
    await route.fulfill({ json: { policies: [policy] } });
  });
  await page.route("**/api/keys?**", (route) => route.fulfill({ json: { keys: [exampleKey] } }));
  let savedPolicies: string[] | undefined;
  await page.route(`**/api/keys/${exampleKey.token}`, (route) => {
    savedPolicies = route.request().postDataJSON().prompt_policy_ids;
    return route.fulfill({ json: {} });
  });

  await page.goto("/keys");
  const edit = page.getByRole("button", { name: "Edit key" });
  try {
    await expect(edit).toBeDisabled();
  } finally {
    releasePolicies();
  }
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "Edit key" });
  await expect(dialog.getByRole("checkbox", { name: policy.name })).toBeChecked();
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog).toBeHidden();
  expect(savedPolicies).toEqual([policy.id]);
});

test("a second access window requires days and supports overnight hours", async ({ page }) => {
  await page.route("**/api/keys**", route => route.fulfill({ json: route.request().method() === "POST"
    ? { key: "sk-fixture" } : { keys: [], total_count: 0, total_pages: 1 } }));
  await page.goto("/keys");
  await page.getByRole("button", { name: "Create key" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Create key" });
  const save = dialog.getByRole("button", { name: "Create key" });
  await dialog.getByLabel("Alias").fill("Windows");
  await dialog.getByLabel("Restrict access by schedule").check();
  await dialog.getByRole("button", { name: "Add access window" }).click();
  await expect(save).toBeDisabled();
  const second = dialog.getByRole("group", { name: "Access window 2" });
  await second.getByLabel("Sat").check();
  await second.getByLabel("Start time").fill("21:00");
  await second.getByLabel("End time").fill("21:00");
  await expect(save).toBeDisabled();
  await second.getByLabel("End time").fill("05:00");
  await expectDialogFits(page, dialog, save);
  const sent = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/api/keys"));
  await save.click();
  expect((await sent).postDataJSON().metadata.huawei_time_access.rules).toEqual([
    { days: [1, 2, 3, 4, 5] }, { days: [6], start: "21:00", end: "05:00" }
  ]);
});

test("changing the output price preserves independent input boundaries", async ({ page }) => {
  const input = [{ start: 0, end: 99, tokenPriceUsdPerMillion: 1 }];
  const output = [{ start: 0, end: 19, tokenPriceUsdPerMillion: 2 }, { start: 20, end: 99, tokenPriceUsdPerMillion: 3 }];
  const model = { ...exampleModel, model_info: { ...exampleModel.model_info,
    huawei_maas: { id: "example", tiered_pricing: true, pricing: { input, output } } } };
  await page.route("**/api/models", route => route.fulfill({ json: { data: [model] } }));
  await page.route("**/api/models/fixture-model-id", route => route.fulfill({ json: {} }));
  await page.goto("/models");
  await page.getByRole("button", { name: "Edit model" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Edit model" });
  const save = dialog.getByRole("button", { name: "Save changes" });
  await expect(dialog.getByLabel("Output range 1 to tokens")).toHaveValue("19");
  await dialog.getByLabel("Output range 2 from tokens").fill("22");
  await save.click();
  await expect(dialog.getByRole("alert")).toContainText("must start at 20");
  await dialog.getByLabel("Output range 2 from tokens").fill("20");
  await dialog.getByLabel("Range 2 output USD per 1M").fill("4");
  const sent = page.waitForRequest(r => r.method() === "PATCH");
  await save.click();
  const saved = (await sent).postDataJSON().model_info;
  expect(saved.input_cost_per_token).toBe(exampleModel.model_info.input_cost_per_token);
  expect(saved.huawei_maas.pricing).toEqual({
    input, output: [output[0], { ...output[1], tokenPriceUsdPerMillion: 4 }]
  });
});
