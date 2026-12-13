// The Worker's CoinGecko calls against the real API, opt-in: run with
// CG_LIVE=1 and COINGECKO_API_KEY (and COINGECKO_PLAN=pro for a paid key)
// in the environment. Five calls. Nothing is recorded; only the presence
// of every field the Worker reads, and orders of magnitude, are asserted.
//
//   CG_LIVE=1 pnpm --filter chit-worker test live
import { beforeEach, describe, expect, it } from "vitest";

import * as cg from "../src/coingecko.ts";
import { rpcChain, type Env } from "../src/index.ts";
import { isGenesisToken, SGT_GROUP, SGT_MINT_AUTHORITY } from "../src/sgt.ts";

const SKR = "SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3";
const env = { COINGECKO_PLAN: process.env.COINGECKO_PLAN, COINGECKO_API_KEY: process.env.COINGECKO_API_KEY };
const now = () => Math.floor(Date.now() / 1000);

beforeEach(() => cg.forget());

describe.skipIf(!process.env.CG_LIVE)("live CoinGecko", () => {
  it("prices every unit from one simple/price call", async () => {
    const body = await cg.units(env, fetch, now());
    expect(body.units.map((unit) => unit.code)).toEqual(["USD", "INR", "NGN", "XAU-G", "BTC"]);
    for (const unit of body.units) expect(unit.usdcPerUnit, unit.code).toBeGreaterThan(0);
    const usd = body.units[0].usdcPerUnit;
    expect(usd).toBeGreaterThan(0.9);
    expect(usd).toBeLessThan(1.1);
    expect(now() - body.asOf).toBeLessThan(3_600);
  });

  it("checks the other token from its pool and its info", async () => {
    // The pool an operator would configure: SKR's top pool.
    const { base, headers } = cg.plan(env);
    const response = await fetch(`${base}onchain/networks/solana/tokens/${SKR}/pools`, { headers: { accept: "application/json", "user-agent": cg.USER_AGENT, ...headers } });
    expect(response.status).toBe(200);
    const pool = ((await response.json()) as { data: { attributes: { address: string } }[] }).data[0].attributes.address;
    const body = await cg.token({ ...env, TOKEN_POOLS: `${SKR}:${pool}` }, fetch, now(), SKR);
    expect(body.priceUsd, "SKR's side of its pool").not.toBeNull();
    expect(body.salePriceUsd).toBeGreaterThan(0);
    expect(body.salePriceUsd).toBeLessThanOrEqual(body.priceUsd!);
    expect(body.otherSideUsd).toBeGreaterThan(0);
    // The field the verdict reads comes back as "yes" or "no"; which one is the market's business.
    const info = (await cg.proxy(env, fetch, `onchain/networks/solana/tokens/${SKR}/info`, "")) as { data: { attributes: { freeze_authority: string } } };
    const freeze = info.data.attributes.freeze_authority;
    expect(["yes", "no"]).toContain(freeze);
    expect(body.reasons.includes("the mint can freeze accounts, or that is unknown")).toBe(freeze === "yes");
  });
});

// Solana Mobile's example mint. Only reads public mint metadata. No wallet,
// transaction, API key or attester is involved.
it.skipIf(process.env.SGT_LIVE !== "1")("recognises the documented Seeker Genesis Token on Solana", async () => {
  const read = rpcChain({ HELIUS_RPC_URL: "https://api.mainnet-beta.solana.com" } as Env, fetch);
  const info = await read.mintInfo("5mXbkqKz883aufhAsx3p5Z1NcvD2ppZbdTTznM6oUKLj");
  expect(info).toMatchObject({ supply: "1", decimals: 0, mintAuthority: SGT_MINT_AUTHORITY });
  expect(isGenesisToken(info, SGT_MINT_AUTHORITY, SGT_GROUP)).toBe(true);
}, 15_000);
