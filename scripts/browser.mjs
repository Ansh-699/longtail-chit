// The website (the app's CHIT_WEB=1 web build) in a real browser, headless, at phone width.
//
// The website is read-only and reads three places from the browser: Chit's devnet service, Solana
// devnet's RPC and MagicBlock's rollup. Here each of them is answered from canned replies, so
// nothing reaches a network. The page is served under the site Worker's own page rules
// (mobile/web/serve.mjs, deploy/cloudflare/site.mjs), with the deployed Content-Security-Policy:
// a read the policy does not allow fails here.
//
//   pnpm test:browser                                 # builds mobile/dist/web when it is missing
//   WEB_DIR=deploy/cloudflare/public pnpm test:browser   # a build made elsewhere
//   SITE=http://127.0.0.1:8799 pnpm test:browser      # a server that is already running
//   CHIT_SCREENSHOTS=<directory> pnpm test:browser    # also saves a picture of each page there
//
// A build that exists is used as it is: after a change to the app, export it again first
// (cd mobile && pnpm export:web).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { generateKeyPairSigner, getAddressEncoder } from "@solana/kit";
import * as chit from "chit-client";
import { chromium } from "playwright";

const site = process.env.SITE || "http://127.0.0.1:8799";
const dir = resolve(process.env.WEB_DIR || "mobile/dist/web");

// The deployment the website is built for (mobile/app.json), and the three origins it reads.
const { extra } = JSON.parse(readFileSync("mobile/app.json", "utf8")).expo;
const [SERVICE, L1, L1_FALLBACK, ROLLUP] = [extra.serviceUrl, extra.l1RpcUrl, extra.l1RpcFallbackUrl, extra.rollupRpcUrl];
const PROGRAM = extra.programId;
const DELEGATION = "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh";
const fixture = JSON.parse(readFileSync("clients/chit/fixtures/chit.json", "utf8"));
const now = () => Math.floor(Date.now() / 1000);
const fresh = async () => (await generateKeyPairSigner()).address;

/**
 * A table as chitd creates one, for the program the website reads: the fixture's circle account (bytes
 * the program wrote) with its terms set to the hosted table's, no seat taken and a month to fill.
 */
async function formingTable(host) {
  const bytes = chit.fromHex(fixture.samples.circle.hex);
  const { fields: f } = chit.LAYOUTS.Circle;
  const view = new DataView(bytes.buffer);
  const id = BigInt(now() - 3_600);
  bytes.fill(0, f.seat);
  for (const [field, value] of [["status", chit.STATUS.forming], ["phase", 0], ["mode", chit.MODE.auction], ["sealing", chit.SEALING.commitReveal], ["seats", 0], ["seats_max", 3], ["round", 0], ["rounds", 0], ["flags", chit.CONSTANTS.circleFlags.practice], ["alt_index", chit.CONSTANTS.noAlt]]) bytes[f[field]] = value;
  view.setUint16(f.unit, 0, true);
  for (const [field, value] of [["id", id], ["contribution_units", 10_000_000n], ["stake", 5_000_000n], ["period", 120n], ["window", 120n], ["on_time", 60n], ["start_at", 0n], ["round_open_at", 0n], ["fill_deadline", id + 2_592_000n]]) view.setBigInt64(f[field], value, true);
  bytes.set(getAddressEncoder().encode(host), f.organiser);
  bytes.set(getAddressEncoder().encode(extra.practiceMint), f.mint);
  return { address: await chit.circlePda(PROGRAM, host, id), bytes };
}

const HOST = extra.hostAddress;
const BOTS = [await fresh(), await fresh()];
const table = await formingTable(HOST);
// A wallet with a repayment record (the fixture's organiser and its record account), and one without.
const recorded = fixture.inputs.organiser;
const stranger = await fresh();
const CLOSE_SIGNATURE = "5".repeat(88);

/** What the three origins answer. Each step below sets it, then loads a page. */
const world = {
  /** null: the service does not answer. */
  service: { table: null, recent: [] },
  /** Accounts on Solana devnet: address -> { owner, bytes }. */
  l1: new Map(),
  /** The first RPC refuses everything (429), so the second is asked. */
  firstRpcDown: false,
  /** A promise that holds every listing of the program's accounts (getProgramAccounts) until it resolves; null: answered at once. */
  listing: null,
  asked: { [SERVICE]: 0, [L1]: 0, [L1_FALLBACK]: 0, [ROLLUP]: 0 },
};
world.l1.set(await chit.recordPda(PROGRAM, recorded), { owner: PROGRAM, bytes: chit.fromHex(fixture.samples.record.hex) });

const served = (account) => (account ? { data: [Buffer.from(account.bytes).toString("base64"), "base64"], executable: false, lamports: 45_779_600, owner: account.owner, rentEpoch: 0, space: account.bytes.length } : null);
/** JSON-RPC as a devnet node answers it, from `accounts`. */
function rpc(accounts, { method, params, id }) {
  const reply = (result) => ({ jsonrpc: "2.0", id, result });
  if (method === "getMultipleAccounts") return reply({ context: { slot: 1 }, value: params[0].map((key) => served(accounts.get(key))) });
  if (method === "getProgramAccounts") {
    const [owner, { filters }] = params;
    const size = Number(filters.find((filter) => filter.dataSize !== undefined).dataSize);
    const tag = Buffer.from(filters.find((filter) => filter.memcmp).memcmp.bytes, "base64");
    return reply([...accounts].filter(([, account]) => account.owner === owner && account.bytes.length === size && tag.equals(Buffer.from(account.bytes.subarray(0, tag.length))))
      .map(([pubkey, account]) => ({ pubkey, account: { ...served(account), data: ["", "base64"] } })));
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
}
const status = () => ({
  service: "chitd",
  bots: BOTS,
  host: { enabled: true, key: HOST, table: world.service.table, hosted: world.service.table ? [world.service.table] : [], createdToday: 1, spentToday: 895_880, dailyBudget: 60_000_000, paused: false, terms: null, recent: world.service.recent },
  slots: [{ slot: 0, reporter: { lastLandedAt: now() - 12 } }],
});

let server, browser;
try {
  if (!process.env.SITE) {
    if (!existsSync(resolve(dir, "index.html"))) {
      execFileSync("pnpm", ["exec", "expo", "export", "--platform", "web", "--max-workers", "2", "--output-dir", dir], { cwd: "mobile", env: { ...process.env, CHIT_WEB: "1" }, stdio: "inherit" });
    }
    server = spawn(process.execPath, ["mobile/web/serve.mjs", "8799", dir], { stdio: ["ignore", "pipe", "inherit"] });
    const ready = await Promise.race([once(server.stdout, "data"), once(server, "exit").then(() => null)]);
    assert(ready, "Could not start the website. If it is already running, use SITE=http://127.0.0.1:8799 pnpm test:browser");
  }
  // Headless: Playwright's default. This script never opens a window.
  browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 840 }, serviceWorkers: "block" });
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  // A read the Content-Security-Policy refuses never reaches a route below: it shows here.
  page.on("console", (message) => { if (message.type() === "error" && /Content Security Policy|Refused to/.test(message.text())) errors.push(message.text()); });

  const cors = { "access-control-allow-origin": "*" };
  const json = (route, body, status = 200) => route.fulfill({ status, headers: cors, contentType: "application/json", body: JSON.stringify(body) });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = request.url().replace(/\/$/, "");
    if (new URL(url).origin === new URL(site).origin) return route.continue();
    if (url === `${SERVICE}/status`) {
      world.asked[SERVICE]++;
      return world.service ? json(route, status()) : json(route, { error: "bad gateway" }, 502);
    }
    if (url === L1 || url === L1_FALLBACK || url === ROLLUP) {
      world.asked[url]++;
      if (url === L1 && world.firstRpcDown) return json(route, { error: "rate limited" }, 429);
      if (request.postDataJSON().method === "getProgramAccounts") await world.listing;
      // The rollup holds nothing here: no circle is delegated, and no reference price is posted.
      return json(route, rpc(url === ROLLUP ? new Map() : world.l1, request.postDataJSON()));
    }
    errors.push("A request left the three origins: " + request.method() + " " + url);
    return route.abort();
  });

  // The visible one: a page opened by its address keeps the home page mounted, hidden, underneath.
  const text = (words, options = { exact: true }) => page.getByText(words, options).filter({ visible: true }).first().waitFor();
  /** Nothing on the page is a sample, and nothing offers a wallet: the website has none. */
  const honest = async (name) => {
    const body = await page.locator("body").innerText();
    assert(!/sample/i.test(body), name + " shows sample data");
    assert.equal(await page.getByRole("button", { name: /connect wallet/i }).count(), 0, name + " offers a wallet");
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), name + " overflows");
    if (process.env.CHIT_SCREENSHOTS) await page.screenshot({ path: resolve(process.env.CHIT_SCREENSHOTS, "web-" + name + ".png"), fullPage: true });
  };

  // 1. Nothing on devnet: the empty state, with the service up.
  const home = await page.goto(site);
  assert.equal(new URL(page.url()).pathname, "/", "the home page is the site's root");
  assert.match(home.headers()["content-security-policy"], /connect-src 'self' https:\/\/api\.ansht\.in https:\/\/rpc\.magicblock\.app https:\/\/api\.devnet\.solana\.com https:\/\/devnet-as\.magicblock\.app;/);
  await page.getByRole("heading", { name: "Chit on Solana devnet" }).waitFor();
  await text(/^Price feed updated \d+ s ago$/);
  await text("No circles on Solana devnet right now.");
  await text("No hosted table has finished yet.");
  await text(/This website is read-only\./);
  //    Where the Android builds are, and which file is which: true before a devnet build is published and after.
  await text("chit-devnet-universal.apk"); await text("chit-devnet-arm64.apk"); await text(/chit-practice-arm64\.apk is the earlier simulation, which does not talk to devnet\./);
  assert.equal(await page.getByRole("link", { name: "Android builds on GitHub" }).getAttribute("href"), "https://github.com/Ansh-699/longtail-chit/releases");
  //    The docs, in the header: a static page the browser loads, not a screen of the app.
  assert.deepEqual(await page.getByRole("link", { name: "Docs", exact: true }).evaluate((a) => [a.getAttribute("href"), a.target]), ["/docs", "_self"]);
  await honest("empty");
  assert(world.asked[SERVICE] > 0 && world.asked[L1] > 0 && world.asked[L1_FALLBACK] === 0, "the page read the service and the first RPC only");

  // 2. The service does not answer: the page says so and still reads Solana.
  world.service = null;
  await page.reload();
  await text("Chit’s devnet service is not responding");
  await text("Not available while Chit’s devnet service is not responding.");
  await text("No circles on Solana devnet right now.");

  // 3. One forming table, hosted by the service, and one table that finished.
  world.service = { table: table.address, recent: [{ circle: await fresh(), rounds: 3, closedAt: 1_797_244_203, closeSignature: CLOSE_SIGNATURE }] };
  world.l1.set(table.address, { owner: PROGRAM, bytes: table.bytes });
  await page.reload();
  const card = page.getByRole("link", { name: /^Circle .+, 0 of 3 seats$/ });
  await card.waitFor();
  assert.equal(await card.count(), 1, "one circle is listed");
  await text("Hosted by Chit's devnet service · 0 of 3 seats");
  await text("Open table · join it from the Android app");
  await text(/3 seats · 2-minute rounds · 2 bots/);
  await text(/Test tokens with no value · No Seeker check and no repayment record/);
  await text(/· 3 rounds$/);
  await text("Closed 2026-12-14 10:30 UTC");
  assert.equal(await page.getByRole("link", { name: "Closing transaction on Solana Explorer" }).getAttribute("href"), `https://explorer.solana.com/tx/${CLOSE_SIGNATURE}?cluster=devnet`);
  await honest("table");

  //    The open table is on the page before the listing of every circle answers: the service names it,
  //    and it is read by its address. A public RPC takes several seconds over the listing.
  let answer;
  world.listing = new Promise((resolve) => (answer = resolve));
  await page.reload();
  await card.waitFor();
  await text("Reading the other circles on Solana devnet…");
  await text("Open table · join it from the Android app");
  answer();
  world.listing = null;
  await page.getByText("Reading the other circles on Solana devnet…").waitFor({ state: "detached" });
  assert.equal(await card.count(), 1, "the table is listed once after the listing answered");

  //    Its page: the seats and the rounds, read-only.
  await card.click();
  await page.waitForURL(`${site}/circle/${table.address}`);
  await text("Members");
  assert.equal(await page.getByText("Open seat", { exact: true }).count(), 3);
  await text("No round has settled yet.");
  await text("On Solana devnet.");
  await honest("circle");
  assert.equal(await page.getByRole("button", { name: /join|pay|bid|deposit|top up|withdraw|start/i }).count(), 0, "a circle's page offers no action");
  //    The same page loaded by its address, and an address with no circle.
  await page.goto(`${site}/circle/${table.address}`);
  await text("Members");
  await page.goto(`${site}/circle/${stranger}`);
  await text("No circle at this address on Solana devnet.");

  //    The first RPC refusing every request: the second one serves the same page.
  world.firstRpcDown = true;
  await page.goto(site);
  await card.waitFor();
  assert(world.asked[L1_FALLBACK] > 0, "the second RPC was asked");
  world.firstRpcDown = false;

  // 4. A record lookup: something that is not an address, a wallet with no record, a wallet with one.
  const wallet = page.getByRole("textbox", { name: "Wallet address" });
  const look = () => page.getByRole("button", { name: "Look up record", exact: true }).click();
  await wallet.fill("not-an-address");
  await look();
  await text("That is not a Solana wallet address.");
  await wallet.fill(stranger);
  await look();
  await text(`No repayment record for ${stranger.slice(0, 4)}…${stranger.slice(-4)} on Solana devnet.`);
  await wallet.fill(recorded);
  await look();
  await text("1 circle finished");
  await honest("record");
  //    The record page is the same lookup.
  await page.goto(site + "/record");
  await page.getByRole("heading", { name: "Repayment records" }).waitFor();
  await page.getByRole("textbox", { name: "Wallet address" }).fill(stranger);
  await look();
  await text(/^No repayment record for /);
  await honest("record-page");

  // 5. The tutorial: the old addresses move to it, and it says it is simulated.
  for (const old of ["/practice", "/join"]) {
    const moved = await page.request.get(site + old, { maxRedirects: 0 });
    assert.deepEqual([old, moved.status(), moved.headers().location], [old, 302, site + "/tutorial"]);
  }
  await page.goto(site);
  await page.getByRole("button", { name: "How a circle works (simulated tutorial)", exact: true }).click();
  await page.waitForURL(site + "/tutorial");
  await text(/Tutorial · simulated on this device · nothing is sent to Solana/);
  //    A bid on devnet is hidden by commit and reveal, so the tutorial does not call it private.
  await text("Bid sealed until the reveal");
  assert(!/\bprivate\b/i.test(await page.locator("body").innerText()), "the tutorial calls something private");
  await honest("tutorial");

  // 6. Pages the website does not have: each answers 404 with a page that says so and leads home. And writes it does not take.
  for (const path of ["/settings", "/create", "/plan", "/.env"]) assert.equal((await page.request.get(site + path)).status(), 404, path);
  const absent = await page.goto(site + "/settings");
  assert.equal(absent.status(), 404);
  await page.getByRole("heading", { name: "This page does not exist" }).waitFor();
  await honest("not-found");
  await page.getByRole("link", { name: "Chit on Solana devnet" }).click();
  await page.waitForURL(site + "/");
  await page.getByRole("heading", { name: "Chit on Solana devnet" }).waitFor();
  assert.equal((await page.request.post(site + "/")).status(), 405);

  // 7. The docs page, when the build holds it (the deploy step writes it after the export: scripts/docs-site.py).
  if (existsSync(resolve(dir, "docs/index.html"))) {
    const docs = await page.goto(site + "/docs");
    assert.equal(docs.status(), 200);
    assert.match(docs.headers()["content-security-policy"], /script-src 'self'/);
    await page.getByRole("heading", { name: "Chit docs", exact: true }).waitFor();
    const diagrams = await page.locator("figure.diagram img").all();
    assert(diagrams.length > 0, "the docs page shows no diagram");
    for (const image of diagrams) {
      const src = await image.getAttribute("src");
      assert.equal((await page.request.get(site + src)).headers()["content-type"], "image/svg+xml", src);
      // The images load lazily: brought into view, each must decode.
      await image.scrollIntoViewIfNeeded();
      await image.evaluate((element) => element.decode());
    }
    await honest("docs");
  }

  assert.deepEqual(errors, []);
  console.log("Chit's website passed at 390px against canned devnet replies: empty state, service down, one forming table and its page, the open table drawn before the listing answers, the second RPC, record lookups, the tutorial link, the not-found page, the docs page when the build holds it, and no sample data or wallet anywhere.");
} finally {
  server?.kill();
  await browser?.close();
}
