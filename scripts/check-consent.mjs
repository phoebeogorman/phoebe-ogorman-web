#!/usr/bin/env node
/**
 * Browser test for the consent-gated analytics loader (src/components/Analytics.astro).
 *
 *   npm run build && npm run check:consent
 *
 * It serves the built `dist/` on 127.0.0.1, drives real Chromium, and
 * intercepts every request that leaves the machine. Nothing reaches Google:
 *   - gtag.js (googletagmanager.com) is answered by a STUB that this file
 *     generates, and can be held back, released or failed on demand, so a slow
 *     or failing download is reproduced without timers or a network.
 *   - Collection hits (google-analytics.com) are recorded and answered 204.
 *   - Any other non-local request is aborted and fails the run.
 *   - No form is submitted and no site data is written outside the throwaway
 *     browser contexts.
 *
 * WHAT THIS PROVES: how Analytics.astro behaves against a stand-in that
 * follows two documented gtag.js assumptions (it processes the dataLayer it
 * finds when it runs, and it honours `window['ga-disable-<ID>']` when it
 * sends). The stub also has a "pessimistic" mode that ignores the disable
 * flag, so the revoke-before-load guarantees are shown NOT to depend on it.
 * WHAT IT DOES NOT PROVE: anything about the real gtag.js, Google's servers,
 * cookies the real script would set, or what Google does with a request that
 * was already sent. See docs/consent-analytics-loading.md.
 *
 * Environment (all optional):
 *   CONSENT_DIST          directory to serve (default: ./dist)
 *   CHROMIUM_PATH         Chromium/Chrome executable (default: Playwright's own)
 *   PLAYWRIGHT_CORE_DIR   directory of an installed playwright-core / playwright
 *
 * Playwright is not a dependency of this project; install it anywhere and
 * point PLAYWRIGHT_CORE_DIR at it if it cannot be resolved from here.
 */
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { readFile, stat, readdir, mkdtemp, cp, appendFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
/* The expected measurement ID is read from the config source, not from the build. */
const MEASUREMENT_ID = /GA_MEASUREMENT_ID:\s*string\s*=\s*"([^"]+)"/.exec(
  await readFile(join(root, "src/config/analytics.ts"), "utf8"),
)?.[1];
if (!MEASUREMENT_ID) throw new Error("GA_MEASUREMENT_ID not found in src/config/analytics.ts");
const distDir = resolve(process.env.CONSENT_DIST || join(root, "dist"));

function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const tries = [];
  if (process.env.PLAYWRIGHT_CORE_DIR) tries.push(process.env.PLAYWRIGHT_CORE_DIR);
  tries.push("playwright-core", "playwright");
  for (const id of tries) {
    try {
      return require(id);
    } catch {
      /* try the next one */
    }
  }
  console.error(
    "Cannot load playwright-core. Install it somewhere and set PLAYWRIGHT_CORE_DIR to its directory.",
  );
  process.exit(2);
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".webp": "image/webp",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon",
};

async function serveDist() {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      let path = normalize(decodeURIComponent(url.pathname));
      let file = join(distDir, path);
      if (file !== distDir && !file.startsWith(distDir + sep)) throw new Error("outside");
      let info = await stat(file).catch(() => null);
      if (info?.isDirectory()) {
        file = join(file, "index.html");
        info = await stat(file).catch(() => null);
      }
      if (!info) {
        res.writeHead(404).end("not found");
        return;
      }
      res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream" });
      res.end(await readFile(file));
    } catch {
      res.writeHead(400).end("bad request");
    }
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

/* Parse each HTML file in an inert document. Unlike stripping script tags,
   inspecting resource attributes retains a static <script src=...>. */
async function htmlFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return htmlFiles(path);
    return entry.isFile() && path.endsWith(".html") ? [path] : [];
  }));
  return nested.flat();
}
async function staticGoogleResources(page, dir) {
  const found = [];
  for (const file of await htmlFiles(dir)) {
    const html = await readFile(file, "utf8");
    const resources = await page.evaluate((source) => {
      const doc = new DOMParser().parseFromString(source, "text/html");
      return Array.from(doc.querySelectorAll("[src], [href]"))
        .flatMap((element) => [element.getAttribute("src"), element.getAttribute("href")])
        .filter((value) => value && /(?:googletagmanager|google-analytics)\.com/i.test(value));
    }, html);
    if (resources.length) found.push({ file, resources });
  }
  return found;
}
/** Stand-in for gtag.js. See the header comment for what it does and does not model. */
function stubSource(id, { ignoreDisableFlag }) {
  return `(function () {
  var ID = ${JSON.stringify(id)};
  var IGNORE_FLAG = ${JSON.stringify(ignoreDisableFlag)};
  var seen = [];
  var configured = false;
  window.__stub = { executions: (window.__stub ? window.__stub.executions : 0) + 1, seenAtExecution: null, seen: seen };
  function copy(entry) { return Array.prototype.slice.call(entry); }
  function send(name) {
    fetch("https://www.google-analytics.com/g/collect?tid=" + ID + "&en=" + name, { mode: "no-cors", keepalive: true }).catch(function () {});
  }
  function processEntry(entry) {
    var args = copy(entry);
    seen.push(args);
    var blocked = !IGNORE_FLAG && window["ga-disable-" + ID] === true;
    if (args[0] === "config") {
      configured = true;
      if (!blocked) send("page_view");
    } else if (args[0] === "event") {
      if (configured && !blocked) send(String(args[1]));
    }
  }
  window.dataLayer = window.dataLayer || [];
  var existing = window.dataLayer.slice();
  window.__stub.seenAtExecution = existing.map(copy);
  window.dataLayer.push = function () {
    for (var i = 0; i < arguments.length; i++) processEntry(arguments[i]);
    return window.dataLayer.length;
  };
  existing.forEach(processEntry);
})();`;
}

/** Controls what happens to each gtag.js request. */
class GoogleDouble {
  constructor() {
    this.mode = "hold"; /* hold | fail | pass */
    this.ignoreDisableFlag = false;
    this.requests = []; /* {url, id, route, settled} */
    this.hits = []; /* collection hits, from the network layer */
    this.foreign = []; /* any other non-local request (must stay empty) */
    this.waiters = [];
  }
  async install(context, origin) {
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.continue();
      if (url.hostname === "www.googletagmanager.com" && url.pathname === "/gtag/js") {
        const entry = { url: url.href, id: url.searchParams.get("id"), route, settled: null };
        this.requests.push(entry);
        this.waiters = this.waiters.filter((w) => (this.requests.length >= w.n ? (w.ok(), false) : true));
        if (this.mode === "fail") return this.fail(entry);
        if (this.mode === "pass") return this.release(entry);
        return; /* held: the page keeps waiting until release()/fail() */
      }
      if (url.hostname === "www.google-analytics.com" && url.pathname === "/g/collect") {
        this.hits.push({ id: url.searchParams.get("tid"), name: url.searchParams.get("en") });
        return route.fulfill({ status: 204, body: "" });
      }
      this.foreign.push(url.href);
      return route.abort("blockedbyclient");
    });
  }
  waitForRequests(n) {
    if (this.requests.length >= n) return Promise.resolve();
    return new Promise((ok) => this.waiters.push({ n, ok }));
  }
  async release(entry = this.requests[this.requests.length - 1]) {
    entry.settled = "released";
    await entry.route.fulfill({
      status: 200,
      contentType: "text/javascript",
      body: stubSource(entry.id, { ignoreDisableFlag: this.ignoreDisableFlag }),
    });
  }
  async fail(entry = this.requests[this.requests.length - 1]) {
    entry.settled = "failed";
    await entry.route.abort("failed");
  }
  hitNames() {
    return this.hits.map((h) => h.name);
  }
}

const results = [];
let currentName = "";
function check(condition, message, detail) {
  if (!condition) {
    const text = `${currentName}: ${message}${detail === undefined ? "" : ` (got ${JSON.stringify(detail)})`}`;
    throw new Error(text);
  }
}
function same(actual, expected, message) {
  check(JSON.stringify(actual) === JSON.stringify(expected), message, actual);
}

const settle = (page) =>
  page.evaluate(
    () => new Promise((ok) => setTimeout(() => setTimeout(() => requestAnimationFrame(() => ok()), 0), 0)),
  );
const isEnabled = (page) => page.evaluate(() => typeof window.gtag === "function");
const flagState = (page) =>
  page.evaluate(() => {
    const k = Object.keys(window).find((n) => n.startsWith("ga-disable-"));
    return k ? window[k] : undefined;
  });
const stored = (page) =>
  page.evaluate(() => {
    try {
      return localStorage.getItem("analytics-consent");
    } catch {
      return "<blocked>";
    }
  });
const stubInfo = (page) => page.evaluate(() => (window.__stub ? { executions: window.__stub.executions, seenAtExecution: window.__stub.seenAtExecution, seen: window.__stub.seen } : null));
const scriptTags = (page) => page.evaluate(() => document.querySelectorAll('script[src*="googletagmanager"]').length);
const bannerHidden = (page) => page.evaluate(() => document.querySelector("[data-consent-banner]").hidden);

async function openPage(context, origin, g, scripts = []) {
  const page = await context.newPage();
  for (const script of scripts) await page.addInitScript(script);
  page.errors = [];
  page.on("pageerror", (e) => page.errors.push(String(e)));
  await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
  await page.waitForSelector("[data-consent-banner]", { state: "attached" });
  return page;
}
const accept = (page) => page.locator('[data-consent-choice="granted"]').click();
const reject = (page) => page.locator('[data-consent-choice="denied"]').click();
const reopenSettings = async (page) => {
  await page.locator("[data-cookie-settings]").first().click();
};
const gtagCall = (page, ...args) => page.evaluate((a) => window.gtag && window.gtag(...a), args);

const INIT_BLOCK_STORAGE = `Object.defineProperty(window, "localStorage", { configurable: true, get() { throw new DOMException("blocked", "SecurityError"); } });`;
const INIT_NO_CHANNEL = `delete window.BroadcastChannel;`;

const tests = [];
function test(name, a, b) {
  const [options, fn] = typeof a === "function" ? [{}, a] : [a, b];
  tests.push({ name, fn, options });
}

/* ---------- baseline ---------- */

test("no consent: banner shown, no gtag.js request, no static gtag tag", async ({ context, origin, g }) => {
  const page = await openPage(context, origin, g);
  await settle(page);
  check(!(await bannerHidden(page)), "banner is visible without a stored choice");
  same(g.requests.length, 0, "no gtag.js request without consent");
  same(await scriptTags(page), 0, "no gtag.js script element");
  check(!(await isEnabled(page)), "window.gtag is not exposed");
  same(await staticGoogleResources(page, distDir), [], "no static Google resource element on any HTML page");
});

test("stored denied: nothing is ever requested", async ({ context, origin, g }) => {
  await context.addInitScript(() => localStorage.setItem("analytics-consent", "denied"));
  const page = await openPage(context, origin, g);
  await settle(page);
  same(g.requests.length, 0, "no gtag.js request");
  check(await bannerHidden(page), "banner stays hidden");
  same(await flagState(page), true, "disable flag set");
});

test("stored granted: one request, then js + config handed over once loaded", async ({ context, origin, g }) => {
  g.mode = "pass";
  await context.addInitScript(() => {
    localStorage.setItem("analytics-consent", "granted");
    document.cookie = "analytics-consent-revoked=0; path=/; max-age=31536000; SameSite=Lax";
  });
  const page = await openPage(context, origin, g);
  await g.waitForRequests(1);
  await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
  same(g.requests.length, 1, "exactly one gtag.js request");
  same((await stubInfo(page)).seenAtExecution, [], "dataLayer was empty when the script ran");
  same((await stubInfo(page)).seen.map((e) => e[0]), ["js", "config"], "js + config only after load");
  await settle(page);
  same(g.hitNames(), ["page_view"], "one page_view hit");
});

/* ---------- delayed download + revocation ---------- */

for (const pessimistic of [false, true]) {
  const label = pessimistic ? "stub ignores disable flag" : "stub honours disable flag";

  test(`slow download, revoke by Reject before it arrives [${label}]`, async ({ context, origin, g }) => {
    g.ignoreDisableFlag = pessimistic;
    const page = await openPage(context, origin, g);
    await accept(page);
    await g.waitForRequests(1);
    check(await isEnabled(page), "gtag exposed while consent holds");
    await reopenSettings(page);
    await reject(page);
    same(await stored(page), "denied", "choice stored as denied");
    check(!(await isEnabled(page)), "gtag removed after revoke");
    same(await flagState(page), true, "disable flag set");
    /* The request was already sent; it cannot be cancelled. It arrives now. */
    await g.release();
    await page.waitForFunction(() => window.__stub && window.__stub.executions === 1);
    const info = await stubInfo(page);
    same(info.seenAtExecution, [], "script found an EMPTY dataLayer: nothing pending to process");
    same(info.seen, [], "script processed nothing");
    await settle(page);
    same(g.hits, [], "no collection hit");
    same(g.requests.length, 1, "no second request");
    same(page.errors, [], "no page errors");
  });

  test(`slow download, revoke by Cookie settings only (no new choice) [${label}]`, async ({ context, origin, g }) => {
    g.ignoreDisableFlag = pessimistic;
    const page = await openPage(context, origin, g);
    await accept(page);
    await g.waitForRequests(1);
    await reopenSettings(page);
    same(await stored(page), null, "stored choice removed");
    check(!(await bannerHidden(page)), "banner shown again");
    await g.release();
    await page.waitForFunction(() => window.__stub && window.__stub.executions === 1);
    same((await stubInfo(page)).seenAtExecution, [], "dataLayer empty at execution");
    await settle(page);
    same(g.hits, [], "no collection hit");
  });

  test(`pending gtag() calls made while loading are discarded on revoke [${label}]`, async ({ context, origin, g }) => {
    g.ignoreDisableFlag = pessimistic;
    const page = await openPage(context, origin, g);
    await accept(page);
    await g.waitForRequests(1);
    await gtagCall(page, "event", "generate_lead", { form_id: "x" });
    await gtagCall(page, "event", "select_content", {});
    await reopenSettings(page);
    await reject(page);
    await g.release();
    await page.waitForFunction(() => window.__stub && window.__stub.executions === 1);
    const info = await stubInfo(page);
    same(info.seenAtExecution, [], "queued events were not handed to the script");
    same(info.seen, [], "script processed nothing");
    await settle(page);
    same(g.hits, [], "no collection hit");
    /* and they do not resurrect on a later accept */
    await reopenSettings(page);
    await accept(page);
    await settle(page);
    same(g.requests.length, 1, "re-accept reuses the loaded script: no new request");
    same((await stubInfo(page)).seen.map((e) => e[0]), ["js", "config"], "only js + config, never the discarded events");
    same(g.hitNames().includes("generate_lead") || g.hitNames().includes("select_content"), false, "discarded events never sent");
  });
}

test("pending gtag() calls are delivered in order after load when consent holds", async ({ context, origin, g }) => {
  await context.addInitScript(() => {
    const NativeDate = Date;
    window.Date = class extends NativeDate {
      constructor(...args) { super(...(args.length ? args : ["2024-01-02T03:04:05.000Z"])); }
    };
  });
  const page = await openPage(context, origin, g);
  await accept(page);
  await g.waitForRequests(1);
  await gtagCall(page, "event", "generate_lead", {});
  same(await page.evaluate(() => window.dataLayer === undefined || window.dataLayer.length), true, "nothing in dataLayer before the script arrives");
  await g.release();
  await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 3);
  const seen = (await stubInfo(page)).seen;
  /* Expected values are literals (the ID comes from the config source file,
     not from what the page did). */
  same(seen.length, 3, "exactly js, config, event reached the script");
  check(seen[0][1] instanceof Date, "js argument is a Date", seen[0]);
  same(seen[0], ["js", new Date("2024-01-02T03:04:05.000Z")], "first call is js with the independently fixed date");
  same(seen[1], ["config", MEASUREMENT_ID, { allow_google_signals: false, allow_ad_personalization_signals: false }], "second call is the exact config call");
  same(seen[2], ["event", "generate_lead", {}], "third call is the queued event, unchanged");
  await settle(page);
  same(g.hitNames(), ["page_view", "generate_lead"], "page_view then the event");
});

test("pending queue is capped", async ({ context, origin, g }) => {
  const page = await openPage(context, origin, g);
  await accept(page);
  await g.waitForRequests(1);
  for (let i = 0; i < 30; i++) await gtagCall(page, "event", "e" + i, {});
  await g.release();
  await page.waitForFunction(() => window.__stub && window.__stub.seen.length >= 2);
  same((await stubInfo(page)).seen.length, 2 + 20, "js + config + at most 20 queued calls");
});

/* ---------- re-accept ---------- */

test("revoke and re-accept while the request is still in flight: one request, one page_view", async ({ context, origin, g }) => {
  const page = await openPage(context, origin, g);
  await accept(page);
  await g.waitForRequests(1);
  await reopenSettings(page);
  await reject(page);
  await reopenSettings(page);
  await accept(page);
  check(await isEnabled(page), "gtag exposed again");
  same(g.requests.length, 1, "the request in flight is reused");
  same(await scriptTags(page), 1, "one script element");
  await g.release();
  await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
  same((await stubInfo(page)).seenAtExecution, [], "dataLayer empty at execution");
  await settle(page);
  same(g.hitNames(), ["page_view"], "exactly one page_view");
});

test("revoke, script arrives inert, then re-accept: no second request, js + config handed over once", async ({ context, origin, g }) => {
  const page = await openPage(context, origin, g);
  await accept(page);
  await g.waitForRequests(1);
  await reopenSettings(page);
  await reject(page);
  await g.release();
  await page.waitForFunction(() => window.__stub && window.__stub.executions === 1);
  await settle(page);
  same(g.hits, [], "inert arrival sends nothing");
  await reopenSettings(page);
  await accept(page);
  await settle(page);
  same(g.requests.length, 1, "no second download");
  same(g.hitNames(), ["page_view"], "page_view sent on re-accept");
  /* toggling again must not repeat the page_view */
  await reopenSettings(page);
  await reject(page);
  await reopenSettings(page);
  await accept(page);
  await settle(page);
  same(g.hitNames(), ["page_view"], "no second page_view after another revoke/accept");
});

test("after load: events flow while granted and stop after revoke, even for a flag-ignoring stub", async ({ context, origin, g }) => {
  g.ignoreDisableFlag = true;
  g.mode = "pass";
  const page = await openPage(context, origin, g);
  await accept(page);
  await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
  await gtagCall(page, "event", "while_granted", {});
  await settle(page);
  same(g.hitNames(), ["page_view", "while_granted"], "events flow while granted");
  await page.evaluate(() => { window.__savedGtag = window.gtag; });
  await reopenSettings(page);
  await reject(page);
  same(await page.evaluate(() => typeof window.gtag), "undefined", "gtag removed");
  await page.evaluate(() => window.__savedGtag("event", "stale_reference", {}));
  await page.evaluate(() => { try { window.dataLayer && window.gtag && window.gtag("event", "x"); } catch (e) {} });
  await settle(page);
  same(g.hitNames(), ["page_view", "while_granted"], "nothing sent after revoke");
  /* Limit: what was already pushed before the revoke is already out. */
  await reopenSettings(page);
  await accept(page);
  await gtagCall(page, "event", "after_reaccept", {});
  await settle(page);
  same(g.hitNames(), ["page_view", "while_granted", "after_reaccept"], "events resume after re-accept, no new page_view");
});

/* ---------- failures and retry ---------- */

test("load error: no automatic retry, no stale events; retry only on a fresh Accept", async ({ context, origin, g }) => {
  const page = await openPage(context, origin, g);
  await accept(page);
  await g.waitForRequests(1);
  await gtagCall(page, "event", "stale", {});
  await g.fail();
  await page.waitForFunction(() => !document.querySelector('script[src*="googletagmanager"]'));
  await settle(page);
  await settle(page);
  same(g.requests.length, 1, "no automatic retry");
  same(g.hits, [], "nothing sent");
  same(await stored(page), "granted", "consent itself is untouched by a network failure");
  /* a retry is a new, user-initiated request */
  await reopenSettings(page);
  await accept(page);
  await g.waitForRequests(2);
  await g.release();
  await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
  same((await stubInfo(page)).seen.map((e) => e[0]), ["js", "config"], "stale event from the failed attempt was dropped");
  await settle(page);
  same(g.hitNames(), ["page_view"], "one page_view after the retry");
  same(g.requests.length, 2, "exactly two requests in total");
});

test("load error then revoke: the failed state does not leak into a later accept", async ({ context, origin, g }) => {
  const page = await openPage(context, origin, g);
  await accept(page);
  await g.waitForRequests(1);
  await g.fail();
  await page.waitForFunction(() => !document.querySelector('script[src*="googletagmanager"]'));
  await reopenSettings(page);
  await reject(page);
  await settle(page);
  same(g.requests.length, 1, "revoking after a failure requests nothing");
  await reopenSettings(page);
  await accept(page);
  await g.waitForRequests(2);
  await reopenSettings(page);
  await reject(page);
  await g.release();
  await page.waitForFunction(() => window.__stub && window.__stub.executions === 1);
  same((await stubInfo(page)).seenAtExecution, [], "retry revoked in flight: script finds nothing to process");
  await settle(page);
  same(g.hits, [], "no hit");
});

test("load errors are capped at three attempts per page view", async ({ context, origin, g }) => {
  g.mode = "fail";
  const page = await openPage(context, origin, g);
  for (let i = 1; i <= 3; i++) {
    if (i > 1) await reopenSettings(page);
    await accept(page);
    await g.waitForRequests(i);
    await page.waitForFunction(() => !document.querySelector('script[src*="googletagmanager"]'));
  }
  await reopenSettings(page);
  await accept(page);
  await settle(page);
  same(g.requests.length, 3, "a fourth Accept does not make a fourth request");
  same(page.errors, [], "no page errors");
});

test("reloading the page is a fresh start: a failed load is attempted again once", async ({ context, origin, g }) => {
  await context.addInitScript(() => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem("analytics-consent", "granted"); document.cookie = "analytics-consent-revoked=0; path=/; max-age=31536000; SameSite=Lax"; sessionStorage.setItem("seeded", "1"); } });
  g.mode = "fail";
  const page = await openPage(context, origin, g);
  await g.waitForRequests(1);
  await page.waitForFunction(() => !document.querySelector('script[src*="googletagmanager"]'));
  g.mode = "pass";
  await page.reload({ waitUntil: "domcontentloaded" });
  await g.waitForRequests(2);
  await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
  same(g.requests.length, 2, "one attempt per page view");
  await settle(page);
  same(g.hitNames(), ["page_view"], "one page_view");
});

/* ---------- two tabs ---------- */

for (const variant of [
  { name: "storage + BroadcastChannel", scripts: [] },
  { name: "storage event only (no BroadcastChannel)", scripts: [INIT_NO_CHANNEL] },
]) {
  test(`two tabs [${variant.name}]: revoke in A while B's download is in flight`, async ({ context, origin, g }) => {
    for (const s of variant.scripts) await context.addInitScript(s);
    const a = await openPage(context, origin, g);
    const b = await openPage(context, origin, g);
    await accept(a);
    await g.waitForRequests(1);
    await b.waitForFunction(() => typeof window.gtag === "function");
    await g.waitForRequests(2);
    check(await bannerHidden(b), "B's banner follows A's choice");
    /* A revokes while both downloads are in flight */
    await reopenSettings(a);
    await reject(a);
    await b.waitForFunction(() => typeof window.gtag !== "function");
    same(await flagState(b), true, "B disabled");
    await g.release(g.requests[0]);
    await g.release(g.requests[1]);
    await a.waitForFunction(() => window.__stub && window.__stub.executions === 1);
    await b.waitForFunction(() => window.__stub && window.__stub.executions === 1);
    same((await stubInfo(a)).seenAtExecution, [], "A: nothing pending");
    same((await stubInfo(b)).seenAtExecution, [], "B: nothing pending");
    await settle(a);
    await settle(b);
    same(g.hits, [], "no hit from either tab");
  });

  test(`two tabs [${variant.name}]: remote Reject creates a barrier until A accepts locally`, async ({ context, origin, g }) => {
    for (const s of variant.scripts) await context.addInitScript(s);
    g.mode = "pass";
    const a = await openPage(context, origin, g);
    const b = await openPage(context, origin, g);
    await reject(b);
    await a.waitForFunction(() => !document.querySelector("[data-consent-banner]").hidden);
    same(g.requests.length, 0, "nothing requested after Reject");
    await reopenSettings(b);
    await accept(b);
    await g.waitForRequests(1);
    await settle(a);
    check(!(await isEnabled(a)), "A ignores remote Accept after remote Reject");
    await accept(a);
    await g.waitForRequests(2);
    await a.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
    await b.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
    await settle(a);
    same(g.hitNames().sort(), ["page_view", "page_view"], "one page_view per open page, none duplicated");
    same(g.requests.length, 2, "one gtag.js request per page");
  });

  test(`two tabs [${variant.name}]: a tab that rejected locally ignores a later remote Accept (this visit)`, async ({ context, origin, g }) => {
    for (const s of variant.scripts) await context.addInitScript(s);
    g.mode = "pass";
    const a = await openPage(context, origin, g);
    const b = await openPage(context, origin, g);
    await reject(a);
    await b.waitForFunction(() => !document.querySelector("[data-consent-banner]").hidden);
    await accept(b);
    await g.waitForRequests(1);
    await settle(a);
    check(await isEnabled(b), "B accepted by its own click");
    check(!(await isEnabled(a)), "A rejected locally: it does not follow a grant it did not click");
    same(g.requests.length, 1, "only B requested Google");
    same(await scriptTags(a), 0, "A has no gtag.js element");
  });

  test(`two tabs [${variant.name}]: Accept in A (positive evidence) activates B; revoke in B deactivates A`, async ({ context, origin, g }) => {
    for (const s of variant.scripts) await context.addInitScript(s);
    g.mode = "pass";
    const a = await openPage(context, origin, g);
    const b = await openPage(context, origin, g);
    await accept(a);
    await b.waitForFunction(() => typeof window.gtag === "function");
    check(await bannerHidden(b), "B follows once it verified storage + cookie");
    await g.waitForRequests(2);
    await a.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
    await b.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
    await reopenSettings(b);
    await reject(b);
    await a.waitForFunction(() => typeof window.gtag !== "function");
    same(await flagState(a), true, "A disabled by B's revoke");
    check(!(await bannerHidden(a)), "A reopens the notice after remote denial");
    await gtagCall(a, "event", "after_revoke", {});
    await settle(a);
    same(g.hitNames().sort(), ["page_view", "page_view"], "nothing sent after the revoke");
  });

  test(`two tabs [${variant.name}]: Cookie settings in A (choice removed) disables B and re-asks`, async ({ context, origin, g }) => {
    for (const s of variant.scripts) await context.addInitScript(s);
    g.mode = "pass";
    const a = await openPage(context, origin, g);
    const b = await openPage(context, origin, g);
    await accept(a);
    await b.waitForFunction(() => typeof window.gtag === "function");
    await reopenSettings(a);
    await b.waitForFunction(() => typeof window.gtag !== "function");
    check(!(await bannerHidden(b)), "B asks again");
    await gtagCall(b, "event", "after_revoke", {});
    await settle(b);
    check(!g.hitNames().includes("after_revoke"), "B sends nothing after the revoke");
  });
}

/* ---------- blocked storage ---------- */

test("storage blocked, one tab: Accept cannot grant, Reject still works", async ({ context, origin, g }) => {
  await context.addInitScript(INIT_BLOCK_STORAGE);
  const a = await openPage(context, origin, g);
  await accept(a);
  check(!(await isEnabled(a)), "accept without readable storage is not granted");
  check(!(await bannerHidden(a)), "notice stays visible");
  await reject(a);
  check(await bannerHidden(a), "reject applies to this page");
  same(g.requests.length, 0, "nothing requested");
  await a.reload({ waitUntil: "domcontentloaded" });
  check(!(await bannerHidden(a)), "reload asks again");
  same(a.errors, [], "no page errors");
});

test("storage blocked, two tabs: no unverified grant crosses BroadcastChannel", async ({ context, origin, g }) => {
  await context.addInitScript(INIT_BLOCK_STORAGE);
  const a = await openPage(context, origin, g);
  const b = await openPage(context, origin, g);
  await accept(a);
  await settle(b);
  check(!(await isEnabled(a)) && !(await isEnabled(b)), "neither tab grants without storage");
  await reject(a);
  await b.waitForFunction(() => !document.querySelector("[data-consent-banner]").hidden);
  same(g.requests.length, 0, "no Google request");
});

test("storage blocked and no BroadcastChannel: both tabs remain off", async ({ context, origin, g }) => {
  await context.addInitScript(INIT_BLOCK_STORAGE);
  await context.addInitScript(INIT_NO_CHANNEL);
  const a = await openPage(context, origin, g);
  const b = await openPage(context, origin, g);
  await accept(a);
  await settle(b);
  check(!(await isEnabled(a)) && !(await isEnabled(b)), "neither tab grants without storage");
  same(g.requests.length, 0, "no Google request");
  check(!(await bannerHidden(b)), "B still asks");
});

/* ---------- regression controls ---------- */
const FAIL_WRITES = `(() => {
  const proto = Storage.prototype;
  const set = proto.setItem;
  const remove = proto.removeItem;
  proto.setItem = function (key, value) {
    if (this === localStorage && key === "analytics-consent") throw new DOMException("full", "QuotaExceededError");
    return set.call(this, key, value);
  };
  proto.removeItem = function (key) {
    if (this === localStorage && key === "analytics-consent") throw new DOMException("full", "QuotaExceededError");
    return remove.call(this, key);
  };
})();`;
for (const action of ["Reject", "Cookie settings"]) {
  test(`pre-existing grant, failed writes: ${action} survives reload and new tab`, async ({ context, origin, g }) => {
    const seed = await openPage(context, origin, g);
    await seed.evaluate(() => {
      localStorage.setItem("analytics-consent", "granted");
      document.cookie = "analytics-consent-revoked=0; path=/; max-age=31536000; SameSite=Lax";
    });
    await seed.close();
    await context.addInitScript(FAIL_WRITES);
    const page = await openPage(context, origin, g);
    await g.waitForRequests(1);
    await reopenSettings(page);
    if (action === "Reject") await reject(page);
    same(await stored(page), "granted", "write and remove actually failed");
    check(!(await isEnabled(page)), "revocation applies in current page");
    await page.reload({ waitUntil: "domcontentloaded" });
    await settle(page);
    check(!(await isEnabled(page)), "reload never restores stale grant");
    const other = await openPage(context, origin, g);
    await settle(other);
    check(!(await isEnabled(other)), "new tab never restores stale grant");
    same(g.requests.length, 1, "neither reload nor new tab requested Google");
  });
}

/* ---------- round 3: positive evidence ---------- */

const INIT_BLOCK_COOKIES = `Object.defineProperty(document, "cookie", { configurable: true, get() { return ""; }, set() {} });`;
const INIT_THROW_COOKIES = `Object.defineProperty(document, "cookie", { configurable: true, get() { throw new DOMException("blocked", "SecurityError"); }, set() { throw new DOMException("blocked", "SecurityError"); } });`;
const INIT_FAIL_READS = `(() => {
  const get = Storage.prototype.getItem;
  Storage.prototype.getItem = function (key) {
    if (this === localStorage && key === "analytics-consent") throw new DOMException("unreadable", "SecurityError");
    return get.call(this, key);
  };
})();`;
const INIT_EXPOSE_CHANNEL = `(() => {
  const Native = window.BroadcastChannel;
  window.BroadcastChannel = class extends Native {
    constructor(name) { super(name); window.__channel = this; }
  };
})();`;
const initClock = (ms) => `Date.now = () => ${ms};`;
const MARK_COOKIE = "analytics-consent-revoked";
const YEAR_SECONDS = 31536000;
const markCookies = async (context, origin) => (await context.cookies(origin)).filter((c) => c.name === MARK_COOKIE);
const deliver = (page, message) => page.evaluate((m) => window.__channel.onmessage({ data: m }), message);
const gtagDefined = (page) => page.evaluate(() => typeof window.gtag !== "undefined");

/* (a) B1: unreadable localStorage + retained persisted grant after a remote denial */
test("unreadable localStorage: a retained persisted `granted` message delivered after a remote denial loads nothing", async ({ context, origin, g }) => {
  g.mode = "pass";
  const b = await openPage(context, origin, g, [INIT_FAIL_READS, INIT_EXPOSE_CHANNEL]);
  await settle(b);
  check(!(await bannerHidden(b)), "B asks (nothing verifiable)");
  await deliver(b, { choice: "denied", persisted: true, sender: "remote-c", ts: 2000 });
  check(!(await bannerHidden(b)), "remote denial reopens the notice");
  await deliver(b, { choice: "granted", persisted: true, sender: "remote-a", ts: 1000 });
  await settle(b);
  check(!(await gtagDefined(b)), "window.gtag stays undefined");
  same(await scriptTags(b), 0, "no gtag.js element");
  same(g.requests.length, 0, "no request to Google");
  same(g.hits, [], "no collection hit");
  same(await flagState(b), true, "disable flag still set");
  same(b.errors, [], "no page errors");
});

/* (b) B2: no cookie, no storage, clock stepped back */
test("cookies blocked + storage writes failing + clock stepped back: a retained old `granted` after a remote denial loads nothing", async ({ context, origin, g }) => {
  g.mode = "pass";
  await context.addInitScript(INIT_BLOCK_COOKIES);
  await context.addInitScript(FAIL_WRITES);
  const b = await openPage(context, origin, g, [initClock(5000000), INIT_EXPOSE_CHANNEL]);
  /* C's clock is an hour BEHIND the stamp of the old grant held back below. */
  const c = await openPage(context, origin, g, [initClock(5000000 - 3600000)]);
  await reject(c);
  await b.waitForFunction(() => !document.querySelector("[data-consent-banner]").hidden);
  await deliver(b, { choice: "granted", persisted: false, sender: "retained-a", ts: 5000000 });
  await deliver(b, { choice: "granted", persisted: false, sender: "retained-a", ts: 5000001 });
  await settle(b);
  check(!(await gtagDefined(b)), "window.gtag stays undefined");
  same(await scriptTags(b), 0, "no gtag.js element");
  same(g.requests.length, 0, "no request to Google");
  same(g.hits, [], "no collection hit");
  same(await flagState(b), true, "disable flag still set");
});

/* (c) M3: stored grant without the positive cookie */
test("stored `granted`, positive cookie absent (never written): reload does not grant, notice shown, cookie not created", async ({ context, origin, g }) => {
  g.mode = "pass";
  const seed = await openPage(context, origin, g);
  await seed.evaluate(() => localStorage.setItem("analytics-consent", "granted"));
  await seed.close();
  const page = await openPage(context, origin, g);
  await settle(page);
  check(!(await bannerHidden(page)), "notice shown");
  check(!(await isEnabled(page)), "window.gtag not exposed");
  same(g.requests.length, 0, "no request to Google");
  same(await markCookies(context, origin), [], "start-up did not create the cookie");
  await page.reload({ waitUntil: "domcontentloaded" });
  await settle(page);
  check(!(await bannerHidden(page)), "still asks after another reload");
  same(g.requests.length, 0, "still no request");
  same(await markCookies(context, origin), [], "reading did not create the cookie either");
});

test("Accept, then the cookie is deleted/expired, then reload: the old `granted` does not come back", async ({ context, origin, g }) => {
  g.mode = "pass";
  const page = await openPage(context, origin, g);
  await accept(page);
  await g.waitForRequests(1);
  same((await markCookies(context, origin)).map((c) => c.value), ["0"], "Accept wrote the positive marker (0)");
  await context.clearCookies({ name: MARK_COOKIE });
  await page.reload({ waitUntil: "domcontentloaded" });
  await settle(page);
  same(await stored(page), "granted", "the stale value is still in localStorage");
  check(!(await bannerHidden(page)), "notice shown");
  check(!(await isEnabled(page)), "window.gtag not exposed");
  same(g.requests.length, 1, "no second request after the cookie is gone");
  same(await markCookies(context, origin), [], "the cookie was not re-created");
});

/* (d) same with cookie = 1 */
test("stored `granted` with cookie 1: reload does not grant, notice shown, cookie stays 1", async ({ context, origin, g }) => {
  g.mode = "pass";
  await context.addCookies([{ name: MARK_COOKIE, value: "1", url: origin, expires: Math.floor(Date.now() / 1000) + YEAR_SECONDS }]);
  const seed = await openPage(context, origin, g);
  await seed.evaluate(() => localStorage.setItem("analytics-consent", "granted"));
  await seed.close();
  const page = await openPage(context, origin, g);
  await settle(page);
  check(!(await bannerHidden(page)), "notice shown");
  check(!(await isEnabled(page)), "window.gtag not exposed");
  same(g.requests.length, 0, "no request to Google");
  same((await markCookies(context, origin)).map((c) => c.value), ["1"], "the cookie was not rewritten to 0");
});

/* (e) Accept cannot grant without both markers */
for (const variant of [
  { name: "cookies blocked (writes ignored, reads empty)", script: INIT_BLOCK_COOKIES },
  { name: "cookies blocked (access throws)", script: INIT_THROW_COOKIES },
]) {
  test(`Accept with ${variant.name}: not granted, notice stays, Reject still works`, async ({ context, origin, g }) => {
    g.mode = "pass";
    await context.addInitScript(variant.script);
    const page = await openPage(context, origin, g);
    await accept(page);
    await settle(page);
    check(!(await isEnabled(page)), "window.gtag not exposed");
    check(!(await bannerHidden(page)), "notice stays visible");
    same(g.requests.length, 0, "no request to Google");
    check((await stored(page)) !== "granted", "`granted` was not left in localStorage");
    await reject(page);
    check(await bannerHidden(page), "Reject applies to this page");
    same(await flagState(page), true, "disable flag set");
    same(page.errors, [], "no page errors");
  });
}

test("Accept with localStorage writes failing (cookies fine): not granted, marker is left at 1, notice stays", async ({ context, origin, g }) => {
  g.mode = "pass";
  await context.addInitScript(FAIL_WRITES);
  const page = await openPage(context, origin, g);
  await accept(page);
  await settle(page);
  check(!(await isEnabled(page)), "window.gtag not exposed");
  check(!(await bannerHidden(page)), "notice stays visible");
  same(g.requests.length, 0, "no request to Google");
  same((await markCookies(context, origin)).map((c) => c.value), ["1"], "no positive marker left behind");
});

/* (f) a tab that cannot verify does not follow */
for (const variant of [
  { name: "localStorage unreadable in B", scripts: [INIT_FAIL_READS] },
  { name: "cookies unreadable in B", scripts: [INIT_BLOCK_COOKIES] },
]) {
  test(`Accept in A: B stays off when it cannot verify (${variant.name})`, async ({ context, origin, g }) => {
    const a = await openPage(context, origin, g);
    const b = await openPage(context, origin, g, variant.scripts);
    await accept(a);
    await g.waitForRequests(1);
    await settle(b);
    await settle(b);
    check(await isEnabled(a), "A accepted by its own click");
    check(!(await isEnabled(b)), "B did not grant");
    same(await scriptTags(b), 0, "B has no gtag.js element");
    check(!(await bannerHidden(b)), "B still asks");
    same(g.requests.length, 1, "only A requested Google");
  });
}

/* (g) real restart of a persistent profile */
const lifetimeOk = (cookie) => Math.abs(cookie.expires - Date.now() / 1000 - YEAR_SECONDS) < 300;
test("persistent profile restart: Reject is remembered; marker cookie is 1, lasts one year", { own: true }, async ({ origin, launchPersistent, userDataDir }) => {
  const dir = await userDataDir();
  let { context, g } = await launchPersistent(dir);
  let page = await openPage(context, origin, g);
  await reject(page);
  let cookies = await markCookies(context, origin);
  same(cookies.map((c) => c.value), ["1"], "marker is 1 after Reject");
  check(lifetimeOk(cookies[0]), "marker lasts one year (max-age 31536000)", cookies[0].expires - Date.now() / 1000);
  check(cookies[0].path === "/" && cookies[0].sameSite === "Lax" && !cookies[0].httpOnly, "path=/, SameSite=Lax, readable by the page", cookies[0]);
  await context.close();
  ({ context, g } = await launchPersistent(dir));
  g.mode = "pass";
  page = await openPage(context, origin, g);
  await settle(page);
  same(await stored(page), "denied", "denial survived the restart");
  same((await markCookies(context, origin)).map((c) => c.value), ["1"], "marker survived the restart");
  check(await bannerHidden(page), "no notice");
  check(!(await isEnabled(page)), "window.gtag not exposed");
  same(g.requests.length, 0, "no request to Google after restart");
  same(await flagState(page), true, "disable flag set");
});

test("persistent profile restart: Accept is remembered with a one-year marker 0 and loads exactly once", { own: true }, async ({ origin, launchPersistent, userDataDir }) => {
  const dir = await userDataDir();
  let { context, g } = await launchPersistent(dir);
  g.mode = "pass";
  let page = await openPage(context, origin, g);
  await accept(page);
  await g.waitForRequests(1);
  let cookies = await markCookies(context, origin);
  same(cookies.map((c) => c.value), ["0"], "marker is 0 after Accept");
  check(lifetimeOk(cookies[0]), "marker lasts one year (max-age 31536000)", cookies[0].expires - Date.now() / 1000);
  await context.close();
  ({ context, g } = await launchPersistent(dir));
  g.mode = "pass";
  page = await openPage(context, origin, g);
  await g.waitForRequests(1);
  await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
  await settle(page);
  same(await stored(page), "granted", "grant survived the restart");
  same((await markCookies(context, origin)).map((c) => c.value), ["0"], "marker survived the restart");
  same((await stubInfo(page)).seen.map((e) => e[0]), ["js", "config"], "js + config once");
  same(g.requests.length, 1, "one gtag.js request after restart");
  same(g.hitNames(), ["page_view"], "one page_view");
  check(await bannerHidden(page), "no notice");
  /* a revoke after the restart is remembered by the next one */
  await reopenSettings(page);
  await reject(page);
  await context.close();
  ({ context, g } = await launchPersistent(dir));
  page = await openPage(context, origin, g);
  await settle(page);
  same(await stored(page), "denied", "revocation survived a second restart");
  same(g.requests.length, 0, "no request after the second restart");
});

/* Old grant announced by A, delivered to B only after B rejected (retained message). */
test("a `granted` message from A retained and delivered after B's own Reject changes nothing in B", async ({ context, origin, g }) => {
  g.mode = "pass";
  const a = await openPage(context, origin, g, [`(() => {
    const Native = window.BroadcastChannel;
    window.__sent = [];
    window.BroadcastChannel = class extends Native { postMessage(data) { window.__sent.push(data); } };
  })();`]);
  const b = await openPage(context, origin, g, [INIT_EXPOSE_CHANNEL]);
  await accept(a);
  await g.waitForRequests(1);
  const old = await a.evaluate(() => window.__sent.find((m) => m.choice === "granted"));
  check(old && old.choice === "granted", "captured A's grant message");
  await settle(b);
  await b.waitForFunction(() => typeof window.gtag === "function"); /* B followed through the storage event */
  await reopenSettings(b);
  await reject(b);
  await a.waitForFunction(() => typeof window.gtag !== "function");
  const requestsBefore = g.requests.length;
  await deliver(b, old);
  await settle(b);
  check(!(await isEnabled(b)), "B stays denied");
  same(await stored(b), "denied", "stored choice is still denied");
  same(g.requests.length, requestsBefore, "the old message caused no new request");
});

test("static HTML scanner rejects a script injected into a temporary dist copy", async ({ context }) => {
  const page = await context.newPage();
  const tmp = await mkdtemp(join(tmpdir(), "consent-dist-"));
  try {
    const copy = join(tmp, "dist");
    await cp(distDir, copy, { recursive: true });
    const files = await htmlFiles(copy);
    check(files.length > 0, "dist contains HTML");
    await appendFile(files[files.length - 1], '<script src="https://www.googletagmanager.com/gtag/js?id=negative-control"></script>');
    const found = await staticGoogleResources(page, copy);
    check(found.some((entry) => entry.resources.some((url) => url.includes("negative-control"))), "injected static script detected", found);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
/* ---------- round 4: revocation barriers and persistence failures ---------- */
const INIT_FAULTS = `(() => {
  const set = Storage.prototype.setItem, remove = Storage.prototype.removeItem, get = Storage.prototype.getItem;
  const cookie = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
  window.__fault = {};
  Storage.prototype.setItem = function(k, v) {
    if (k === "analytics-consent" && window.__fault.set) throw new Error("set blocked");
    return set.call(this, k, v);
  };
  Storage.prototype.removeItem = function(k) {
    if (k === "analytics-consent" && window.__fault.remove) throw new Error("remove blocked");
    return remove.call(this, k);
  };
  Storage.prototype.getItem = function(k) {
    if (k === "analytics-consent" && window.__fault.read) throw new Error("read blocked");
    return get.call(this, k);
  };
  Object.defineProperty(document, "cookie", {
    configurable: true,
    get() { return cookie.get.call(document); },
    set(v) {
      if (v.startsWith("analytics-consent-revoked=") &&
          ((v.startsWith("analytics-consent-revoked=1") && window.__fault.mark) ||
           (v.includes("max-age=0") && window.__fault.expire))) return;
      cookie.set.call(document, v);
    },
  });
})();`;
const syntheticStorage = (page, value) => page.evaluate((v) => window.dispatchEvent(new StorageEvent("storage", {
  key: "analytics-consent", newValue: v, storageArea: localStorage,
})), value);
async function activePair(context, origin, g) {
  g.mode = "pass";
  const a = await openPage(context, origin, g, [INIT_FAULTS]);
  const b = await openPage(context, origin, g, [INIT_EXPOSE_CHANNEL]);
  await accept(a);
  await b.waitForFunction(() => typeof window.gtag === "function");
  await g.waitForRequests(2);
  await a.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
  await b.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
  await settle(b);
  return { a, b };
}
for (const channel of ["message", "storage"]) {
  test(`ROUND4 R1 remote barrier: failed rejection, delayed ${channel} grant ignored, then local Accept lifts it`, async ({ context, origin, g }) => {
    const { a, b } = await activePair(context, origin, g);
    await a.evaluate(() => { window.__fault = {set: true, remove: true, mark: true, expire: true}; });
    /* Display the existing decision controls without invoking Cookie settings,
       so the Reject click is the sole revocation under test. */
    await a.evaluate(() => { document.querySelector("[data-consent-banner]").hidden = false; });
    await reject(a);
    await b.waitForFunction(() => typeof window.gtag === "undefined");
    same(await stored(b), "granted", "old grant really remains");
    same((await markCookies(context, origin)).map(c => c.value), ["0"], "old positive cookie really remains");
    const beforeRequests = g.requests.length, beforeHits = g.hits.length;
    if (channel === "message") await deliver(b, { choice: "granted", sender: "delayed" });
    else await syntheticStorage(b, "granted");
    await settle(b);
    same(await gtagDefined(b), false, "B remains disabled after delayed grant");
    same(g.requests.length, beforeRequests, "no new Google script request");
    same(g.hits.length, beforeHits, "no new collection request");
    check(!(await bannerHidden(b)), "B shows the notice again so it can decide locally");
    await accept(b);
    same(await isEnabled(b), true, "local successful Accept clears B's barrier");
    same(g.requests.length, 2, "reaccept reuses the already-loaded script");
  });
}
for (const variant of [
  { name: "remove old storage grant", fault: { set: true, mark: true, expire: true }, expectedStorage: null, expectedCookie: ["0"] },
  { name: "expire old positive cookie", fault: { set: true, remove: true, mark: true }, expectedStorage: "granted", expectedCookie: [] },
  { name: "LIMIT all persistence operations fail", fault: { set: true, remove: true, mark: true, expire: true }, expectedStorage: "granted", expectedCookie: ["0"], limit: true },
]) {
  test(`ROUND4 R2 ${variant.name}`, async ({ context, origin, g }) => {
    g.mode = "pass";
    const page = await openPage(context, origin, g, [INIT_FAULTS]);
    await accept(page);
    await g.waitForRequests(1);
    await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
    await page.evaluate(f => { window.__fault = f; }, variant.fault);
    await page.evaluate(() => { document.querySelector("[data-consent-banner]").hidden = false; });
    await reject(page);
    same(await stored(page), variant.expectedStorage, "storage outcome");
    same((await markCookies(context, origin)).map(c => c.value), variant.expectedCookie, "cookie outcome");
    await page.reload({ waitUntil: "domcontentloaded" });
    if (variant.limit) await g.waitForRequests(2);
    await settle(page);
    same(await isEnabled(page), !!variant.limit, "reload state matches known guarantee or LIMIT");
    same(await bannerHidden(page), !!variant.limit, "notice state after reload");
    same(g.requests.length, variant.limit ? 2 : 1, "Google request count after reload");
  });
}
for (const [variant, via] of [["null", "message"], ["unreadable", "message"], ["null", "storage"], ["unreadable", "storage"]]) {
  test(`ROUND4 R3 active tab loses ${variant} evidence (announced by ${via})`, async ({ context, origin, g }) => {
    g.mode = "pass";
    const page = await openPage(context, origin, g, [INIT_FAULTS, INIT_EXPOSE_CHANNEL]);
    await accept(page);
    await g.waitForRequests(1);
    await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
    await settle(page);
    if (variant === "null") await context.clearCookies({ name: MARK_COOKIE });
    else await page.evaluate(() => { window.__fault.read = true; });
    const beforeRequests = g.requests.length, beforeHits = g.hits.length;
    if (via === "message") await deliver(page, { choice: "granted", sender: "remote-test" });
    else await syntheticStorage(page, "granted");
    await gtagCall(page, "event", "after_invalid_evidence", {});
    await settle(page);
    same(await gtagDefined(page), false, "unverifiable evidence disables gtag");
    same(await bannerHidden(page), false, "notice shown");
    same(g.requests.length, beforeRequests, "no further Google script requests");
    same(g.hits.length, beforeHits, "no further collection requests");
  });
}

/* ---------- round 5: unannounced evidence loss ---------- */
for (const missing of ["cookie", "storage"]) {
  test(`ROUND5 F1 ${missing} silently removed before event`, async ({ context, origin, g }) => {
    g.mode = "pass";
    const page = await openPage(context, origin, g);
    await accept(page);
    await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
    await settle(page);
    if (missing === "cookie") await context.clearCookies({ name: MARK_COOKIE });
    else await page.evaluate(() => localStorage.removeItem("analytics-consent"));
    const before = (await stubInfo(page)).seen.length, hits = g.hits.length;
    const layerBefore = await page.evaluate(() => window.dataLayer.length);
    await gtagCall(page, "event", "lost_evidence", {});
    await settle(page);
    same((await stubInfo(page)).seen.length, before, "no command delivered");
    same(await page.evaluate(() => window.dataLayer.length), layerBefore, "nothing added to dataLayer");
    same(g.hits.length, hits, "no new collection");
    same(await gtagDefined(page), false, "window.gtag is undefined");
    same(await bannerHidden(page), false, "notice shown");
  });
}
test("ROUND5 F1 cookie removed during held download", async ({ context, origin, g }) => {
  const page = await openPage(context, origin, g);
  await accept(page);
  await g.waitForRequests(1);
  await context.clearCookies({ name: MARK_COOKIE });
  await g.release();
  await page.waitForFunction(() => window.__stub && window.__stub.executions === 1);
  await settle(page);
  same((await stubInfo(page)).seen, [], "no js or config delivered");
  same(g.hitNames(), [], "no collection");
  same(await isEnabled(page), false, "gtag disabled");
  same(await bannerHidden(page), false, "notice shown");
});
for (const event of ["pageshow", "visibilitychange", "focus"]) {
  test(`ROUND5 F1 ${event} detects missing cookie`, async ({ context, origin, g }) => {
    g.mode = "pass";
    const page = await openPage(context, origin, g);
    await accept(page);
    await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
    await context.clearCookies({ name: MARK_COOKIE });
    await page.evaluate((name) => {
      if (name === "pageshow") window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
      else if (name === "focus") window.dispatchEvent(new Event("focus"));
      else document.dispatchEvent(new Event("visibilitychange"));
    }, event);
    same(await isEnabled(page), false, "gtag disabled");
    same(await bannerHidden(page), false, "notice shown");
  });
}
test("ROUND5 F1 valid evidence allows events", async ({ context, origin, g }) => {
  g.mode = "pass";
  const page = await openPage(context, origin, g);
  await accept(page);
  await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
  await settle(page);
  await gtagCall(page, "event", "valid_evidence", {});
  await settle(page);
  same((await stubInfo(page)).seen.map(e => e[0]), ["js", "config", "event"], "event delivered");
  same(g.hitNames(), ["page_view", "valid_evidence"], "event collected by stub");
  same(await isEnabled(page), true, "gtag remains enabled");
  same(await bannerHidden(page), true, "notice remains hidden");
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await gtagCall(page, "event", "after_cheap_checks", {});
  await settle(page);
  same(await isEnabled(page), true, "pageshow/focus/visibilitychange with valid evidence keep gtag");
  same(g.hitNames(), ["page_view", "valid_evidence", "after_cheap_checks"], "events keep flowing");
});

/* ---------- round 6: all remote denials apply ---------- */
const INIT_CHANNEL_TAP = `(() => {
  const Native = window.BroadcastChannel;
  window.__sent = [];
  window.__suppress = true;
  window.__muteStorage = true;
  const add = window.addEventListener;
  window.addEventListener = function(type, listener, options) {
    if (type === "storage") {
      const original = listener;
      listener = function(event) { if (!window.__muteStorage) original.call(this, event); };
    }
    return add.call(this, type, listener, options);
  };
  window.BroadcastChannel = class extends Native {
    constructor(name) { super(name); window.__channel = this; }
    postMessage(data) { window.__sent.push(data); if (!window.__suppress) super.postMessage(data); }
  };
})();`;
const sentOf = (page, choice) => page.evaluate((c) => window.__sent.find((m) => m.choice === c), choice);

for (const held of [false, true]) {
  test(`ROUND6 separate accepts, failed rejection, ${held ? "held download" : "loaded script"}`, async ({ context, origin, g }) => {
    g.mode = held ? "hold" : "pass";
    const a = await openPage(context, origin, g, [INIT_FAULTS, INIT_CHANNEL_TAP]);
    const b = await openPage(context, origin, g, [INIT_CHANNEL_TAP]);
    await accept(a);
    await accept(b);
    await g.waitForRequests(2);
    same(await isEnabled(a), true, "A accepted locally");
    same(await isEnabled(b), true, "B accepted locally without hearing A");
    if (!held) {
      await a.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
      await b.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
      await settle(b);
    }
    const grant = await sentOf(a, "granted");
    await a.evaluate(() => { window.__fault = { set: true, remove: true, mark: true, expire: true }; document.querySelector("[data-consent-banner]").hidden = false; });
    await reject(a);
    const denial = await sentOf(a, "denied");
    check(denial && denial.choice === "denied", "A broadcasts denial");
    same(await stored(b), "granted", "stale storage remains granted");
    same((await markCookies(context, origin)).map(c => c.value), ["0"], "stale positive cookie remains");
    const hits = g.hits.length;
    await deliver(b, denial);
    same(await gtagDefined(b), false, "B removes gtag after denial");
    same(await bannerHidden(b), false, "B shows the notice");
    same(await flagState(b), true, "B sets disable flag");
    await deliver(b, grant);
    same(await gtagDefined(b), false, "delayed grant cannot lift barrier");
    if (held) {
      for (const entry of g.requests) await g.release(entry);
      await b.waitForFunction(() => window.__stub && window.__stub.executions === 1);
      same((await stubInfo(b)).seen, [], "held script receives no commands after denial");
    }
    await gtagCall(b, "event", "after_remote_denial", {});
    await settle(b);
    same(g.hits.length, hits, "no subsequent stub hit");
    same(Object.keys(denial).sort(), ["choice", "sender"], "denial contains only choice and sender");
  });
}

test("ROUND6 late denial after local reaccept is applied on safe side", async ({ context, origin, g }) => {
  g.mode = "pass";
  const page = await openPage(context, origin, g, [INIT_CHANNEL_TAP]);
  await accept(page);
  await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 2);
  await deliver(page, { choice: "denied", sender: "remote-test" });
  await accept(page);
  same(await isEnabled(page), true, "local reaccept enables page");
  await deliver(page, { choice: "none", sender: "old-remote" });
  same(await gtagDefined(page), false, "late withdrawal turns page off");
  same(await bannerHidden(page), false, "notice shown again");
  await accept(page);
  same(await isEnabled(page), true, "local reaccept enables page again");
  await page.evaluate(() => { window.__muteStorage = false; });
  await syntheticStorage(page, "denied");
  same(await gtagDefined(page), false, "late storage denial also applies");
  same(await bannerHidden(page), false, "storage denial shows notice");
});

test("ROUND6 reaccept completes config after evidence lost during js", async ({ context, origin, g }) => {
  g.mode = "pass";
  const interrupt = `(() => {
    const push = Array.prototype.push;
    Array.prototype.push = function(...args) {
      const result = push.apply(this, args);
      if (window.__stub && this === window.__stub.seen && args[0]?.[0] === "js") {
        document.cookie = "analytics-consent-revoked=; path=/; max-age=0";
      }
      return result;
    };
  })();`;
  const page = await openPage(context, origin, g, [interrupt]);
  await accept(page);
  await page.waitForFunction(() => window.__stub && window.__stub.seen.length === 1);
  same((await stubInfo(page)).seen.map(e => e[0]), ["js"], "only js delivered before evidence loss");
  same(await gtagDefined(page), false, "evidence loss disables page");
  same(await bannerHidden(page), false, "notice shown");
  await accept(page);
  same((await stubInfo(page)).seen.map(e => e[0]), ["js", "config"], "reaccept completes config without repeating js");
  await settle(page);
  same(g.hitNames(), ["page_view"], "one page view after reaccept");
});

/* ---------- runner ---------- */

async function main() {
  const playwright = loadPlaywright();
  const { server, origin } = await serveDist();
  const browser = await playwright.chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    headless: true,
    args: ["--no-sandbox"],
  });
  let failed = 0;
  let executed = 0;
  const only = process.env.CONSENT_ONLY;
  try {
    for (const t of tests) {
      if (only && !t.name.includes(only)) continue;
      currentName = t.name;
      executed++;
      const doubles = [];
      const cleanups = [];
      const launchPersistent = async (dir) => {
        const context = await playwright.chromium.launchPersistentContext(dir, {
          executablePath: process.env.CHROMIUM_PATH || undefined,
          headless: true,
          args: ["--no-sandbox"],
          serviceWorkers: "block",
        });
        const g = new GoogleDouble();
        await g.install(context, origin);
        doubles.push(g);
        cleanups.push(() => context.close().catch(() => {}));
        return { context, g };
      };
      const userDataDir = async () => {
        const dir = await mkdtemp(join(tmpdir(), "consent-profile-"));
        cleanups.push(() => rm(dir, { recursive: true, force: true }));
        return dir;
      };
      let context = null;
      let g = new GoogleDouble();
      if (!t.options.own) {
        context = await browser.newContext({ serviceWorkers: "block" });
        await g.install(context, origin);
        doubles.push(g);
      }
      let error = null;
      try {
        await Promise.race([
          t.fn({ context, origin, g, launchPersistent, userDataDir }),
          new Promise((_, no) => setTimeout(() => no(new Error("timed out after 30s")), 30000)),
        ]);
        const foreign = doubles.flatMap((d) => d.foreign);
        check(foreign.length === 0, "no request left the machine other than the intercepted Google ones", foreign);
      } catch (e) {
        error = e;
      }
      if (context) await context.close();
      for (const cleanup of cleanups.reverse()) await cleanup();
      if (error) {
        failed++;
        console.log(`not ok - ${t.name}\n    ${String(error.message).replace(/\n/g, "\n    ")}`);
      } else {
        console.log(`ok - ${t.name}`);
      }
    }
  } finally {
    await browser.close();
    server.close();
  }
  console.log(`\n${executed - failed}/${executed} passed (stub gtag.js; intercepted network; see docs/consent-analytics-loading.md)`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
