/**
 * CoinGecko behind the Worker: the key stays here, and the app sees only
 * what it needs. Responses are kept in memory for at most a few minutes
 * and never written anywhere (CoinGecko's terms allow a 24 hour cache at
 * most). Everything returned carries its attribution, with links: "Data by
 * CoinGecko API", and for what comes from the `/onchain` endpoints also
 * "On-chain data provided by GeckoTerminal".
 */
export interface Credit {
  text: string;
  url: string;
}
export const COINGECKO: Credit = { text: "Data by CoinGecko API", url: "https://www.coingecko.com/en/api" };
export const GECKOTERMINAL: Credit = { text: "On-chain data provided by GeckoTerminal", url: "https://www.geckoterminal.com" };
export const UNITS_TTL_S = 60;
export const USER_AGENT = "chit-worker/0.1";
export const TOKEN_TTL_S = 300;
const IDS = "usd-coin,bitcoin,pax-gold";
const VS = "usd,inr,ngn";
const GRAMS_PER_TROY_OUNCE = 31.1034768;
/** The sale a token is priced for, and the least a pool's quote side may hold. */
export const SALE_USD = 100;
export const MIN_QUOTE_LIQUIDITY_USD = 10_000;

export interface CgEnv {
  COINGECKO_PLAN?: string;
  COINGECKO_API_KEY?: string;
}

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Base URL and key header for the configured plan. */
export function plan(env: CgEnv): { base: string; headers: Record<string, string> } {
  const key = env.COINGECKO_API_KEY?.trim();
  const kind = env.COINGECKO_PLAN?.trim() || (key ? "demo" : "public");
  if (kind === "pro" && key) return { base: "https://pro-api.coingecko.com/api/v3/", headers: { "x-cg-pro-api-key": key } };
  if (kind === "demo" && key) return { base: "https://api.coingecko.com/api/v3/", headers: { "x-cg-demo-api-key": key } };
  return { base: "https://api.coingecko.com/api/v3/", headers: {} };
}

/** Units a circle can be denominated in, by `Ref` slot. */
export const UNITS = [
  { slot: 0, code: "USD", name: "US dollar" },
  { slot: 1, code: "INR", name: "Indian rupee" },
  { slot: 2, code: "NGN", name: "Nigerian naira" },
  { slot: 3, code: "XAU-G", name: "Gram of gold" },
  { slot: 4, code: "BTC", name: "Bitcoin" },
] as const;

export interface UnitsBody {
  /** Unix seconds of the oldest input. */
  asOf: number;
  units: { slot: number; code: string; name: string; usdcPerUnit: number }[];
  attribution: Credit[];
}

const positive = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new Error("CoinGecko sent an unusable number");
  return value;
};

/** USDC per unit from one `simple/price` response. Throws when any input is missing. */
export function unitsFrom(raw: Record<string, Record<string, unknown>>): UnitsBody {
  const at = (id: string, field: string) => positive(raw?.[id]?.[field]);
  const [usd, inr, ngn] = [at("usd-coin", "usd"), at("usd-coin", "inr"), at("usd-coin", "ngn")];
  const values = [1 / usd, 1 / inr, 1 / ngn, at("pax-gold", "usd") / GRAMS_PER_TROY_OUNCE / usd, at("bitcoin", "usd") / usd];
  const asOf = Math.min(...IDS.split(",").map((id) => at(id, "last_updated_at")));
  return { asOf, units: UNITS.map((unit, i) => ({ ...unit, usdcPerUnit: values[i] })), attribution: [COINGECKO] };
}

/** A number the onchain API sends as a string, a number or null. */
const num = (value: unknown): number | null => {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};

export interface TokenBody {
  mint: string;
  /** Dollars per token at the pool's price, and what a 100 dollar sale gets. */
  priceUsd: number | null;
  salePriceUsd: number | null;
  /** Dollars on the pool's other side: what a sale of the token is paid from. */
  otherSideUsd: number | null;
  /** False when the program's reporter would refuse the token. */
  sellable: boolean;
  reasons: string[];
  attribution: Credit[];
}

/** A pool as `pools/multi` returns it: attributes, and relationships naming its two tokens. */
export interface PoolResource {
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: { id?: string } }>;
}

/**
 * Whether a token can be accepted, from its pool (with composition) and its
 * token info. The token is priced on its own side of the pool, base or
 * quote, as the Rust reporter does.
 */
export function tokenFrom(mint: string, pool: PoolResource | undefined, info: Record<string, unknown> | undefined): TokenBody {
  const a = pool?.attributes;
  const side = (name: string) => pool?.relationships?.[name]?.data?.id === `solana_${mint}`;
  const [own, other] = side("base_token") ? ["base", "quote"] : side("quote_token") ? ["quote", "base"] : [null, null];
  const [price, mine, theirs] = own ? [num(a?.[`${own}_token_price_usd`]), num(a?.[`${own}_token_liquidity_usd`]), num(a?.[`${other}_token_liquidity_usd`])] : [null, null, null];
  const salePriceUsd = price && mine && theirs && price > 0 && mine > 0 && theirs > 0 ? (price * theirs) / (mine + SALE_USD) : null;
  const reasons: string[] = [];
  if (salePriceUsd === null) reasons.push("no pool data");
  else if ((theirs ?? 0) < MIN_QUOTE_LIQUIDITY_USD) reasons.push("the pool is too thin");
  if (info?.freeze_authority !== "no") reasons.push("the mint can freeze accounts, or that is unknown");
  return { mint, priceUsd: price, salePriceUsd, otherSideUsd: theirs, sellable: reasons.length === 0, reasons, attribution: [COINGECKO, GECKOTERMINAL] };
}

/** `"mint:pool,mint:pool"` from the Worker's variables. */
export function poolsFrom(list: string | undefined): Map<string, string> {
  const pools = new Map<string, string>();
  for (const pair of (list ?? "").split(",")) {
    const [mint, pool] = pair.split(":").map((part) => part.trim());
    if (mint && pool) pools.set(mint, pool);
  }
  return pools;
}

/** What the service may ask for through `/v1/cg/`. */
const ALLOWED = [/^simple\/price$/, /^onchain\/networks\/solana\/pools\/multi\/[1-9A-HJ-NP-Za-km-z,]+$/, /^onchain\/networks\/solana\/tokens\/[1-9A-HJ-NP-Za-km-z]+\/info$/];
export const allowed = (path: string) => ALLOWED.some((pattern) => pattern.test(path));

interface Kept {
  until: number;
  body: unknown;
}
/** In memory, per isolate. Nothing outlives its TTL, and no TTL is over five minutes. */
const kept = new Map<string, Kept>();
export const forget = () => kept.clear();

async function cached<T>(key: string, ttl: number, now: number, load: () => Promise<T>): Promise<T> {
  const hit = kept.get(key);
  if (hit && hit.until > now) return hit.body as T;
  const body = await load();
  kept.set(key, { until: now + ttl, body });
  return body;
}

async function get(env: CgEnv, fetcher: Fetch, path: string, query: string): Promise<unknown> {
  const { base, headers } = plan(env);
  // The keyless API answers 403 to a request without a User-Agent.
  const response = await fetcher(`${base}${path}${query ? `?${query}` : ""}`, { headers: { accept: "application/json", "user-agent": USER_AGENT, ...headers } });
  // The status only: an error body could echo the request.
  if (!response.ok) throw new Error(`CoinGecko answered ${response.status}`);
  return response.json();
}

export function units(env: CgEnv, fetcher: Fetch, now: number): Promise<UnitsBody> {
  return cached("units", UNITS_TTL_S, now, async () =>
    unitsFrom((await get(env, fetcher, "simple/price", `ids=${IDS}&vs_currencies=${VS}&include_last_updated_at=true`)) as Record<string, Record<string, unknown>>),
  );
}

export function token(env: CgEnv & { TOKEN_POOLS?: string }, fetcher: Fetch, now: number, mint: string): Promise<TokenBody> {
  return cached(`token:${mint}`, TOKEN_TTL_S, now, async () => {
    const pool = poolsFrom(env.TOKEN_POOLS).get(mint);
    if (!pool) return tokenFrom(mint, undefined, undefined);
    type Doc = { data?: PoolResource[] | PoolResource };
    const pools = (await get(env, fetcher, `onchain/networks/solana/pools/multi/${pool}`, "include_composition=true")) as Doc;
    const info = (await get(env, fetcher, `onchain/networks/solana/tokens/${mint}/info`, "")) as Doc;
    const first = Array.isArray(pools.data) ? pools.data[0] : undefined;
    return tokenFrom(mint, first, Array.isArray(info.data) ? undefined : info.data?.attributes);
  });
}

/** The service's pass-through: an allow-listed path, the query as given. */
export async function proxy(env: CgEnv, fetcher: Fetch, path: string, query: string): Promise<unknown> {
  if (!allowed(path)) throw new Error("path not allowed");
  return get(env, fetcher, path, query);
}
