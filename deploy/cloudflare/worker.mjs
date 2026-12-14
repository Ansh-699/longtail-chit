import { unitsFrom, plan, UNITS, USER_AGENT } from "../../worker/src/coingecko.ts";
import { drip, status } from "../../worker/src/faucet.ts";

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

// The devnet faucet, the one route that takes a POST. The Android app calls it natively and the
// web from this origin, so it sends no CORS headers. Its limits and replies are worker/src/faucet.ts.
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

// The practice web build is an Expo SPA. Deep links must load the app shell.
const screens = new Set(["/practice", "/create", "/join", "/record", "/settings", "/(tabs)", "/(tabs)/record", "/(tabs)/settings"]);
const policy = "default-src 'self'; base-uri 'none'; form-action 'self'; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; img-src 'self' data: blob:; font-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'";

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname === faucetPath) return faucet(request, env);
    if (!["GET", "HEAD"].includes(request.method)) {
      return new Response(null, {status: 405, headers: {Allow: "GET, HEAD"}});
    }
    const url = new URL(request.url);
    let path;
    try {
      path = decodeURIComponent(url.pathname).replace(/\/$/, "") || "/";
    } catch {
      return new Response(null, {status: 400});
    }
    if (path === quotePath) return rates(request, env);
    if (path === "/") {
      url.pathname = "/practice";
      return new Response(null, {status: 302, headers: {Location: url.href, "Cache-Control": "no-store, no-transform"}});
    }
    const screen = screens.has(path) || /^\/circle\/[A-Za-z0-9_-]{1,64}$/.test(path);
    if (screen) {
      url.pathname = "/index.html";
    } else if (path === '/outfit-5.3.1.woff2' || path === '/Outfit-OFL.txt' || /^\/(?:_expo\/static\/[\w.\/\[\]-]+\.(js|css)|assets\/[\w.@\/-]+\.png)$/.test(path) && !path.includes("..")) {
      // Match the asset binding’s canonical URL for Expo and Next.js chunk names.
      url.pathname = path.split("/").map(encodeURIComponent).join("/");
    } else {
      return new Response(null, {status: path === "/favicon.ico" ? 204 : 404});
    }
    url.search = "";
    const asset = await env.ASSETS.fetch(new Request(url, request));
    if (!asset.ok && asset.status !== 304) return asset;
    const headers = new Headers(asset.headers);
    headers.set("Content-Security-Policy", policy);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Cache-Control", screen ? "no-store, no-transform" : "public, max-age=31536000, immutable");
    return new Response(asset.body, { status: asset.status, headers });
  }
};
