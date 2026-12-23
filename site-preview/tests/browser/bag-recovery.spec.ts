import { test, expect } from "./fixtures";

const hoodie = "/shop/insomniac-ss4500-black/";
const denied = () => {
  for (const name of ["localStorage", "sessionStorage"]) Object.defineProperty(window, name, {
    configurable: true, get() { throw new DOMException("Unavailable", "SecurityError"); },
  });
};

for (const viewport of [{width:320,height:568},{width:390,height:650}]) {
  test(`first-visit privacy choices do not cover Quick add or the bag card at ${viewport.width}px`, async ({page}) => {
    await page.setViewportSize(viewport);
    await page.goto(hoodie + "?size=XL");
    const banner = page.getByRole("complementary", {name:"Privacy choices"});
    await expect(banner).toBeVisible();
    await expect(banner.getByRole("button", {name:"Essential only"})).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("aha-cookie-choices-v1"))).toBeNull();
    const bar = page.getByRole("region", {name:"Quick add"});
    await bar.getByRole("button", {name:"Add XL to bag"}).click();
    const panel = page.getByRole("region", {name:"Added to your bag"});
    await expect(panel).toBeVisible();
    await panel.getByText("Keep shopping").click();
    await bar.getByRole("button", {name:"View bag"}).click();
    await expect(page).toHaveURL(/\/checkout\/$/);
    await expect(page.locator(".bag-line")).toHaveCount(1);
    await expect(page.getByRole("complementary", {name:"Privacy choices"})).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem("aha-cookie-choices-v1"))).toBeNull();
  });
}

test("bag recovery: preserve multiple sizes on a phone and restore only the selected quantities in another browser", async ({ page, context }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.addInitScript(denied);
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(hoodie + "?utm_source=instagram&fbclid=example");
  const ids: string[] = [];
  for (const size of ["M", "XL"]) {
    const choice = page.getByRole("radio", { name:size, exact:true });
    await choice.check(); ids.push(await choice.inputValue());
    await page.locator("[data-cart-quantity]").fill(size === "M" ? "2" : "1");
    await page.getByRole("button", { name:"Add to bag", exact:true }).click();
    const panel = page.getByRole("region", { name:"Added to your bag" });
    await expect(panel).toBeVisible();
    if (size === "M") await panel.getByText("Keep shopping").click();
  }
  await page.locator(".bag-panel-checkout").click();
  const dialog = page.getByRole("dialog", { name:"Save your bag" });
  await expect(dialog).toBeVisible();
  expect(new URL(page.url()).pathname).toBe(hoodie);
  await expect(dialog.getByRole("button", { name:"Try again" })).toBeFocused();
  await dialog.getByRole("button", {name:"Try again", exact:true}).click();
  await expect(dialog.getByRole("status")).toBeVisible();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
  const input = dialog.locator("#bag-link");
  const link = new URL(await input.inputValue());
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
    writeText: async (value: string) => { document.body.dataset.testCopy = value; },
  } }));
  await dialog.getByRole("button", {name:"Copy bag link"}).click();
  await expect(dialog.getByRole("button", {name:"Link copied"})).toBeVisible();
  expect(await page.evaluate(() => document.body.dataset.testCopy)).toBe(link.href);
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: null }));
  await dialog.getByRole("button", {name:"Link copied"}).click();
  await expect(input).toBeFocused();
  expect(await input.evaluate(el => (el as HTMLInputElement).selectionEnd)).toBe(link.href.length);
  expect(link.origin).toBe(new URL(page.url()).origin);
  expect(link.pathname).toBe("/checkout/");
  expect([...link.searchParams]).toEqual([["bag", ids[0] + ":2," + ids[1] + ":1"]]);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.locator("[data-cart-link]").first().click();
  await expect(dialog).toBeVisible();
  const other = await context.newPage();
  await other.goto(link.href);
  await expect(other.locator(".bag-line")).toHaveCount(2);
  await expect(other.locator("[data-cart-subtotal]")).toHaveText("$174.00");
  await expect(other).not.toHaveURL(/bag=|fbclid|utm_source/);
  await other.reload();
  expect(await other.evaluate(() => JSON.parse(localStorage.getItem("aha-cart-v2") || "[]"))).toEqual([
    {variationId:ids[0],quantity:2},{variationId:ids[1],quantity:1},
  ]);
  expect(errors).toEqual([]);
});

test("bag recovery: Buy now detects ignored writes and retries without adding a second unit", async ({ page }) => {
  await page.goto(hoodie);
  await page.getByRole("radio", { name:"L", exact:true }).check();
  const setter = await page.evaluateHandle(() => Storage.prototype.setItem);
  await page.evaluate(() => Object.defineProperty(Storage.prototype, "setItem", {configurable:true, writable:true, value: () => undefined}));
  await page.getByRole("button", { name:"Buy now", exact:true }).click();
  const dialog = page.getByRole("dialog", { name:"Save your bag" });
  await expect(dialog).toBeVisible();
  await page.evaluate(normal => { Storage.prototype.setItem = normal; }, setter);
  await dialog.getByRole("button", {name:"Try again", exact:true}).click();
  await expect(page).toHaveURL(/\/checkout\/$/);
  await expect(page.locator(".bag-line")).toHaveCount(1);
  await expect(page.locator("[data-cart-subtotal]")).toHaveText("$58.00");
  await expect(page.locator(".bag-line select")).toHaveValue("1");
});

test("bag recovery: denied storage on a direct Meta link stops before quoting or charging", async ({ page }) => {
  await page.addInitScript(denied);
  let requests = 0;
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route(/\/api\/checkout\/(?:quote|pay)$/, r => { requests++; return r.abort(); });
  await page.goto("/checkout/?products=R5UCZCGSJMR3Z4HJDVOD3ZIK%3A1&coupon=TEST&email=private");
  const dialog=page.getByRole("dialog", {name:"Save your bag"});
  await expect(dialog).toBeVisible();
  await expect(dialog.locator("#bag-link")).toHaveValue(/\/checkout\/\?bag=R5UCZCGSJMR3Z4HJDVOD3ZIK:1$/);
  await dialog.getByText("Go back").click();
  await page.getByRole("button", {name:"Confirm total", exact:true}).click();
  await expect(dialog).toBeVisible();
  expect(requests).toBe(0);
  expect(errors).toEqual([]);
});

test("bag recovery: a denied session store cannot interrupt an otherwise persistent checkout", async ({page}) => {
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.addInitScript(() => Object.defineProperty(window, "sessionStorage", { get(){ throw new DOMException("Unavailable","SecurityError"); }}));
  await page.goto("/checkout/?products=R5UCZCGSJMR3Z4HJDVOD3ZIK%3A1");
  await expect(page.locator(".bag-line")).toHaveCount(1);
  await page.getByRole("button", {name:"Confirm total",exact:true}).click();
  await expect(page.locator("[data-checkout-errors]")).toBeVisible();
  expect(errors).toEqual([]);
});

test("bag recovery: quick add offers the mixed bag, not just the last saved item", async ({page}) => {
  await page.setViewportSize({width:390,height:650});
  await page.addInitScript(() => {
    localStorage.setItem("aha-cart-v2", JSON.stringify([{variationId:"R5UCZCGSJMR3Z4HJDVOD3ZIK",quantity:2}]));
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "aha-cart-v2") throw new DOMException("No space", "QuotaExceededError");
      set.call(this, key, value);
    };
  });
  await page.goto(hoodie + "?size=XL");
  const second = await page.locator("[data-cart-variant]:checked").inputValue();
  const bar = page.getByRole("region", {name:"Quick add"});
  await bar.getByRole("button",{name:"Add XL to bag"}).click();
  await page.locator(".bag-panel").getByText("Keep shopping").click();
  await bar.getByRole("button",{name:"View bag"}).click();
  const dialog = page.getByRole("dialog", { name:"Save your bag" });
  await expect(dialog).toBeVisible();
  const backup = new URL(await dialog.locator("#bag-link").inputValue());
  expect(backup.searchParams.get("bag")).toBe("R5UCZCGSJMR3Z4HJDVOD3ZIK:2," + second + ":1");
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("aha-cart-v2") || "[]"))).toHaveLength(1);
});

test("bag recovery: never show a link that would silently drop a line", async ({page}) => {
  await page.goto(hoodie);
  await page.evaluate(() => {
    const ids = [...document.querySelectorAll<HTMLElement>("[data-cart-catalog]")].map(el=>el.dataset.id);
    const chosen = document.querySelector<HTMLInputElement>('[data-cart-variant][data-size="M"]')!.value;
    localStorage.setItem("aha-cart-v2", JSON.stringify(ids.filter(id=>id!==chosen).slice(0,20).map(variationId=>({variationId,quantity:1}))));
    Storage.prototype.setItem = () => { throw new DOMException("No space","QuotaExceededError"); };
  });
  await page.getByRole("radio", {name:"M",exact:true}).check();
  await page.getByRole("button", {name:"Buy now",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"Save your bag"});
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Copy bag link")).toBeHidden();
  await expect(dialog.locator("#bag-link")).toHaveValue("");
  await expect(page.locator("[data-cart-count]").first()).toHaveText("21");
});

for (const mode of ["disabled", "interrupted"] as const) {
  test.describe("bag loading " + mode, () => {
    test.use({javaScriptEnabled:mode !== "disabled"});
    test("show recovery text instead of dead controls or a false empty bag", async ({page}) => {
      let blocked = 0;
      if (mode === "interrupted") await page.route(/\/_astro\/cart\.[^/]+\.js$/, route => {
        blocked++;
        return route.abort();
      });
      await page.goto(hoodie);
      await expect(page.getByRole("button", {name:"Add to bag",exact:true})).toBeDisabled();
      await expect(page.getByRole("button", {name:"Buy now",exact:true})).toBeDisabled();
      await expect(page.locator("[data-cart-add-status]")).toContainText("enable JavaScript");
      await page.goto("/checkout/");
      if (mode === "interrupted") expect(blocked).toBeGreaterThanOrEqual(2);
      await expect(page.locator("[data-cart-lines]")).toContainText("reload this page");
      await expect(page.locator("[data-cart-empty]")).toBeHidden();
      await expect(page.locator("[data-cart-subtotal]")).toBeHidden();
    });
  });
}
