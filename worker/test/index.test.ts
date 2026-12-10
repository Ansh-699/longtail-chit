import { beforeEach, describe, expect, it } from "vitest";

import { checkNonce } from "../src/auth.ts";
import { forget } from "../src/coingecko.ts";
import { handle, type Deps, type Env } from "../src/index.ts";
import { fakeFetch, fixture, kv, NOW, PROGRAM, SECRET, wallet } from "./helpers.ts";

const recorded = fixture("simple_price_units.sample.json");
const KEY = "CG-test-key-not-real";

function world(respond: Parameters<typeof fakeFetch>[0] = () => recorded) {
  const fetcher = fakeFetch(respond);
  const env: Env = { PUSH: kv(), SERVICE_TOKEN: SECRET, CHIT_PROGRAM_ID: PROGRAM, COINGECKO_API_KEY: KEY };
  const deps: Deps = {
    fetch: fetcher,
    now: () => NOW,
    chain: { account: async () => null, heldMints: async () => [], mintInfo: async () => null, attest: async () => "signature" },
  };
  const call = async (method: string, path: string, init: { body?: unknown; token?: string } = {}) => {
    const headers: Record<string, string> = init.token ? { authorization: `Bearer ${init.token}` } : {};
    const body = init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body);
    const response = await handle(new Request(`https://chit.example${path}`, { method, headers, body }), env, deps);
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  return { fetcher, env, call };
}

beforeEach(() => forget());

describe("the worker's routes", () => {
  it("serves unit prices with the attribution", async () => {
    const { call } = world();
    const { status, body } = await call("GET", "/v1/units");
    expect(status).toBe(200);
    expect(body.attribution).toEqual([{ text: "Data by CoinGecko API", url: "https://www.coingecko.com/en/api" }]);
    expect(body.units.length).toBe(5);
    expect((await call("GET", "/healthz")).body).toEqual({ ok: true });
  });

  it("answers 502 without detail when CoinGecko fails", async () => {
    const { call } = world(() => new Response(`upstream said ${KEY}`, { status: 500 }));
    const { status, body } = await call("GET", "/v1/units");
    expect([status, body]).toEqual([502, { error: "upstream unavailable" }]);
    expect(JSON.stringify(body)).not.toContain(KEY);
  });

  it("checks a mint address before asking anyone", async () => {
    const { call, fetcher } = world();
    expect((await call("GET", "/v1/token/not-a-mint")).status).toBe(400);
    expect((await call("GET", "/v1/token/")).status).toBe(400);
    const { status, body } = await call("GET", "/v1/token/So11111111111111111111111111111111111111112");
    expect([status, body.sellable]).toEqual([200, false]);
    expect(fetcher.calls.length).toBe(0);
  });

  it("opens the CoinGecko pass-through to the service only, for listed paths only", async () => {
    const { call, fetcher } = world(() => ({ bitcoin: { usd: 1 } }));
    expect((await call("GET", "/v1/cg/simple/price?ids=bitcoin")).status).toBe(401);
    expect((await call("GET", "/v1/cg/simple/price?ids=bitcoin", { token: "wrong" })).status).toBe(401);
    expect((await call("GET", "/v1/cg/coins/list", { token: SECRET })).status).toBe(403);
    expect(fetcher.calls.length).toBe(0);
    const { status, body } = await call("GET", "/v1/cg/simple/price?ids=bitcoin&vs_currencies=usd", { token: SECRET });
    expect([status, body]).toEqual([200, { bitcoin: { usd: 1 } }]);
    expect(fetcher.calls[0].url).toBe("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd");
  });

  it("issues a nonce for a wallet address", async () => {
    const { call } = world();
    const alice = await wallet();
    for (const path of ["/v1/nonce", "/v1/sgt/nonce"]) {
      const { status, body } = await call("GET", `${path}?wallet=${alice.address}`);
      expect(status).toBe(200);
      expect(await checkNonce(SECRET, alice.address, body.nonce, NOW)).toBe(true);
    }
    expect((await call("GET", "/v1/nonce")).status).toBe(400);
    expect((await call("GET", "/v1/nonce?wallet=<script>")).status).toBe(400);
  });

  it("keeps push delivery for the service and refuses a body that is not a JSON object", async () => {
    const { call } = world();
    expect((await call("POST", "/v1/push/send", { body: { circle: "C", events: [] } })).status).toBe(401);
    expect((await call("POST", "/v1/push/send", { body: "not json", token: SECRET })).status).toBe(400);
    expect((await call("POST", "/v1/push/send", { body: "[1]", token: SECRET })).status).toBe(400);
    // Configured token, no Firebase account: said plainly.
    expect((await call("POST", "/v1/push/send", { body: { circle: "C", events: [] }, token: SECRET })).status).toBe(503);
    expect((await call("POST", "/v1/push/register", { body: {} })).status).toBe(400);
    expect((await call("POST", "/v1/sgt/verify", { body: { wallet: "w" } })).status).toBe(400);
    expect((await call("POST", "/v1/push/register", { body: "x".repeat(100_001) })).status).toBe(413);
  });

  it("knows no other route", async () => {
    const { call } = world();
    for (const [method, path] of [["GET", "/"], ["POST", "/v1/units"], ["GET", "/v1/push/send"], ["DELETE", "/v1/nonce"], ["GET", "/v1/unitsx"]]) expect((await call(method, path)).status, `${method} ${path}`).toBe(404);
  });
});
