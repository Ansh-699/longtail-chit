// The website as it is served, in a real browser, against the real Solana devnet. Nothing is mocked:
// the page reads Chit's devnet service, the devnet RPC and MagicBlock's rollup itself, under the
// Content-Security-Policy it is served with, and this script compares what it shows with what the
// service says.
//
//   node deploy/cloudflare/verify.mjs https://chit.ansht.in     # after a deployment
//   node deploy/cloudflare/verify.mjs http://127.0.0.1:8799 --pages
//       # a local build behind mobile/web/serve.mjs, which has no /v1 routes: pages only
import { chromium } from "playwright";
import assert from "node:assert/strict";
import { policy, reads } from "./site.mjs";

const origin = (process.argv[2] || "http://127.0.0.1:8925").replace(/\/$/, "");
const pagesOnly = process.argv.includes("--pages");
const service = "https://api.ansht.in/chit";
// Speed Brain can decline speculative requests for pages marked no-store.
const refusedPrefetch = r => r.status() === 503 && r.headers()["cf-speculation-refused"] !== undefined
    && r.request().headers()["sec-purpose"] === "prefetch";
// An address that is valid and has no record: the System Program's.
const nobody = "11111111111111111111111111111111";

const browser = await chromium.launch({channel: process.env.CHROME_CHANNEL || "chrome", headless: true});
const errors = [];
try {
    const page = await browser.newPage({viewport: {width: 390, height: 850}, serviceWorkers: "block"});
    page.setDefaultTimeout(60000);
    page.on("pageerror", e => errors.push(e.message));
    page.on("console", m => { if (m.type() === "error" && /Content Security Policy|Refused to/.test(m.text())) errors.push(m.text()); });
    // Every answer from the site itself is a success; the public RPCs may refuse a burst, and the page then asks the other.
    // With --pages the server has no /v1 routes, so the tutorial's price request finds nothing.
    const expected = r => refusedPrefetch(r) || pagesOnly && new URL(r.url()).pathname.startsWith("/v1/");
    page.on("response", r => { if (new URL(r.url()).origin === origin && r.status() >= 400 && !expected(r)) errors.push(r.status() + " " + r.url()); });
    const asked = new Set();
    await page.route("**/*", r => {
      const to = new URL(r.request().url()).origin;
      asked.add(to);
      if (to === origin || reads.includes(to)) return r.continue();
      errors.push("Unexpected external URL: " + r.request().url());
      return r.abort();
    });
    // The visible one: a page opened by its address keeps the home page mounted, hidden, underneath.
    const text = (name, options = {exact: true}) => page.getByText(name, options).filter({visible: true}).first().waitFor();
    const honest = async name => {
      assert(!/sample/i.test(await page.locator("body").innerText()), name + " shows sample data");
      assert.equal(await page.getByRole("button", {name: /connect wallet/i}).count(), 0, name + " offers a wallet");
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + " overflows");
    };

    // The Worker's own routes: unit prices and the devnet faucet.
    if (!pagesOnly) {
      const units = await page.request.get(origin + "/v1/units");
      assert.equal(units.status(), 200, "The site Worker needs a working CoinGecko Pro key.");
      assert.match(units.headers()["cache-control"], /no-store/);
      assert.deepEqual((await units.json()).units.map(u => u.code), ["USD", "INR", "NGN", "XAU-G", "BTC"]);
      const faucet = await page.request.get(origin + "/v1/faucet");
      assert.equal(faucet.status(), 200, "The faucet must be open and able to read devnet: " + await faucet.text());
      assert.match((await faucet.json()).address, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    }

    // What the service says now, asked from here, to compare the page with.
    const said = await fetch(service + "/status").then(r => r.ok ? r.json() : null).catch(() => null);
    const up = said?.service === "chitd";

    // The home page: at the root, with no redirect, under the policy that names the four origins.
    const home = await page.goto(origin + "/", {waitUntil: "domcontentloaded"});
    assert.equal(home.status(), 200);
    assert.equal(new URL(page.url()).pathname, "/");
    assert.equal(home.headers()["content-security-policy"], policy);
    assert.match(home.headers()["cache-control"], /no-store/);
    await page.getByRole("heading", {name: "Chit on Solana devnet"}).waitFor();
    await text(/This website is read-only\./);
    await text(up ? /^Price feed updated \d+ s ago$/ : "Chit’s devnet service is not responding");

    // The circles on devnet: cards or the empty state, never a failed read.
    const cards = page.getByRole("link", {name: /^Circle /});
    await cards.or(page.getByText("No circles on Solana devnet right now.")).first().waitFor();
    assert.equal(await page.getByText("Could not read Solana devnet.").count(), 0);
    const table = up ? said.host?.table : null;
    if (table) {
      await text("Open table · join it from the Android app");
      await text(/No Seeker check and no repayment record/);
    }
    if (up) await (said.host?.recent?.length ? page.getByRole("link", {name: "Closing transaction on Solana Explorer"}).first().waitFor() : text("No hosted table has finished yet."));
    await honest("the home page");

    // The docs: a static page beside the app, under the same policy, and each of its diagrams.
    assert.equal(await page.getByRole("link", {name: "Docs", exact: true}).first().getAttribute("href"), "/docs");
    const docs = await page.request.get(origin + "/docs");
    assert.deepEqual([docs.status(), docs.headers()["content-security-policy"]], [200, policy]);
    const diagrams = new Set([...(await docs.text()).matchAll(/src="(\/docs\/diagrams\/[\w-]+\.svg)"/g)].map(m => m[1]));
    assert(diagrams.size > 0, "the docs page shows no diagram");
    for (const svg of diagrams) assert.equal((await page.request.get(origin + svg)).headers()["content-type"], "image/svg+xml", svg);

    // A record lookup that finds nothing.
    await page.getByRole("textbox", {name: "Wallet address"}).fill(nobody);
    await page.getByRole("button", {name: "Look up record", exact: true}).click();
    await text("No repayment record for 1111…1111 on Solana devnet.");

    // The open table's own page, loaded by its address.
    if (table) {
      await page.goto(origin + "/circle/" + table, {waitUntil: "domcontentloaded"});
      await text("Members");
      await text(/^Hosted by Chit's devnet service · /);
      await honest("the circle's page");
    }
    await page.goto(origin + "/record", {waitUntil: "domcontentloaded"});
    await page.getByRole("heading", {name: "Repayment records"}).waitFor();

    // The simulation is the tutorial now, and says what it is. Its two old addresses move to it.
    for (const old of ["/practice", "/join"]) {
      const moved = await page.request.get(origin + old, {maxRedirects: 0});
      assert.deepEqual([old, moved.status(), moved.headers().location], [old, 302, origin + "/tutorial"]);
    }
    await page.goto(origin + "/practice", {waitUntil: "domcontentloaded"});
    assert.equal(new URL(page.url()).pathname, "/tutorial");
    await text(/Tutorial · simulated on this device · nothing is sent to Solana/);
    await honest("the tutorial");

    // An address the website does not have answers 404 with a page that leads home. No app link file is served:
    // the devnet APK is signed with the template test key.
    for (const path of ["/.env", "/settings", "/create", "/.well-known/assetlinks.json"]) {
      const absent = await page.request.get(origin + path);
      assert.equal(absent.status(), 404, path);
      assert.match(await absent.text(), /<a href="\/">Chit on Solana devnet<\/a>/, path);
    }
    // The icon a wallet shows beside the app's name when it asks to connect.
    const icon = await page.request.get(origin + "/favicon.png");
    assert.deepEqual([icon.status(), icon.headers()["content-type"]], [200, "image/png"]);
    assert.equal((await page.request.post(origin + "/")).status(), 405);
    // The page read the service and a devnet RPC itself, from the browser.
    assert(asked.has("https://api.ansht.in"), "the page did not ask Chit's devnet service");
    assert(asked.has("https://rpc.magicblock.app") || asked.has("https://api.devnet.solana.com"), "the page did not ask a devnet RPC");
    assert.deepEqual(errors, []);
    console.log("PASS", origin, pagesOnly ? "(pages only)" : "units, faucet,", "home at the root, the docs page, service line, " + (table ? "the open table and its page" : "circles") + ", record lookup, tutorial redirect, policy, origins asked:", [...asked].filter(to => to !== origin).join(" "));
} finally {
    if (errors.length) console.error(errors.slice(0, 5));
    await browser.close();
}
