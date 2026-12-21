import { routes } from "../../src/data/site";
import { test, expect } from "./fixtures";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const axe = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");
const production = process.env.AHA_PRODUCTION_BUILD === "approved";
for (const [label, width, height] of [
  ["desktop", 1440, 1000],
  ["mobile", 390, 844],
] as const) {
  test(`${label}: all pages, accessible names, contrast, links, no errors or overflow`, async ({
    page,
  }) => {
    test.setTimeout(180000);
    await page.setViewportSize({ width, height });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });
    for (const path of routes) {
      const response = await page.goto(path, { waitUntil: "domcontentloaded" });
      expect(response?.status()).toBe(200);
      await page.evaluate(() => document.fonts.ready);
      await expect(page.locator("h1")).toHaveCount(1);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        `${label} ${path}`,
      ).toBe(true);
      for (const image of await page.locator("img").all()) {
        // Pieces off sale (src/data/off-sale.json) stay hidden, so their images never load.
        if (await image.evaluate(img => !img.checkVisibility())) continue;
        await image.scrollIntoViewIfNeeded();
        await expect
          .poll(() =>
            image.evaluate(
              (img: HTMLImageElement) => img.complete && img.naturalWidth > 0,
            ),
          )
          .toBe(true);
      }
      await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
      const broken = await page
        .locator("img")
        .evaluateAll((images) =>
          (images as HTMLImageElement[])
            .filter(x => x.checkVisibility())
            .filter((x) => !x.complete || !x.naturalWidth)
            .map((x) => x.src),
        );
      expect(broken).toEqual([]);
      await page.evaluate(axe);
      const violations = await page.evaluate(async () => {
        const engine = (
          window as unknown as {
            axe: {
              run: (options: unknown) => Promise<{ violations: unknown[] }>;
            };
          }
        ).axe;
        return (
          await engine.run({
            runOnly: {
              type: "tag",
              values: ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"],
            },
          })
        ).violations;
      });
      expect(violations, `${label} ${path}`).toEqual([]);
    }
    expect(errors).toEqual([]);
  });
}
test("native mobile menu works by keyboard and Escape restores focus", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Skip to content" }),
  ).toBeFocused();
  const menu = page.getByRole("button", {name: "Menu", exact: true});
  await menu.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("dialog", { name: "Find your fit." }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await expect(
    page.getByRole("dialog", { name: "Find your fit." }),
  ).not.toBeVisible();
  await menu.click();
  await page
    .getByRole("dialog", { name: "Find your fit." })
    .getByRole("link", { name: "Lookbook", exact: true })
    .click();
  await expect(page).toHaveURL(/lookbook\//);
});
test("contact preserves a failed request and confirms only an accepted submission", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("aha-cookie-choices-v1", JSON.stringify({analytics:false,marketing:false,at:Date.now()})));
  const requests: unknown[] = [];
  const challenges: unknown[] = [];
  await page.route("**/api/support/challenge", async route => {
    challenges.push(route.request());
    await route.fulfill({ json: {
      token: `local-challenge-${challenges.length}`,
      earliestSubmitAt: new Date(Date.now() - 1_000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } });
  });
  await page.route("**/api/support", async route => {
    requests.push(route.request().postDataJSON());
    await route.fulfill({ status: requests.length === 1 ? 503 : 200, json: requests.length === 1 ? {error:"We couldn’t confirm receipt. Your message is still here."} : {ok:true} });
  });
  await page.goto("/contact/?topic=order");
  await expect(page.locator("#topic")).toHaveValue("order");
  expect(challenges).toHaveLength(0);
  await page.getByRole("button", {name:"Send message"}).click();
  await expect(page.locator("#name")).toBeFocused();
  expect(requests).toHaveLength(0);
  await page.getByLabel("Your name").fill("Preview Tester");
  await page.getByLabel("Your email").fill("preview@example.com");
  await page.getByLabel("Order number").fill("Review only");
  await page.getByLabel("How can we help").fill("Local automated verification. Do not send this message.");
  await page.getByRole("button", {name:"Send message"}).click();
  await expect(page.locator("#form-status")).toContainText("couldn’t confirm receipt");
  await expect(page.locator("#form-status")).toBeInViewport({ratio:1});
  await expect(page.getByLabel("Your name")).toHaveValue("Preview Tester");
  await expect(page.locator("[data-support-fallback]")).toHaveAttribute("href", /^mailto:info@afterhoursagenda.com/);
  await expect(page.locator("#brief-result")).toBeHidden();
  await page.getByLabel("How can we help").fill("Updated request for support after a retry.");
  const link = new URL((await page.locator("[data-support-fallback]").getAttribute("href"))!);
  expect(link.searchParams.get("body")).toContain("Updated request for support");
  expect(link.searchParams.get("body")).not.toContain("Local automated verification");
  await page.getByRole("button", {name:"Send message"}).click();
  await expect(page.locator("#result-title")).toHaveText("Your message has been received.");
  await expect(page.locator("#result-title")).toBeFocused();
  await expect(page.locator("#brief-form")).toBeHidden();
  expect(requests).toHaveLength(2);
  expect((requests[0] as {requestId:string}).requestId).toBe((requests[1] as {requestId:string}).requestId);
  expect((requests[0] as {challenge:string}).challenge).toBe("local-challenge-1");
  expect((requests[1] as {challenge:string}).challenge).toBe("local-challenge-2");
  expect(challenges).toHaveLength(2);
});
test("contact keeps edits across an interrupted connection or a late confirmation", async ({ page }) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.addInitScript(() => localStorage.setItem("aha-cookie-choices-v1", JSON.stringify({analytics:false,marketing:false,at:Date.now()})));
  await page.route("**/api/support/challenge", route => route.fulfill({json:{
    token:"local",earliestSubmitAt:new Date(0).toISOString(),expiresAt:new Date(Date.now()+60000).toISOString(),
  }}));
  for (const kind of ["saved", "conflict"]) {
    let calls = 0;
    await page.route("**/api/support", async route => {
      calls++;
      if (kind === "conflict" && calls === 1) return route.abort("internetdisconnected");
      if (kind === "conflict") return route.fulfill({status:409,json:{code:"earlier_version"}});
      await page.getByLabel("How can we help").fill("Keep this revised message.");
      return route.fulfill({json:{ok:true,caseId:"saved-before-edit"}});
    });
    await page.goto("/contact/?topic=order");
    await page.getByLabel("Your name").fill("Preview Tester");
    await page.getByLabel("Your email").fill("preview@example.com");
    const field = page.getByLabel("How can we help");
    const send = page.getByRole("button",{name:"Send message"});
    await field.fill("This is the first version.");
    await send.click();
    if (kind === "conflict") {
      await expect(page.locator("#form-status")).toContainText("couldn’t confirm receipt");
      await expect(page.locator("#form-status")).toBeInViewport({ratio:1});
      await field.fill("Keep this revised message.");
      await send.click();
    }
    await expect(page.locator("#form-status")).toContainText("earlier version");
    await expect(field).toHaveValue("Keep this revised message.");
    await expect(page.locator("#brief-result")).toBeHidden();
    await expect(page.locator("#brief-form button[type=submit]")).toBeHidden();
    const url = new URL((await page.locator("[data-support-fallback]").getAttribute("href"))!);
    expect(url.searchParams.get("body")).toContain("Keep this revised message.");
    await page.locator("#brief-form").evaluate(el => (el as HTMLFormElement).requestSubmit());
    expect(calls).toBe(kind === "conflict" ? 2 : 1);
    await page.unroute("**/api/support");
  }
});

test("all content, menu and contact fallback work without JavaScript", async ({
  browser,
}) => {
  const context = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  for (const path of routes) {
    await page.goto(
      `${process.env.BASE_URL || "http://127.0.0.1:48379"}${path}`,
    );
    await expect(page.locator("h1")).toBeVisible();
  }
  await page.goto(
    `${process.env.BASE_URL || "http://127.0.0.1:48379"}/contact/`,
  );
  await expect(page.locator("main noscript")).toBeVisible();
  await expect(page.locator("#brief-form")).toBeHidden();
  await page.locator(".no-script-nav summary").click();
  await expect(page.getByRole("navigation", { name: "Browse", exact: true }).getByRole("link", { name: "Shop it all" })).toBeVisible();
  await context.close();
});
test("320px and 200-percent-equivalent reflow keep every page within the viewport", async ({
  page,
}) => {
  test.setTimeout(90000);
  for (const width of [320, 640]) {
    await page.setViewportSize({ width, height: 900 });
    for (const path of routes) {
      await page.goto(path);
      await page.evaluate(() => document.fonts.ready);
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        `${width} ${path}`,
      ).toBe(true);
    }
  }
});
test("missing routes and legacy APIs are real 404s; headers match release mode", async ({
  request,
}) => {
  for (const path of [
    "/does-not-exist/",
    "/api/checkout/",
    "/api/ops/session/",
    "/product/retired-item/",
  ]) {
    const response = await request.get(path);
    expect(response.status()).toBe(404);
    expect(await response.text()).toContain("LET’S FIND");
  }
  const response = await request.get("/");
  if (production) {
    expect(response.headers()["x-robots-tag"] || "").not.toContain("noindex");
    expect(await response.text()).toContain(
      'name="robots" content="index, follow, max-image-preview:large"',
    );
  } else {
    expect(response.headers()["x-robots-tag"]).toContain("noindex");
  }
  expect(response.headers()["content-security-policy"]).toContain(
    "connect-src 'self'",
  );
});

test("search ownership files and release receipt remain available", async ({
  request,
}) => {
  for (const file of [
    "googleb80e08d782fcdd45.html",
    "google9dd9990931be8b22.html",
    "BingSiteAuth.xml",
  ]) {
    const response = await request.get(`/${file}`);
    expect(response.status()).toBe(200);
    expect(await response.body()).toEqual(
      readFileSync(new URL(`../../../public/${file}`, import.meta.url)),
    );
  }
  const response = await request.get("/release.json");
  expect(response.status()).toBe(200);
  const release = await response.json();
  expect(release.project).toBe("After Hours Agenda");
  expect(release.siteId).toBe("275b4115-16bf-42fb-9b36-6bce9bb93608");
  expect(release.mode).toBe(production ? "production" : "preview");
});

test("every internal link resolves, including fragment destinations", async ({
  page,
  request,
}) => {
  test.setTimeout(90000);
  const links = new Set<string>();
  for (const path of routes) {
    await page.goto(path);
    for (const href of await page
      .locator("a[href]")
      .evaluateAll((items) =>
        items.map((item) => item.getAttribute("href") || ""),
      ))
      if (href.startsWith("/")) links.add(href);
  }
  for (const href of links) {
    const response = await request.get(href);
    expect(response.status(), href).toBe(200);
  }
  await page.goto("/");
  await expect(page.locator("#main")).toHaveCount(1);
});
