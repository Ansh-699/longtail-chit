/**
 * Chit's Worker routes. This round only the faucet is served, by the site
 * Worker (`deploy/cloudflare/worker.mjs`, which imports `faucet.ts` and
 * `ledger.ts` and has its own `/v1/units`). The other routes here stay in
 * the code and under test, unserved: Seeker-verified circles and push are
 * switched off in the devnet build. See `README.md`.
 *
 * | Route | Who | What |
 * | --- | --- | --- |
 * | `GET /v1/units` | anyone | USDC per unit, from CoinGecko, cached 60 s |
 * | `GET /v1/token/:mint` | anyone | whether a token can be accepted, cached 5 min |
 * | `GET /v1/cg/*` | the service | allow-listed CoinGecko pass-through |
 * | `GET /v1/nonce?wallet=` | anyone | a nonce to sign (also `/v1/sgt/nonce`) |
 * | `POST /v1/sgt/verify` | a wallet | attests its Seeker Genesis Token |
 * | `POST /v1/push/register` | a session key | registers a device for its wallet |
 * | `POST /v1/push/send` | the service | delivers round events |
 * | `POST /v1/faucet` | a wallet | devnet SOL and practice tokens for one table |
 * | `GET /v1/faucet` | anyone | the faucet's address, balances and today's count, cached 15 s |
 */
import { address, createKeyPairSignerFromBytes, createSolanaRpc } from "@solana/kit";
import { attest } from "chit-client";
import { execute, keyPairSigner } from "rollup-kit-web";

import { isService, issueNonce } from "./auth.ts";
import * as coingecko from "./coingecko.ts";
import * as faucet from "./faucet.ts";
import * as push from "./push.ts";
import * as sgt from "./sgt.ts";

/** The faucet's Durable Object class, bound as `FAUCET_LEDGER`. */
export { FaucetLedger } from "./ledger.ts";

export interface Env extends coingecko.CgEnv, push.PushEnv, sgt.SgtEnv, faucet.FaucetEnv {
  TOKEN_POOLS?: string;
  HELIUS_RPC_URL?: string;
  ATTESTER_KEYPAIR_JSON?: string;
}

export interface Deps {
  fetch: coingecko.Fetch;
  now: () => number;
  chain: sgt.SgtChain;
  /** Waits between looks at a sent transaction. Default: a timer. */
  sleep?: (ms: number) => Promise<void>;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

async function read(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > 100_000) throw new push.Refused(413, "the request is too large");
  try {
    const body = JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {
    // Falls through.
  }
  throw new push.Refused(400, "the body must be a JSON object");
}

export async function handle(request: Request, env: Env, deps: Deps): Promise<Response> {
  const url = new URL(request.url);
  const route = `${request.method} ${url.pathname}`;
  const now = deps.now();
  try {
    if (route === "GET /healthz") return json({ ok: true });
    if (route === "POST /v1/faucet") return await faucet.drip(request, env, deps);
    if (route === "GET /v1/faucet") return await faucet.status(env, deps);
    if (route === "GET /v1/units") return json(await coingecko.units(env, deps.fetch, now));
    if (request.method === "GET" && url.pathname.startsWith("/v1/token/")) {
      const mint = url.pathname.slice("/v1/token/".length);
      if (!BASE58.test(mint)) return json({ error: "not a mint address" }, 400);
      return json(await coingecko.token(env, deps.fetch, now, mint));
    }
    if (request.method === "GET" && url.pathname.startsWith("/v1/cg/")) {
      if (!isService(request, env.SERVICE_TOKEN)) return json({ error: "service token required" }, 401);
      const path = url.pathname.slice("/v1/cg/".length);
      if (!coingecko.allowed(path)) return json({ error: "path not allowed" }, 403);
      return json(await coingecko.proxy(env, deps.fetch, path, url.search.slice(1)));
    }
    if (route === "GET /v1/nonce" || route === "GET /v1/sgt/nonce") {
      const wallet = url.searchParams.get("wallet") ?? "";
      if (!BASE58.test(wallet)) return json({ error: "wallet is required" }, 400);
      if (!env.SERVICE_TOKEN) return json({ error: "the worker is not configured" }, 503);
      return json({ nonce: await issueNonce(env.SERVICE_TOKEN, wallet, now) });
    }
    if (route === "POST /v1/sgt/verify") return json(await sgt.verify(env, deps.chain, await read(request), now));
    if (route === "POST /v1/push/register") return json(await push.register(env, deps.chain, await read(request), now));
    if (route === "POST /v1/push/send") {
      if (!isService(request, env.SERVICE_TOKEN)) return json({ error: "service token required" }, 401);
      return json(await push.send(env, deps.fetch, await read(request), now));
    }
    return json({ error: "not found" }, 404);
  } catch (error) {
    if (error instanceof push.Refused) return json({ error: error.message }, error.status);
    // Upstream trouble: say which side, never the detail (it may hold a URL).
    console.error("chit worker:", route, error instanceof Error ? error.message : "error");
    return json({ error: "upstream unavailable" }, 502);
  }
}

/** The chain as the Worker reads it: plain JSON-RPC, and one transaction for `attest`. */
export function rpcChain(env: Env, fetcher: coingecko.Fetch): sgt.SgtChain {
  const call = async (method: string, params: unknown[]) => {
    if (!env.HELIUS_RPC_URL) throw new Error("no RPC configured");
    const response = await fetcher(env.HELIUS_RPC_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (!response.ok) throw new Error(`the RPC answered ${response.status}`);
    const body = (await response.json()) as { result?: any; error?: { message?: string } };
    if (body.error) throw new Error(`${method} failed`);
    return body.result;
  };
  const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
  return {
    async account(key) {
      const { value } = await call("getAccountInfo", [key, { encoding: "base64", commitment: "confirmed" }]);
      return value ? { data: Uint8Array.from(atob(value.data[0]), (c) => c.charCodeAt(0)), owner: value.owner } : null;
    },
    async heldMints(owner) {
      const { value } = await call("getTokenAccountsByOwner", [owner, { programId: TOKEN_2022 }, { encoding: "jsonParsed", commitment: "confirmed" }]);
      return (value as any[]).map((entry) => entry.account.data.parsed.info).filter((info) => info.tokenAmount.amount === "1" && info.tokenAmount.decimals === 0).map((info) => info.mint as string);
    },
    async mintInfo(mint) {
      const { value } = await call("getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "confirmed" }]);
      return value?.data?.parsed?.type === "mint" ? value.data.parsed.info : null;
    },
    async attest(wallet, sgtMint) {
      if (!env.HELIUS_RPC_URL || !env.ATTESTER_KEYPAIR_JSON || !env.CHIT_PROGRAM_ID) throw new Error("the attester is not configured");
      const signer = await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(env.ATTESTER_KEYPAIR_JSON) as number[]));
      const instruction = await attest(address(env.CHIT_PROGRAM_ID), { attester: signer.address, wallet: address(wallet), sgtMint: address(sgtMint) });
      const sent = await execute(createSolanaRpc(env.HELIUS_RPC_URL), keyPairSigner(signer), [instruction]);
      return sent.signature;
    },
  };
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const fetcher: coingecko.Fetch = (input, init) => fetch(input, init);
    return handle(request, env, { fetch: fetcher, now: () => Math.floor(Date.now() / 1000), chain: rpcChain(env, fetcher) });
  },
};
