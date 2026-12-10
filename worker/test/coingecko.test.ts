import { beforeEach, describe, expect, it } from "vitest";

import * as cg from "../src/coingecko.ts";
import { fakeFetch, fixture, NOW } from "./helpers.ts";

// Invented values in the shape `simple/price` returns; the same file the
// Rust service is tested on.
const recorded = fixture("simple_price_units.sample.json");
const KEY = "CG-test-key-not-real";

beforeEach(() => cg.forget());

describe("units", () => {
  it("turns one response into USDC per unit", () => {
    const body = cg.unitsFrom(recorded);
    // The oldest of the three update times.
    expect(body.asOf).toBe(1_796_817_590);
    expect(body.attribution).toEqual([{ text: "Data by CoinGecko API", url: "https://www.coingecko.com/en/api" }]);
    expect(body.units.map((u) => [u.slot, u.code])).toEqual([
      [0, "USD"],
      [1, "INR"],
      [2, "NGN"],
      [3, "XAU-G"],
      [4, "BTC"],
    ]);
    const value = Object.fromEntries(body.units.map((u) => [u.code, u.usdcPerUnit]));
    expect(value.USD).toBeCloseTo(1 / 1.0002, 12);
    expect(value.INR).toBeCloseTo(1 / 84, 12);
    expect(value.NGN).toBeCloseTo(1 / 1500, 12);
    // 3,110.34768 dollars an ounce is 100 dollars a gram.
    expect(value["XAU-G"]).toBeCloseTo(100 / 1.0002, 9);
    expect(value.BTC).toBeCloseTo(60000 / 1.0002, 6);
  });

  it("refuses a response with a missing or zero number", () => {
    const broken = structuredClone(recorded);
    broken["usd-coin"].ngn = null;
    expect(() => cg.unitsFrom(broken)).toThrow("unusable");
    broken["usd-coin"].ngn = 0;
    expect(() => cg.unitsFrom(broken)).toThrow("unusable");
    expect(() => cg.unitsFrom({})).toThrow("unusable");
  });

  it("asks CoinGecko once a minute, with the key in a header only", async () => {
    const fetcher = fakeFetch(() => recorded);
    const env = { COINGECKO_PLAN: "demo", COINGECKO_API_KEY: KEY };
    const first = await cg.units(env, fetcher, NOW);
    await cg.units(env, fetcher, NOW + cg.UNITS_TTL_S - 1);
    expect(fetcher.calls.length).toBe(1);
    await cg.units(env, fetcher, NOW + cg.UNITS_TTL_S);
    expect(fetcher.calls.length).toBe(2);
    const { url, init } = fetcher.calls[0];
    expect(url).toBe("https://api.coingecko.com/api/v3/simple/price?ids=usd-coin,bitcoin,pax-gold&vs_currencies=usd,inr,ngn&include_last_updated_at=true");
    expect(url).not.toContain(KEY);
    expect((init?.headers as Record<string, string>)["x-cg-demo-api-key"]).toBe(KEY);
    expect((init?.headers as Record<string, string>)["user-agent"]).toBe(cg.USER_AGENT);
    expect(JSON.stringify(first)).not.toContain(KEY);
  });

  it("reports a refusal by its status and nothing else", async () => {
    const fetcher = fakeFetch(() => new Response(`{"error":"bad key ${KEY}"}`, { status: 429 }));
    await expect(cg.units({ COINGECKO_API_KEY: KEY }, fetcher, NOW)).rejects.toThrow(/^CoinGecko answered 429$/);
    // A failure is not cached.
    await expect(cg.units({ COINGECKO_API_KEY: KEY }, fetcher, NOW)).rejects.toThrow();
    expect(fetcher.calls.length).toBe(2);
  });
});

describe("the plan", () => {
  it("picks the endpoint and the header", () => {
    expect(cg.plan({})).toEqual({ base: "https://api.coingecko.com/api/v3/", headers: {} });
    expect(cg.plan({ COINGECKO_API_KEY: KEY }).headers).toEqual({ "x-cg-demo-api-key": KEY });
    expect(cg.plan({ COINGECKO_PLAN: "pro", COINGECKO_API_KEY: KEY })).toEqual({ base: "https://pro-api.coingecko.com/api/v3/", headers: { "x-cg-pro-api-key": KEY } });
    // The public plan sends no key even when one is set; a plan without a key falls back to it.
    expect(cg.plan({ COINGECKO_PLAN: "public", COINGECKO_API_KEY: KEY }).headers).toEqual({});
    expect(cg.plan({ COINGECKO_PLAN: "pro" }).headers).toEqual({});
  });
});

describe("tokens", () => {
  // Invented values in the shapes the onchain endpoints return (checked live by test/live.test.ts).
  const pool = fixture("onchain_pool.sample.json").data[0];
  const info = fixture("onchain_token_info.sample.json").data.attributes;
  const MINT = info.address;
  const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const withAttributes = (extra: Record<string, unknown>) => ({ ...pool, attributes: { ...pool.attributes, ...extra } });

  it("prices a token for a 100 dollar sale and says whether it can be accepted", () => {
    const body = cg.tokenFrom(MINT, pool, info);
    expect(body.sellable).toBe(true);
    expect(body.reasons).toEqual([]);
    expect(body.priceUsd).toBe(0.02104);
    // 0.02104 * 420600.25 / (421400.25 + 100), as the Rust reporter computes it.
    expect(body.salePriceUsd).toBeCloseTo((0.02104 * 420600.25) / (421400.25 + 100), 12);
    expect(body.salePriceUsd).toBeCloseTo(0.0209950748, 9);
    expect(body.otherSideUsd).toBe(420600.25);
    // Pool and token data come from the onchain endpoints: GeckoTerminal is credited too.
    expect(body.attribution).toEqual([
      { text: "Data by CoinGecko API", url: "https://www.coingecko.com/en/api" },
      { text: "On-chain data provided by GeckoTerminal", url: "https://www.geckoterminal.com" },
    ]);
  });

  it("prices a token on its own side of the pool", () => {
    // USDC is this pool's quote token: 0.9999 * 421400.25 / (420600.25 + 100), as in Rust.
    const quote = cg.tokenFrom(USDC, pool, info);
    expect(quote.priceUsd).toBe(0.9999);
    expect(quote.salePriceUsd).toBeCloseTo(1.001563726, 8);
    expect(quote.otherSideUsd).toBe(421400.25);
    // A pool that does not hold the token prices nothing.
    expect(cg.tokenFrom("Unrelated1111", pool, info)).toMatchObject({ priceUsd: null, salePriceUsd: null, sellable: false, reasons: ["no pool data"] });
  });

  it("refuses a thin pool, a freezable mint, an unknown one and a token with no pool", () => {
    expect(cg.tokenFrom(MINT, withAttributes({ quote_token_liquidity_usd: "9999" }), info).reasons).toEqual(["the pool is too thin"]);
    expect(cg.tokenFrom(MINT, pool, { ...info, freeze_authority: "yes" }).sellable).toBe(false);
    expect(cg.tokenFrom(MINT, pool, undefined).sellable).toBe(false);
    const none = cg.tokenFrom(MINT, undefined, undefined);
    expect([none.sellable, none.salePriceUsd, none.reasons.length]).toEqual([false, null, 2]);
    // Without the composition there is no sale price.
    expect(cg.tokenFrom(MINT, { ...pool, attributes: { base_token_price_usd: "0.02" } }, info).salePriceUsd).toBeNull();
  });

  it("looks up the pool configured for the mint and caches the answer", async () => {
    const fetcher = fakeFetch((url) => (url.includes("/pools/multi/") ? { data: [pool] } : { data: { attributes: info } }));
    const env = { TOKEN_POOLS: `${MINT}:PooL111111111111111111111111111111111111111, other:pool2` };
    const body = await cg.token(env, fetcher, NOW, MINT);
    expect(body.sellable).toBe(true);
    expect(fetcher.calls.map((c) => c.url)).toEqual([
      "https://api.coingecko.com/api/v3/onchain/networks/solana/pools/multi/PooL111111111111111111111111111111111111111?include_composition=true",
      `https://api.coingecko.com/api/v3/onchain/networks/solana/tokens/${MINT}/info`,
    ]);
    await cg.token(env, fetcher, NOW + cg.TOKEN_TTL_S - 1, MINT);
    expect(fetcher.calls.length).toBe(2);
    // A mint nobody configured costs no call and is not accepted.
    const unknown = await cg.token(env, fetcher, NOW, "SomeOtherMint1111111111111111111111111111111");
    expect([unknown.sellable, fetcher.calls.length]).toEqual([false, 2]);
    expect([...cg.poolsFrom(" a:b , c:d,, e ").entries()]).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
  });

  it("keeps nothing longer than five minutes", () => {
    expect(Math.max(cg.UNITS_TTL_S, cg.TOKEN_TTL_S)).toBeLessThanOrEqual(300);
  });
});

describe("the service pass-through", () => {
  it("allows three kinds of path and nothing else", () => {
    for (const path of ["simple/price", "onchain/networks/solana/pools/multi/PooL1,PooL2", `onchain/networks/solana/tokens/So11111111111111111111111111111111111111112/info`]) expect(cg.allowed(path), path).toBe(true);
    for (const path of ["", "coins/markets", "simple/price/../key", "onchain/networks/eth/pools/multi/x", "onchain/networks/solana/pools/multi/", "simple/price?x", "onchain/networks/solana/tokens/a/b/info", "key", "/simple/price"])
      expect(cg.allowed(path), path).toBe(false);
  });

  it("forwards the query and refuses a path that is not listed", async () => {
    const fetcher = fakeFetch(() => ({ ok: 1 }));
    expect(await cg.proxy({}, fetcher, "simple/price", "ids=bitcoin&vs_currencies=usd")).toEqual({ ok: 1 });
    expect(fetcher.calls[0].url).toBe("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd");
    await expect(cg.proxy({}, fetcher, "key", "")).rejects.toThrow("not allowed");
    expect(fetcher.calls.length).toBe(1);
  });
});
