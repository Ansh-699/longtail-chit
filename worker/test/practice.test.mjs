import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixture } from "./helpers.ts";
import { unitsFrom } from "../src/coingecko.ts";

const site = "https://chit.ansht.in/v1/units";
const env = { COINGECKO_API_KEY: "test-server-only" };
const at = 1_796_817_600;
let raw, cache, upstream, request;

beforeEach(async () => {
  vi.resetModules();
  const { default: handler } = await import("../../deploy/cloudflare/worker.mjs");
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
