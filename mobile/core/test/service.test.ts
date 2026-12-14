// The two services a member's phone talks to around a hosted table:
// chitd's `/status` and the Worker's faucet.
import { address } from "@solana/kit";
import { describe, expect, it } from "vitest";

import { healthz, status } from "../service.ts";
import { faucet, faucetInfo, workerClient, WorkerError } from "../worker.ts";
import { fixture } from "./helpers.ts";

const { inputs, pdas } = fixture;
const [key, table, running, bot1, bot2, wallet] = [inputs.reporter, pdas.circle, inputs.cancelled, inputs.member1, inputs.member2, address(inputs.organiser)];

interface Call {
  url: string;
  init?: RequestInit;
}
function fakeFetch(respond: (url: string, init?: RequestInit) => unknown) {
  const calls: Call[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const answer = respond(url, init);
    return answer instanceof Response ? answer : new Response(JSON.stringify(answer));
  };
  return Object.assign(fetcher, { calls });
}

/** `/status` as `services/chitd/src/status.rs` writes it. */
const body = () => ({
  service: "chitd",
  mode: "rollup",
  attribution: [{ text: "Data by CoinGecko API", url: "https://www.coingecko.com/en/api" }],
  slots: [
    { slot: 0, reporter: { key, lastLandedAt: 1_800_000_050, landedPosts: 4 } },
    { slot: 1, reporter: { key, lastLandedAt: null, landedPosts: 0 } },
    { slot: 14, reporter: { key, lastLandedAt: 1_800_000_070, landedPosts: 2 } },
  ],
  coingeckoBudget: { monthly: 10_000 },
  scheduler: { passes: 3, circles: 2, sent: {}, errors: 0, lastError: null, feePayers: {} },
  bots: [bot1, bot2],
  host: {
    enabled: true,
    key,
    table,
    hosted: [table, running],
    createdToday: 2,
    spentToday: 1_400_000,
    dailyBudget: 60_000_000,
    paused: false,
    recent: [{ circle: running, rounds: 3, closedAt: 90, closeSignature: "Signature" }],
    terms: { unit: 0, seatsMax: 3, mode: 0, sealing: 1, altIndex: 255, contributionUnits: 10_000_000, stake: 5_000_000, period: 120, window: 120, onTime: 60, fillSeconds: 2_592_000, maxDiscountBps: 3_000, lateBps: 500, holdbackBps: 2_000, holdbackNewBps: 5_000 },
  },
});

describe("the service's status", () => {
  it("gives the open table, the bots and the host as the service wrote them", async () => {
    const fetcher = fakeFetch(body);
    const seen = await status(fetcher, "https://api.example/chit/");
    expect(fetcher.calls.map((call) => [call.url, call.init])).toEqual([["https://api.example/chit/status", undefined]]);
    expect(seen).toEqual({ healthy: true, table, bots: [bot1, bot2], host: body().host, lastPostAt: 1_800_000_070 });
  });

  it("has no table while none is open, and no bots when none run", async () => {
    const idle = body();
    idle.host = { ...idle.host, table: null as never, hosted: [], recent: [], enabled: false, paused: true };
    idle.bots = [];
    idle.slots = [];
    const seen = await status(fakeFetch(() => idle), "https://api.example/chit");
    expect([seen.healthy, seen.table, seen.bots, seen.lastPostAt]).toEqual([true, null, [], null]);
    expect([seen.host?.enabled, seen.host?.paused, seen.host?.table, seen.host?.key]).toEqual([false, true, null, key]);
  });

  it("is not healthy, and never throws, when the service cannot be read", async () => {
    const down = { healthy: false, table: null, bots: [], host: null, lastPostAt: null };
    const failing = async () => Promise.reject(new TypeError("Network request failed"));
    expect(await status(failing, "https://api.example/chit")).toEqual(down);
    for (const answer of [new Response("Bad gateway", { status: 502 }), new Response(JSON.stringify(body()), { status: 503 }), new Response("<html>", { status: 200 }), { service: "other", bots: [] }, { service: "chitd" }, [body()], null, "chitd"]) {
      expect(await status(fakeFetch(() => answer), "https://api.example/chit")).toEqual(down);
    }
    // Each answer is its own object: a screen that changes one changes no other.
    expect(await status(failing, "x")).not.toBe(await status(failing, "x"));
  });

  it("keeps only what it can use of a body it half understands", async () => {
    const odd = { ...body(), bots: [bot1, "not an address", 7, null], host: { ...body().host, table: "nope", hosted: [table, 3], terms: { seatsMax: "3" }, recent: [null, { circle: running }] } };
    const seen = await status(fakeFetch(() => odd), "https://api.example/chit");
    expect(seen.healthy).toBe(true);
    expect([seen.bots, seen.table, seen.host?.hosted, seen.host?.terms]).toEqual([[bot1], null, [table], null]);
    expect(seen.host?.recent).toEqual([{ circle: running, rounds: 0, closedAt: 0, closeSignature: "" }]);
    // A host without its key is no host.
    const keyless = await status(fakeFetch(() => ({ ...body(), host: { enabled: true } })), "https://api.example/chit");
    expect([keyless.healthy, keyless.host, keyless.table, keyless.bots]).toEqual([true, null, null, [bot1, bot2]]);
  });

  it("reads /healthz as a yes or a no", async () => {
    const up = fakeFetch(() => new Response("ok"));
    expect(await healthz(up, "https://api.example/chit/")).toBe(true);
    expect(up.calls[0].url).toBe("https://api.example/chit/healthz");
    expect(await healthz(fakeFetch(() => new Response("stale", { status: 503 })), "https://api.example/chit")).toBe(false);
    expect(await healthz(async () => Promise.reject(new Error("offline")), "https://api.example/chit")).toBe(false);
  });
});

describe("the faucet", () => {
  const drip = { signature: "5igOfTheDrip", lamports: 5_000_000, tokens: 100_000_000, explorer: "https://explorer.solana.com/tx/5igOfTheDrip?cluster=devnet" };

  it("posts the wallet and returns what was sent", async () => {
    const fetcher = fakeFetch(() => drip);
    expect(await faucet(fetcher, "https://chit-api.example/", wallet)).toEqual({ ...drip, lamports: 5_000_000n, tokens: 100_000_000n });
    const [{ url, init }] = fetcher.calls;
    expect([url, init?.method, init?.body]).toEqual(["https://chit-api.example/v1/faucet", "POST", JSON.stringify({ wallet })]);
    expect(init?.headers).toEqual({ "content-type": "application/json" });
    // Amounts sent as digits are the same amounts.
    expect(await faucet(fakeFetch(() => ({ ...drip, lamports: "1600000", tokens: "0" })), "https://chit-api.example", wallet)).toMatchObject({ lamports: 1_600_000n, tokens: 0n });
  });

  it("sends the service token only when it has one", async () => {
    const fetcher = fakeFetch(() => drip);
    await faucet(fetcher, "https://chit-api.example", wallet, "ci-token");
    expect(fetcher.calls[0].init?.headers).toEqual({ "content-type": "application/json", authorization: "Bearer ci-token" });
    await faucet(fetcher, "https://chit-api.example", wallet, "");
    expect(fetcher.calls[1].init?.headers).toEqual({ "content-type": "application/json" });
    // The client the app already holds does the same.
    await workerClient("https://chit-api.example/", fetcher).faucet(wallet, "ci-token");
    expect([fetcher.calls[2].url, fetcher.calls[2].init?.headers]).toEqual(["https://chit-api.example/v1/faucet", { "content-type": "application/json", authorization: "Bearer ci-token" }]);
  });

  it("says why nothing was sent: funded already, a limit, an empty faucet", async () => {
    const funded = await faucet(fakeFetch(() => ({ signature: null, reason: "This wallet already has test funds." })), "https://chit-api.example", wallet);
    expect(funded).toEqual({ signature: null, reason: "This wallet already has test funds.", status: 200 });
    const limited = await faucet(fakeFetch(() => new Response(JSON.stringify({ error: "This wallet has had its three drips today." }), { status: 429 })), "https://chit-api.example", wallet);
    expect(limited).toEqual({ signature: null, reason: "This wallet has had its three drips today.", status: 429 });
    const empty = await faucet(fakeFetch(() => new Response(JSON.stringify({ signature: null, reason: "The faucet is out of devnet SOL." }), { status: 503 })), "https://chit-api.example", wallet);
    expect(empty).toEqual({ signature: null, reason: "The faucet is out of devnet SOL.", status: 503 });
    // Cloudflare's own 429 and 503 carry no sentence of ours.
    expect(await faucet(fakeFetch(() => new Response("error code: 1015", { status: 429 })), "https://chit-api.example", wallet)).toEqual({ signature: null, reason: "The faucet has given this wallet enough for today.", status: 429 });
    expect(await faucet(fakeFetch(() => new Response("", { status: 503 })), "https://chit-api.example", wallet)).toEqual({ signature: null, reason: "The faucet is not available right now.", status: 503 });
  });

  it("throws on anything else, with the Worker's words when it has them", async () => {
    const bad = await faucet(fakeFetch(() => new Response(JSON.stringify({ error: "wallet is required" }), { status: 400 })), "https://chit-api.example", wallet).catch((error) => error);
    expect(bad).toBeInstanceOf(WorkerError);
    expect([bad.status, bad.message]).toEqual([400, "wallet is required"]);
    const upstream = await faucet(fakeFetch(() => new Response("oops", { status: 502 })), "https://chit-api.example", wallet).catch((error) => error);
    expect([upstream.status, upstream.message]).toEqual([502, "The server answered 502."]);
    // A 200 that is neither a drip nor a refusal.
    for (const answer of [{}, { signature: null }, { signature: "5ig", lamports: 1.5, tokens: 1 }, { signature: "5ig", lamports: 1 }, { signature: 7, lamports: 1, tokens: 1 }, { signature: "5ig", lamports: -1, tokens: 1 }]) {
      const error = await faucet(fakeFetch(() => answer), "https://chit-api.example", wallet).catch((thrown) => thrown);
      expect(error).toBeInstanceOf(WorkerError);
      expect(error.message).toBe("The faucet sent an answer this app cannot read.");
    }
    await expect(faucet(async () => Promise.reject(new TypeError("Network request failed")), "https://chit-api.example", wallet)).rejects.toThrow("Network request failed");
  });

  it("tells where the funds go back to", async () => {
    const info = { address: inputs.admin, lamports: 200_000_000, tokens: "999900000000", dripsToday: 3, dailyCap: 10 };
    const fetcher = fakeFetch(() => info);
    expect(await faucetInfo(fetcher, "https://chit-api.example/")).toEqual({ address: inputs.admin, lamports: 200_000_000n, tokens: 999_900_000_000n, dripsToday: 3, dailyCap: 10 });
    expect([fetcher.calls[0].url, fetcher.calls[0].init]).toEqual(["https://chit-api.example/v1/faucet", undefined]);
    expect(await workerClient("https://chit-api.example", fetcher).faucetInfo()).toMatchObject({ address: inputs.admin });
    await expect(faucetInfo(fakeFetch(() => ({ ...info, address: "nope" })), "https://chit-api.example")).rejects.toThrow("cannot read");
    await expect(faucetInfo(fakeFetch(() => new Response(JSON.stringify({ error: "the worker is not configured" }), { status: 503 })), "https://chit-api.example")).rejects.toThrow("the worker is not configured");
  });
});
