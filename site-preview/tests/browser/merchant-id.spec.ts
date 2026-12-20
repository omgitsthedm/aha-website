import { test, expect } from "./fixtures";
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
    const q = await page.evaluate(
      () =>
        (window as Window & { __ahaTrackingEvents?: { ga?: unknown[][] } })
          .__ahaTrackingEvents?.ga || [],
    );
    const config = q.find((x) => x[0] === "config")?.[2] as
      { page_location: string } | undefined;
    // Preview builds disable analytics even when the visitor consents.
    if (process.env.AHA_PRODUCTION_BUILD !== "approved" || mode === "no-analytics") {
      expect(config).toBeUndefined();
      return;
    }
    const params = new URL(config!.page_location).searchParams;
    expect(params.get("utm_campaign")).toBe("shopping");
    expect(params.has("email")).toBeFalsy();
    expect(params.get("srsltid")).toBe(mode === "allowed" ? id : null);
  });
