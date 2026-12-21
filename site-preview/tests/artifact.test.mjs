import { answers, moved, routes } from "../src/data/site.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, stat } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { OFF_SALE, onSale } from "../server/catalog/off-sale.mjs";
import { config as productRoute } from "../netlify/functions/catalog-product.mjs";
const root = new URL("../dist/", import.meta.url);
const production = process.env.AHA_PRODUCTION_BUILD === "approved";
const origin = production
  ? "https://afterhoursagenda.com"
  : "https://lfnyc-audit-2026-10-09--afterhoursagenda.netlify.app";
test("every route has unique metadata, entity data and correct indexing mode", async () => {
  const titles = new Set();
  const descriptions = new Set();
  for (const route of routes) {
    const html = await readFile(
      new URL(`${route.slice(1)}index.html`, root),
      "utf8",
    );
    assert.equal((html.match(/<h1\b/g) || []).length, 1, route);
    if (production) {
      assert.match(
        html,
        /name="robots" content="index, follow, max-image-preview:large"/,
      );
      assert.ok(!html.includes("Website preview"), route);
      assert.ok(!html.includes("noindex"), route);
    } else {
      assert.match(html, /name="robots" content="noindex, noarchive"/);
      assert.ok(html.includes("Website preview"), route);
    }
    assert.match(html, /application\/ld\+json/);
    assert.match(html, /After Hours Agenda/);
    const title = html.match(/<title>(.*?)<\/title>/)?.[1];
    const description = html.match(/name="description" content="([^"]+)"/)?.[1];
    assert.ok(title && !titles.has(title), route);
    titles.add(title);
    assert.ok(description && !descriptions.has(description), route);
    descriptions.add(description);
    assert.ok(html.includes(`href="${origin}${route}"`), route);
    for (const match of html.matchAll(
      /(?:src|href)="(\/(?:_astro|images|fonts|brand)\/[^"?#]+)"/g,
    ))
      await stat(new URL(match[1].slice(1), root));
    assert.ok(
      !/squarecdn|data-netlify|Little Fight NYC|hello@littlefightnyc|Small crew|Heavy pull/.test(
        // The owner explicitly requested this credit; the client identity stays AHA.
        html.replace(/<a class="creator-credit" href="https:\/\/littlefightnyc\.com\/">[\s\S]*?<\/a>/g, ''),
      ),
      route,
    );
    assert.equal((html.match(/class="creator-credit"/g) || []).length, 1, route);
    assert.match(html, /created by <strong>Little Fight NYC<\/strong>/, route);
    assert.match(html, /src="\/brand\/little-fight-nyc-tugboat-orange.svg"/, route);
    assert.ok(!/<script[^>]+src="https:\/\/(?:www\.googletagmanager|connect\.facebook)/.test(html),'Tracking scripts must load dynamically so saved choices and Global Privacy Control govern them');
    assert.ok(html.includes(`data-tracking-enabled="${production}"`),route);
  }
});
test("executable inline scripts are covered by CSP without per-product JSON hashes", async () => {
  const { createHash } = await import("node:crypto");
  const headers = await readFile(new URL("_headers", root), "utf8");
  for (const route of [...routes, "/404.html"]) {
    const file = route.endsWith(".html")
      ? route.slice(1)
      : `${route.slice(1)}index.html`;
    const html = await readFile(new URL(file, root), "utf8");
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
      if (!match[2]) continue;
      const hash = createHash("sha256").update(match[2]).digest("base64");
      if (/\btype\s*=\s*(["'])application\/(?:ld\+)?json\1/i.test(match[1])) {
        assert.doesNotThrow(() => JSON.parse(match[2]), `${route}: valid embedded data`);
        assert.ok(!headers.includes(hash), `${route}: inert data must not expand script policy`);
      } else
        assert.ok(
          headers.includes(hash), `${route}: executable script must be authorized`,
        );
    }
  }
  assert.ok(headers.length < 6000, `Security headers must stay compact as the catalog grows (${headers.length} bytes)`);
  const scriptPolicy = headers.match(/script-src ([^;]+)/)?.[1] ?? "";
  assert.ok(!scriptPolicy.includes("unsafe-inline"));
  assert.match(headers, /style-src 'self' 'unsafe-inline'/, "Square requires its dynamic UI styles");
  assert.match(headers, /payment=\(self/, "Wallet payment requests must be permitted");
  assert.ok(!headers.includes("unsafe-eval"));
  assert.match(headers, /connect-src 'self'/);
  // Since GA4 was linked to Google Ads, gtag also sends each hit to www.google.com/g/collect.
  assert.equal(/connect-src [^;\n]*https:\/\/www\.google\.com\/g\/[ ;\n]/.test(headers), production);
  assert.match(headers, /form-action 'none'/);
  assert.equal(headers.includes("X-Robots-Tag: noindex"), !production);
});
test("sitemap, crawler policy and summary match the release mode", async () => {
  const sitemap = await readFile(new URL("sitemap.xml", root), "utf8");
  assert.equal((sitemap.match(/<url>/g) || []).length, routes.length);
  for (const path of routes)
    assert.ok(sitemap.includes(`${origin}${path}</loc>`));
  assert.match(
    await readFile(new URL("llms.txt", root), "utf8"),
    production
      ? /Official clothing storefront/
      : /review preview, not a production replacement/,
  );
  const robots = await readFile(new URL("robots.txt", root), "utf8");
  assert.ok(
    robots.includes(
      `User-agent: Google-Extended\n${production ? "Allow" : "Disallow"}: /`,
    ),
  );
  assert.ok(robots.includes("User-agent: GPTBot\nDisallow: /"));
  assert.ok(robots.includes("User-agent: ClaudeBot\nDisallow: /"));
});
test("the manifesto lives in The story and its old address redirects there", async () => {
  const about = await readFile(new URL("about/index.html", root), "utf8");
  assert.match(about, /id="manifesto"/);
  for (const tenet of ["Wear it your way.", "Check the fit.", "Look closer.", "Keep it in rotation."])
    assert.ok(about.includes(`<h3>${tenet}</h3>`), tenet);
  await assert.rejects(stat(new URL("manifesto/index.html", root)));
  const redirects = await readFile(new URL("_redirects", root), "utf8");
  for (const [from, to] of moved) {
    assert.ok(!routes.includes(from), from);
    for (const path of [from.replace(/\/$/, ""), from])
      assert.ok(redirects.includes(`${path} ${to} 301\n`), path);
  }
  // The moved-page rules join the Meta feed rewrites; they never replace them.
  assert.ok(redirects.includes("/feeds/meta /feeds/meta.xml 200\n/feeds/meta/ /feeds/meta.xml 200\n"));
});
test("fallback browser and home screen icons contain only the current brand files", async () => {
  const file = name => readFile(new URL(name, root));
  const icon = await file("brand/favicon-32.png");
  const apple = await file("brand/apple-touch-icon.png");
  const ico = await file("favicon.ico");
  assert.deepEqual([...ico.subarray(0, 8)], [0, 0, 1, 0, 1, 0, 32, 32]);
  assert.equal(ico.readUInt32LE(14), icon.length);
  assert.equal(ico.readUInt32LE(18), 22);
  assert.deepEqual(ico.subarray(22), icon);
  for (const offset of [16, 20]) {
    assert.equal(icon.readUInt32BE(offset), 32);
    assert.equal(apple.readUInt32BE(offset), 180);
  }
  assert.deepEqual(await file("favicon-32x32.png"), icon);
  for (const path of ["apple-touch-icon.png", "apple-touch-icon-precomposed.png"])
    assert.deepEqual(await file(path), apple);
});
test("old navigation paths go directly to current pages and never intercept products", async () => {
  const rules = (await readFile(new URL("_redirects", root), "utf8")).trim().split("\n");
  const sitemap = await readFile(new URL("sitemap.xml", root), "utf8");
  const all = JSON.parse(await readFile(new URL("../src/data/products.json", import.meta.url), "utf8"));
  const productUrls = new Set(all.map(item => `/shop/${item.slug}/`));
  const categories = [];
  const seen = new Set();
  for (const [from, to] of moved) {
    assert.match(from, /^\/(?:[a-z0-9-]+\/)+$/);
    assert.ok(!from.startsWith("/product/") && !productUrls.has(from), from);
    assert.ok(!sitemap.includes(`<loc>${origin}${from}</loc>`), from);
    const destination = new URL(to, origin);
    assert.equal(destination.origin, origin);
    assert.ok(routes.includes(destination.pathname), to);
    for (const path of [from.slice(0, -1), from]) {
      assert.ok(!seen.has(path), path);
      seen.add(path);
      assert.deepEqual(rules.filter(rule => rule.startsWith(path + " ")), [`${path} ${to} 301`]);
      if (/^\/shop\/[^/]+\/$/.test(from)) categories.push(path);
    }
  }
  assert.deepEqual([...productRoute.excludedPath].sort(), categories.sort());
  for (const section of ["shop", "men", "women"]) {
    assert.ok(rules.includes(`/${section}/t-shirts/ /shop/?type=tees 301`));
    assert.ok(rules.includes(`/${section}/hoodies-sweatshirts/ /shop/?q=sweatshirt 301`));
  }
});
test("each page has one sign-up form: Home's band, the Updates page or the footer", async () => {
  const forms = async (file) =>
    [...(await readFile(new URL(file, root), "utf8")).matchAll(/<form class="signup" data-signup data-source="([^"]+)"/g)].map((match) => match[1]);
  for (const route of routes) {
    const expected = route === "/" ? "home" : route === "/updates/" ? "updates" : route.split("/")[1];
    assert.deepEqual(await forms(`${route.slice(1)}index.html`), [expected], route);
  }
  for (const file of ["checkout/index.html", "order/index.html"])
    assert.deepEqual(await forms(file), [], file);
  assert.match(await readFile(new URL("index.html", root), "utf8"), /class="updates-band"[\s\S]*data-source="home"/);
});
test("FAQ answers stay short and point to the page that owns each topic", () => {
  for (const { q, a, href } of answers) {
    assert.ok(a.length <= 140, `${q} has a ${a.length}-character answer`);
    assert.ok(href.startsWith("https://") || routes.includes(href), q);
  }
});
test("the FAQ page marks up every question and answer", async () => {
  const page = await readFile(new URL("faq/index.html", root), "utf8");
  const graph = JSON.parse(page.match(/<script type="application\/ld\+json">(\{"@context":"https:\/\/schema.org","@graph"[\s\S]*?)<\/script>/)[1])["@graph"];
  const faq = graph.find((node) => node["@type"] === "FAQPage");
  assert.deepEqual(faq.mainEntity.map((item) => [item.name, item.acceptedAnswer.text]), answers.map((item) => [item.q, item.a]));
});
test("existing Google and Bing ownership files remain byte-identical", async () => {
  for (const file of [
    "googleb80e08d782fcdd45.html",
    "google9dd9990931be8b22.html",
    "BingSiteAuth.xml",
  ]) {
    assert.deepEqual(
      await readFile(new URL(file, root)),
      await readFile(new URL(`../../public/${file}`, import.meta.url)),
    );
  }
});
test("no server bundle, sensitive files or source maps enter the artifact", async () => {
  // Scripts only the private admin pages load don't count toward the storefront
  // budget, and neither do the scripts only the private order and account pages
  // load (they have their own cap): the 65 KB keeps the public pages fast.
  const adminOnly = new Set();
  const privateOnly = new Set();
  const referenced = async (file) => [...(await readFile(new URL(file, root), "utf8")).matchAll(/<script[^>]+src="\/_astro\/([^"]+\.js)"/g)].map((match) => match[1]);
  const adminPages = (await readdir(new URL("admin/", root), { recursive: true })).filter((file) => file.endsWith("index.html")).map((file) => `admin/${file}`);
  const customerPages = [...routes.map((route) => `${route.slice(1)}index.html`), "404.html", "checkout/index.html"];
  const customerScripts = new Set((await Promise.all(customerPages.map(referenced))).flat());
  for (const name of (await Promise.all(adminPages.map(referenced))).flat()) if (!customerScripts.has(name)) adminOnly.add(name);
  for (const name of (await Promise.all(["order/index.html", "account/index.html", "unsubscribe/index.html"].map(referenced))).flat()) if (!customerScripts.has(name)) privateOnly.add(name);
  assert.ok(adminOnly.size > 0, "the admin script is found");
  // The unsubscribe page's script is small enough that Astro inlines it (CSP-hashed).
  assert.ok(privateOnly.size >= 2, "the order and account page scripts are found");
  let jsBytes = 0;
  let adminBytes = 0;
  let privateBytes = 0;
  let workerVendorBytes = 0;
  let vitalsVendorBytes = 0;
  const workerFiles = new Set(['partytown-sandbox-sw.html', 'partytown-sw.js', 'partytown-atomics.js', 'partytown.js', 'partytown-media.js']);
  const walk = async (dir) => {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      assert.ok(
        !/^(\.env|node_modules|\.netlify|\.git|api|functions|database)/.test(
          item.name,
        ),
        item.name,
      );
      assert.ok(!/\.(map|ts|tsx|sql|md)$/.test(item.name), item.name);
      if (item.isDirectory()) await walk(new URL(`${item.name}/`, dir));
      else if (dir.pathname.endsWith('/~partytown/')) {
        assert.ok(workerFiles.has(item.name), `Unexpected worker vendor asset: ${item.name}`);
        const emitted = await readFile(new URL(item.name, dir));
        assert.deepEqual(emitted, await readFile(new URL(`../node_modules/@qwik.dev/partytown/lib/${item.name}`, import.meta.url)), 'Worker runtime must match the pinned dependency exactly');
        workerVendorBytes += emitted.length;
      } else if (item.name.endsWith(".js")) {
        const size = (await stat(new URL(item.name, dir))).size;
        if (adminOnly.has(item.name)) adminBytes += size;
        else if (privateOnly.has(item.name)) privateBytes += size;
        else if (/^web-vitals\.[^/]+\.js$/.test(item.name)) vitalsVendorBytes += size;
        else jsBytes += size;
      }
    }
  };
  await walk(root);
  // Approved audit adds support, safeguards and optional tools. Measure what a
  // page actually loads as well as the complete cacheable pool; the two are not
  // interchangeable. Vendor RUM is separately capped and sampled, never eager.
  assert.ok(jsBytes < 85000, `Complete first-party public module pool must stay under 85 KB; got ${jsBytes}`);
  assert.ok(vitalsVendorBytes > 0 && vitalsVendorBytes < 12000, `Sampled web-vitals runtime must stay under 12 KB; got ${vitalsVendorBytes}`);
  const modules = new Map(await Promise.all((await readdir(new URL("_astro/", root))).filter((name) => name.endsWith(".js")).map(async (name) => [name, await readFile(new URL(`_astro/${name}`, root), "utf8")])));
  const { brotliCompressSync } = await import("node:zlib");
  for (const page of customerPages) {
    const loaded = new Set();
    const visit = (name) => {
      if (loaded.has(name)) return;
      const source = modules.get(name);
      assert.ok(source !== undefined, `Missing script ${name}`);
      loaded.add(name);
      for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*)["']\.\/([^"']+\.js)["']/g)) visit(match[1]);
    };
    for (const entry of await referenced(page)) visit(entry);
    const html = await readFile(new URL(page, root), "utf8");
    if (html.includes("data-cart-form")) {
      const extras = [...modules.keys()].find((name) => name.startsWith("product-extras."));
      assert.ok(extras, "PDP enhancement module is present");
      visit(extras);
    }
    // The bag and payment form script loads at once on the checkout page, so it
    // counts there; product and shop pages never fetch it.
    if (html.includes("data-checkout-page")) {
      const checkoutModule = [...modules.keys()].find((name) => /^checkout\.[^.]+\.js$/.test(name));
      assert.ok(checkoutModule, "checkout page module is present");
      visit(checkoutModule);
    }
    const raw = [...loaded].reduce((sum, name) => sum + Buffer.byteLength(modules.get(name)), 0);
    const transferred = [...loaded].reduce((sum, name) => sum + brotliCompressSync(modules.get(name)).length, 0);
    assert.ok(raw < 65000, `${page} initial first-party JavaScript must remain under 65 KB; got ${raw}`);
    assert.ok(transferred < 24000, `${page} compressed initial JavaScript must remain under 24 KB; got ${transferred}`);
    assert.ok(![...loaded].some((name) => /^(web-vitals|product-fit|product-viewer)\./.test(name)), `${page} must not eagerly import optional tools or RUM`);
  }
  assert.ok(privateBytes < 12000, `The private order, account and unsubscribe page scripts must stay under 12 KB; got ${privateBytes}`);
  assert.ok(adminBytes < 40000, `The private admin script must stay under 40 KB; got ${adminBytes}`);
  assert.ok(workerVendorBytes > 0 && workerVendorBytes < 160000, `The complete deferred third-party worker runtime must stay under 160 KB; got ${workerVendorBytes}`);
});
test("production context is refused by default", () => {
  const result = spawnSync(process.execPath, ["scripts/guard-build.mjs"], {
    env: { ...process.env, CONTEXT: "production", AHA_PRODUCTION_BUILD: "" },
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr.toString(), /Production build refused/);
});

test("release digest covers every published file except its own receipt", async () => {
  const { createHash } = await import("node:crypto");
  const files = [];
  const walk = async (dir, prefix = "") => {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = prefix + item.name;
      if (item.isDirectory())
        await walk(new URL(`${item.name}/`, dir), `${path}/`);
      else if (path !== "release.json") {
        const buffer = await readFile(new URL(item.name, dir));
        files.push({
          path,
          bytes: buffer.length,
          sha256: createHash("sha256").update(buffer).digest("hex"),
        });
      }
    }
  };
  await walk(root);
  const release = JSON.parse(
    await readFile(new URL("release.json", root), "utf8"),
  );
  assert.equal(release.mode, production ? "production" : "preview");
  assert.equal(release.siteId, "275b4115-16bf-42fb-9b36-6bce9bb93608");
  assert.equal(
    release.artifactDigest,
    createHash("sha256")
      .update(
        JSON.stringify(files.sort((a, b) => a.path.localeCompare(b.path))),
      )
      .digest("hex"),
  );
});

test("products off sale leave the sitemap, llms.txt and feeds, and their pages are noindex and discontinued", async () => {
  const all = JSON.parse(await readFile(new URL("../src/data/products.json", import.meta.url), "utf8"));
  assert.ok(OFF_SALE.length && OFF_SALE.every((slug) => all.some((product) => product.slug === slug)), "every off-sale slug is a product");
  const sitemap = await readFile(new URL("sitemap.xml", root), "utf8");
  const llms = await readFile(new URL("llms.txt", root), "utf8");
  const feed = await readFile(new URL("feeds/google.xml", root), "utf8");
  for (const slug of OFF_SALE) {
    const product = all.find((entry) => entry.slug === slug);
    assert.ok(!sitemap.includes(`/shop/${slug}/`), `${slug} in sitemap`);
    assert.ok(!llms.includes(`${product.title}: $${product.price}, ${product.color}`), `${slug} in llms.txt`);
    assert.ok(!feed.includes(product.variants[0].id), `${slug} in feed`);
    const page = await readFile(new URL(`shop/${slug}/index.html`, root), "utf8");
    assert.match(page, /<meta name="robots" content="noindex, noarchive">/);
    assert.ok(page.includes('"availability":"https://schema.org/Discontinued"'));
    const cards = (await readFile(new URL("shop/index.html", root), "utf8")).match(/<article\b[^>]*>/g) ?? [];
    const retired = cards.find(card => card.includes(`data-off-sale="${slug}"`));
    assert.ok(retired, `${slug} must remain identifiable for restoring to sale`);
    assert.match(retired, /\bhidden(?:\s|>)/, `${slug} must remain hidden`);
  }
  for (const product of onSale(all)) assert.ok(sitemap.includes(`/shop/${product.slug}/`), product.slug);
  assert.doesNotMatch(sitemap, /<lastmod>/, "the static page list has no per-page modification dates");
  assert.match(JSON.parse(await readFile(new URL("release.json", root), "utf8")).reviewed, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(llms.includes("Updated ") && !llms.includes("Reviewed October 15"));
});
test("search and shopping crawlers are welcome; AI training crawlers are not", async () => {
  const robots = await readFile(new URL("robots.txt", root), "utf8");
  for (const bot of ["OAI-SearchBot", "ChatGPT-User", "Claude-SearchBot", "Claude-User", "PerplexityBot"]) assert.ok(robots.includes(`User-agent: ${bot}\nAllow: /`), bot);
  for (const bot of ["GPTBot", "ClaudeBot"]) assert.ok(robots.includes(`User-agent: ${bot}\nDisallow: /`), bot);
});
test("every product offer states delivery time and the 30-day free-return policy", async () => {
  const page = await readFile(new URL("shop/yikes-crewneck/index.html", root), "utf8");
  const schema = JSON.parse(page.match(/<script type="application\/ld\+json">(\{"@context":"https:\/\/schema.org","@type":"ProductGroup"[\s\S]*?)<\/script>/)[1]);
  const offer = schema.hasVariant[0].offers;
  assert.equal(offer.hasMerchantReturnPolicy.merchantReturnDays, 30);
  assert.equal(offer.hasMerchantReturnPolicy.returnFees, "https://schema.org/FreeReturn");
  const termsPage = await readFile(new URL("returns/index.html", root), "utf8");
  const organization = [...termsPage.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
    .flatMap(match => JSON.parse(match[1])["@graph"] ?? []).find(node => node["@type"] === "Organization");
  assert.deepEqual(organization.hasMerchantReturnPolicy, offer.hasMerchantReturnPolicy);
  assert.match(organization.hasMerchantReturnPolicy.description, /No return shipment/);
  assert.doesNotMatch(termsPage, /ReturnByMail|ReturnLabelDownloadAndPrint/);
  const delivery = JSON.parse(await readFile(new URL('../src/data/delivery.json', import.meta.url), 'utf8'));
  const {handlingTime, transitTime} = offer.shippingDetails.deliveryTime;
  assert.deepEqual([handlingTime.minValue, handlingTime.maxValue], delivery.productionBusinessDays);
  assert.deepEqual([transitTime.minValue, transitTime.maxValue], [
    delivery.domesticShippingBusinessDays[0], delivery.domesticShippingBusinessDays[1] + delivery.bufferBusinessDays,
  ]);
});
test("each merchant-listing variant includes the visible product description", async () => {
  const products = JSON.parse(await readFile(new URL("../src/data/products.json", import.meta.url), "utf8"));
  const descriptions = new Map();
  for (const product of products) {
    const page = await readFile(new URL(`shop/${product.slug}/index.html`, root), "utf8");
    const schema = [...page.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
      .map((match) => JSON.parse(match[1])).find((entry) => entry["@type"] === "ProductGroup");
    assert.ok(product.description.trim(), `${product.slug}: description must not be empty`);
    const local = schema.hasVariant.filter(variant => variant.offers);
    const peers = onSale(products).filter(other => other.slug !== product.slug &&
      other.collection === product.collection && other.blank === product.blank && other.typeLabel === product.typeLabel);
    const swatches = [...page.matchAll(/<a class="color-option" href="\/shop\/([^/]+)\/"/g)].map(match => match[1]);
    assert.deepEqual(swatches.sort(), peers.map(peer => peer.slug).sort(), product.slug);
    const linked = schema.hasVariant.filter(variant => !variant.offers);
    assert.deepEqual(linked.map(v => v.url).sort(), peers.flatMap(peer => peer.variants.map(v =>
      `${origin}/shop/${peer.slug}/?size=${encodeURIComponent(v.size)}`)).sort(), product.slug);
    assert.equal(schema.variesBy.includes("https://schema.org/color"), peers.length > 0, product.slug);
    assert.ok(schema.description?.trim(), `${product.slug}: missing product group description`);
    if (peers.length) {
      const prior = descriptions.get(schema.productGroupID);
      if (prior) assert.equal(schema.description, prior, `${product.slug}: inconsistent description across colors`);
      descriptions.set(schema.productGroupID, schema.description);
      assert.notEqual(schema.description, product.description, product.slug);
      assert.equal(schema.color, undefined, product.slug);
      assert.equal(schema.material, undefined, product.slug);
      for (const item of [product, ...peers]) {
        assert.ok(!schema.description.toLowerCase().includes(item.color.toLowerCase()), item.slug);
      }
      const facts = product.typeLabel === "Beanie"
        ? [product.blank, product.fit] : [`${product.weightOz} oz ${product.fabricType}`, product.fit];
      for (const fact of facts) {
        assert.ok(schema.description.includes(fact), `${product.slug}: missing shared fact`);
        assert.ok(page.includes(`<li>${fact}.`) || page.includes(`<li>Blank: ${fact}.`), `${product.slug}: not visible`);
      }
    } else {
      assert.equal(schema.description, product.description, product.slug);
    }
    assert.equal(local.length, product.variants.length, product.slug);
    for (const variant of local) {
      assert.equal(variant.material, product.composition, product.slug);

      assert.equal(variant.description, product.description, `${product.slug}: ${variant.size}`);
    }
  }
});
test("every product page names its blank and says where it's printed", async () => {
  const all = JSON.parse(await readFile(new URL("../src/data/products.json", import.meta.url), "utf8"));
  for (const product of all) assert.ok(product.blank, `${product.slug} has no blank`);
  const page = (slug) => readFile(new URL(`shop/${slug}/index.html`, root), "utf8");
  // Mighty Mick's designs are recorded as DTG (Apliiq placement 4546, service dtgprint).
  assert.ok((await page("mighty-micks-ss3000-navy")).includes("<li>Blank: Independent Trading Co. SS3000.</li><li>Printed to order in the United States, direct to garment (DTG).</li>"));
  // Without a recorded print method, the page doesn't guess one.
  assert.ok((await page("insomniac-ss4500-black")).includes("<li>Blank: Independent Trading Co. SS4500.</li><li>Printed to order in the United States.</li>"));
});
test("The story tells the founder's story and the schema names the founder", async () => {
  const page = await readFile(new URL("about/index.html", root), "utf8");
  assert.match(page, /id="founder"/);
  assert.ok(page.includes("David Marsh’s clothing label"));
  assert.ok(page.includes("<cite>Hit the Ground Running</cite>, 2013"));
  assert.ok(page.includes('"founder":{"@type":"Person","name":"David Marsh"}'));
});
