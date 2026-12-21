import { test, expect } from "./fixtures";

const production = process.env.AHA_PRODUCTION_BUILD === "approved";

for (const mode of [
  "allowed",
  "gpc",
  "opt-out",
  "no-analytics",
  "duplicate",
  "malformed",
])
  test(mode, async ({ page }) => {
    await page.addInitScript((m) => {
      if (m === "gpc")
        Object.defineProperty(navigator, "globalPrivacyControl", {
          get: () => true,
        });
      localStorage.setItem(
        "aha-cookie-choices-v1",
        JSON.stringify({
          analytics: m !== "no-analytics",
          marketing: m !== "opt-out",
          at: Date.now(),
        }),
      );
    }, mode);
    const id =
      mode === "duplicate"
        ? "abc&srsltid=def"
        : mode === "malformed"
          ? "foo%40example.com"
          : "Test_123-x";
    await page.goto(
      "/shop/insomniac-ss4500-black/?size=XS&utm_source=google&utm_campaign=shopping&email=example%40example.com&srsltid=" +
        id,
    );
    await expect(page.locator("[data-cart-variant]:checked")).toHaveAttribute(
      "data-size",
      "XS",
    );
    // Preview builds must stay silent even with consent. Verify the build
    // flag independently so a missing production tracker cannot pass.
    await expect(page.locator(".cookie-banner")).toHaveAttribute(
      "data-tracking-enabled",
      String(production),
    );
    const configs = await page.evaluate(() =>
      (window.__ahaTrackingEvents?.ga ?? []).filter((event) => event[0] === "config"),
    );
    if (!production || mode === "no-analytics") {
      expect(configs).toHaveLength(0);
      return;
    }
    expect(configs).toHaveLength(1);
    const config = configs[0]?.[2] as { page_location: string };
    expect(config).toMatchObject({ page_location: expect.any(String) });
    const params = new URL(config.page_location).searchParams;
    expect(params.get("utm_campaign")).toBe("shopping");
    expect(params.has("email")).toBeFalsy();
    expect(params.get("srsltid")).toBe(mode === "allowed" ? id : null);
  });
