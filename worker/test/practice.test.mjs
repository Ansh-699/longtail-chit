import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { faucetKey, fixture } from "./helpers.ts";
import { unitsFrom } from "../src/coingecko.ts";
import { DEVNET_GENESIS } from "../src/faucet.ts";

const site = "https://chit.ansht.in/v1/units";
const env = { COINGECKO_API_KEY: "test-server-only" };
const at = 1_796_817_600;
let raw, cache, upstream, request, handler, module;

beforeEach(async () => {
  vi.resetModules();
  module = await import("../../deploy/cloudflare/worker.mjs");
  handler = module.default;
  request = (method = "GET", query = "", config = env) => handler.fetch(new Request(site + query, {method}), config);
  vi.useFakeTimers({toFake: ["Date"]});
  vi.setSystemTime(at * 1000);
  raw = fixture("simple_price_units.sample.json");
  upstream = vi.fn(async () => Response.json(raw));
  let entry;
  cache = {
    match: vi.fn(async () => entry?.clone()),
    put: vi.fn(async (_key, value) => { entry = value; }),
  };
  vi.stubGlobal("caches", {default: cache});
  vi.stubGlobal("fetch", upstream);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("public practice prices", () => {
  it("requests one fixed basket, excludes private inputs and caches only the five converted units", async () => {
    const [first, second] = await Promise.all([request("GET", "?ids=ignored"), request()]);
    expect(first.headers.get("cache-control")).toContain("no-store");
    expect(await first.json()).toEqual(unitsFrom(raw));
    expect(await second.json()).toEqual(unitsFrom(raw));
    const head = await request("HEAD");
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0];
    expect(url).toBe("https://pro-api.coingecko.com/api/v3/simple/price?ids=usd-coin,bitcoin,pax-gold&vs_currencies=usd,inr,ngn&include_last_updated_at=true");
    expect(init.headers["x-cg-pro-api-key"]).toBe(env.COINGECKO_API_KEY);
    expect(init.redirect).toBe("manual");
    const [key, entry] = cache.put.mock.calls[0];
    expect(key).toBe(site);
    expect(entry.headers.get("cache-control")).toContain("max-age=120");
    expect(await entry.json()).toEqual(unitsFrom(raw));
  });

  it("limits cache life to the remaining freshness window and rejects expired cached rates", async () => {
    raw.bitcoin.last_updated_at = at - 298;
    expect((await request()).status).toBe(200);
    expect(cache.put.mock.calls[0][1].headers.get("cache-control")).toContain("max-age=2");
    vi.setSystemTime((at + 2) * 1000);
    expect((await request()).status).toBe(503);
    expect(upstream).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["stale", "bitcoin", "last_updated_at", at - 300],
    ["future", "pax-gold", "last_updated_at", at + 31],
    ["incomplete", "usd-coin", "inr", null],
    ["nonpositive", "bitcoin", "usd", 0],
    ["out of range", "usd-coin", "ngn", 1e-25],
  ])("rejects a %s source without caching a response", async (_case, id, field, value) => {
    raw[id][field] = value;
    const reply = await request();
    expect(reply.status).toBe(503);
    expect(await reply.json()).toEqual({error: "Rates unavailable"});
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("fails closed without credentials and rejects writes", async () => {
    expect((await request("GET", "", {})).status).toBe(503);
    expect((await request("POST")).status).toBe(405);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("respects Retry-After and does not expose upstream error bodies", async () => {
    upstream.mockResolvedValueOnce(new Response(env.COINGECKO_API_KEY, {status: 429, headers: {"Retry-After": "45"}}));
    const reply = await request();
    expect(reply.status).toBe(503);
    expect(await reply.json()).toEqual({error: "Rates unavailable"});
    vi.setSystemTime((at + 44) * 1000);
    expect((await request()).status).toBe(503);
    expect(upstream).toHaveBeenCalledTimes(1);
    vi.setSystemTime((at + 45) * 1000);
    expect((await request()).status).toBe(200);
  });
});

describe("the faucet on the site Worker", () => {
  const faucet = (method, config, init = {}) => handler.fetch(new Request("https://chit.ansht.in/v1/faucet", {method, ...init}), config);
  const post = (config, wallet) => faucet("POST", config, {headers: {"cf-connecting-ip": "203.0.113.7"}, body: JSON.stringify({wallet})});

  it("is not open until its secrets and bindings exist, and leaves the rest of the site as it was", async () => {
    for (const config of [env, {...env, FAUCET_KEYPAIR_JSON: (await faucetKey()).json, HELIUS_RPC_URL: "https://rpc.example"}]) {
      for (const reply of [await faucet("GET", config), await post(config, "11111111111111111111111111111112")]) {
        expect(reply.status).toBe(503);
        expect(reply.headers.get("access-control-allow-origin")).toBe(null);
        expect(await reply.json()).toEqual({error: "The faucet is not open yet."});
      }
    }
    expect((await request("POST")).status).toBe(405);
    expect((await handler.fetch(new Request("https://chit.ansht.in/", {method: "POST"}), env)).headers.get("allow")).toBe("GET, HEAD");
    expect((await handler.fetch(new Request("https://chit.ansht.in/v1/faucet/"), env)).status).toBe(404);
    expect((await request()).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("serves the faucet's routes once it is configured, and nothing but GET and POST", async () => {
    const key = await faucetKey();
    const today = {members: 3, membersCap: 10, ci: 0, ciCap: 20};
    const config = {
      ...env,
      FAUCET_KEYPAIR_JSON: key.json,
      HELIUS_RPC_URL: "https://rpc.example/?api-key=not-a-real-key",
      PRACTICE_MINT: "5sYiBVVjatb6gm8MukVScD91yQPWVRwo4Tjp2rSJCWwa",
      FAUCET_LEDGER: {idFromName: name => name, get: () => ({fetch: async () => Response.json(today)})},
      FAUCET_LIMIT: {limit: async () => ({success: true})},
    };
    // The node says it is devnet before it is asked for the faucet's accounts.
    upstream.mockImplementation(async (_url, init) => Response.json({jsonrpc: "2.0", id: 1, result: JSON.parse(init.body).method === "getGenesisHash"
      ? DEVNET_GENESIS
      : {value: [{lamports: 200_000_000, owner: "11111111111111111111111111111111", data: ["", "base64"]}, null]}}));
    const reply = await faucet("GET", config);
    expect([reply.status, reply.headers.get("cache-control"), reply.headers.get("x-content-type-options")]).toEqual([200, "public, max-age=15", "nosniff"]);
    expect(await reply.json()).toEqual({address: key.address, lamports: 200_000_000, tokens: 0, dripsToday: 3, dailyCap: 10});
    expect(upstream.mock.calls.map(([url, init]) => [url, JSON.parse(init.body).method])).toEqual([[config.HELIUS_RPC_URL, "getGenesisHash"], [config.HELIUS_RPC_URL, "getMultipleAccounts"]]);

    const refused = await post(config, "not-an-address");
    expect([refused.status, await refused.json()]).toEqual([400, {error: "That is not a Solana wallet address."}]);
    for (const method of ["PUT", "DELETE", "OPTIONS", "HEAD"]) {
      const other = await faucet(method, config);
      expect([other.status, other.headers.get("allow"), other.headers.get("access-control-allow-origin")]).toEqual([405, "GET, POST", null]);
    }
    expect(typeof module.FaucetLedger).toBe("function");
  });
});

describe("the website's pages", () => {
  const table = "Ab8S1i9WWBYvVAZthjRd75YPyGnPMZ4QN5p8UKh5JHMX";
  let assets, page;
  beforeEach(() => {
    assets = {fetch: vi.fn(async asked => new Response("file " + new URL(asked.url).pathname, {headers: {"content-type": "text/html"}}))};
    page = (path, method = "GET") => handler.fetch(new Request("https://chit.ansht.in" + path, {method}), {...env, ASSETS: assets});
  });

  it("serves the app at the root and at each of its pages, uncached, under a policy naming the four origins it may read", async () => {
    for (const path of ["/", "/tutorial", "/record", "/record/", "/circle/" + table, "/?from=elsewhere"]) {
      const reply = await page(path);
      expect([path, reply.status, await reply.text()]).toEqual([path, 200, "file /index.html"]);
      expect(reply.headers.get("cache-control")).toBe("no-store, no-transform");
      expect(reply.headers.get("location")).toBe(null);
      expect([reply.headers.get("x-content-type-options"), reply.headers.get("referrer-policy")]).toEqual(["nosniff", "no-referrer"]);
      const policy = reply.headers.get("content-security-policy").split("; ");
      // Its own origin, chitd, the two public devnet RPCs and MagicBlock's rollup. Nothing else, and no script but its own.
      expect(policy).toContain("connect-src 'self' https://api.ansht.in https://rpc.magicblock.app https://api.devnet.solana.com https://devnet-as.magicblock.app");
      expect(policy).toEqual(expect.arrayContaining(["default-src 'self'", "script-src 'self'", "frame-ancestors 'none'", "object-src 'none'"]));
    }
    expect((await page("/", "HEAD")).status).toBe(200);
  });

  it("moves the old /practice and /join addresses to the tutorial, and the root no longer redirects", async () => {
    for (const path of ["/practice", "/practice/", "/join", "/join?c=CHIT-5-10-AUCTION"]) {
      const reply = await page(path);
      // The query, if any, travels with it.
      expect([path, reply.status, reply.headers.get("location"), reply.headers.get("cache-control")]).toEqual([path, 302, "https://chit.ansht.in/tutorial" + path.replace(/^[^?]*/, ""), "no-store, no-transform"]);
    }
    expect(assets.fetch).not.toHaveBeenCalled();
    expect((await page("/")).status).toBe(200);
  });

  it("has no other page: the app's wallet screens are not part of the website, and an unknown address says so with the way home", async () => {
    for (const path of ["/settings", "/create", "/plan", "/(tabs)", "/circle/not-an-address", "/circle/" + table + "/more", "/index.html", "/.env", "/metadata.json", "/.well-known/assetlinks.json"]) {
      const reply = await page(path);
      expect([path, reply.status, reply.headers.get("content-type"), reply.headers.get("cache-control")]).toEqual([path, 404, "text/html; charset=utf-8", "no-store, no-transform"]);
      // The page runs under the site's own policy and needs none of it relaxed: no script, one font from this origin.
      expect(reply.headers.get("content-security-policy")).toContain("script-src 'self'");
      const body = await reply.text();
      expect(body).toContain("<h1>This page does not exist</h1>");
      expect(body).toContain('<a href="/">Chit on Solana devnet</a>');
      expect(body).not.toMatch(/<script|https?:/);
    }
    expect(await (await page("/settings", "HEAD")).text()).toBe("");
    expect(assets.fetch).not.toHaveBeenCalled();
    expect((await page("/%E0%A4%A")).status).toBe(400);
    for (const method of ["POST", "PUT", "DELETE"]) {
      const reply = await page("/", method);
      expect([reply.status, reply.headers.get("allow")]).toEqual([405, "GET, HEAD"]);
    }
  });

  it("serves the build's own files for a year", async () => {
    for (const path of ["/_expo/static/js/web/entry-0f3a.js", "/_expo/static/css/web-9c1d.css", "/assets/assets/icon.4f2a.png", "/outfit-5.3.1.woff2", "/Outfit-OFL.txt"]) {
      const reply = await page(path);
      expect([reply.status, await reply.text(), reply.headers.get("cache-control")]).toEqual([200, "file " + path, "public, max-age=31536000, immutable"]);
    }
    // The icon's name never changes, so it is kept for a day only.
    const icon = await page("/favicon.png");
    expect([icon.status, await icon.text(), icon.headers.get("cache-control")]).toEqual([200, "file /favicon.png", "public, max-age=86400"]);
    expect((await page("/_expo/static/js/web/../../../.env")).status).toBe(404);
    expect((await page("/favicon.ico")).status).toBe(204);
  });
});
