import { unitsFrom, plan, UNITS, USER_AGENT } from "../../worker/src/coingecko.ts";
import { drip, status } from "../../worker/src/faucet.ts";
import { site } from "./site.mjs";

// The faucet's counters: a Durable Object class, bound as FAUCET_LEDGER in wrangler.json.
export { FaucetLedger } from "../../worker/src/ledger.ts";

const quotePath = "/v1/units";
const ids = ["usd-coin", "bitcoin", "pax-gold"];
const maxAge = 300;
const fresh = (at, now) => Number.isSafeInteger(at) && now - at < maxAge && at <= now + 30;
const valid = (data, now) => fresh(data?.asOf, now)
  && data.units?.length === UNITS.length
  && UNITS.every(({slot, code}) => {
    const rate = data.units[slot];
    return rate?.slot === slot && rate.code === code && Number.isFinite(rate.usdcPerUnit)
      && rate.usdcPerUnit >= 1e-9 && rate.usdcPerUnit <= 1e12;
  });
let pending, retryAfter = 0;
const clock = () => Math.floor(Date.now() / 1000);

async function prices(key) {
  const { base, headers } = plan({ COINGECKO_PLAN: "pro", COINGECKO_API_KEY: key });
  const response = await fetch(base + "simple/price?ids=" + ids.join(",") + "&vs_currencies=usd,inr,ngn&include_last_updated_at=true", {
    headers: { ...headers, accept: "application/json", "user-agent": USER_AGENT },
    signal: AbortSignal.timeout(6500),
    redirect: "manual",
  });
  if (response.status === 429 || response.status === 503) {
    const retry = response.headers.get("retry-after")?.trim() || "";
    const wait = /^\d+$/.test(retry) ? Number(retry) : Math.ceil(Date.parse(retry) / 1000) - clock();
    retryAfter = clock() + Math.min(3600, Math.max(15, wait || 60));
  }
  if (!response.ok) throw new Error("Rate service unavailable");
  const raw = await response.json();
  const now = clock();
  for (const id of ids) {
    const at = raw[id]?.last_updated_at;
    if (!fresh(at, now)) throw new Error("Outdated feed");
  }
  const data = unitsFrom(raw);
  if (!valid(data, now)) throw new Error("Invalid rate");
  return data;
}

// Share only the five converted rates. Never cache a request, credential or user input.
async function rates(request, env) {
  const headers = { "Cache-Control": "no-store, no-transform", "X-Content-Type-Options": "nosniff" };
  const reply = (body, status = 200) => request.method === "HEAD"
    ? new Response(null, {status, headers: {...headers, "Content-Type": "application/json"}})
    : Response.json(body, {status, headers});
  const unavailable = () => reply({error: "Rates unavailable"}, 503);
  if (!env.COINGECKO_API_KEY?.trim()) return unavailable();
  const url = new URL(quotePath, request.url).href;
  const cache = caches.default;
  try {
    const hit = await cache.match(url);
    const data = hit && await hit.json();
    if (valid(data, clock())) return reply(data);
  } catch {
    // An unavailable edge cache is a miss. Never fall back to stale prices.
  }
  if (retryAfter > clock()) return unavailable();
  try {
    pending ??= prices(env.COINGECKO_API_KEY).then(async data => {
      const ttl = Math.min(120, data.asOf + maxAge - clock());
      if (ttl <= 0) throw new Error("Expired");
      const entry = Response.json(data, {headers: {"Cache-Control": "public, max-age=" + ttl}});
      await cache.put(url, entry).catch(() => {});
      return data;
    }).finally(() => { pending = undefined; });
    const data = await pending;
    return valid(data, clock()) ? reply(data) : unavailable();
  } catch {
    retryAfter = Math.max(retryAfter, clock() + 15);
    return unavailable();
  }
}

// The devnet faucet, the one route that takes a POST. Only the Android app calls it, natively (the
// website is read-only), so it sends no CORS headers. Its limits and replies are worker/src/faucet.ts.
const faucetPath = "/v1/faucet";
async function faucet(request, env) {
  if (request.method !== "GET" && request.method !== "POST") {
    return new Response(null, {status: 405, headers: {Allow: "GET, POST"}});
  }
  const deps = { fetch: (input, init) => fetch(input, init), now: clock };
  let reply;
  try {
    reply = request.method === "POST" ? await drip(request, env, deps) : await status(env, deps);
  } catch {
    reply = Response.json({error: "The faucet is not available right now."}, {status: 503, headers: {"Cache-Control": "no-store"}});
  }
  const headers = new Headers(reply.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(reply.body, {status: reply.status, headers});
}

// Everything else is the website: its pages and static files (site.mjs).
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === faucetPath) return faucet(request, env);
    if (["GET", "HEAD"].includes(request.method) && path.replace(/\/$/, "") === quotePath) return rates(request, env);
    return site(request, env.ASSETS);
  }
};
