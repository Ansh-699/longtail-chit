/**
 * The faucet's counters: one SQLite-backed Durable Object (`FaucetLedger`,
 * a single instance named `chit`). A drip is reserved here before anything
 * is sent, in one transaction that checks every daily rule, so two
 * requests can never both pass a limit only one of them fits under.
 *
 * | Rule | Limit |
 * | --- | --- |
 * | one wallet | 3 drips per UTC day, and one request at a time |
 * | one client (an IPv4 address or an IPv6 /64) | 6 drips per UTC day |
 * | drips that carry SOL, all members together | `FAUCET_DAILY_MEMBERS` per UTC day |
 * | drips asked for with the service token (`Authorization: Bearer`) | `FAUCET_DAILY_CI` per UTC day |
 *
 * A service drip skips the per-client rule and is not counted as a
 * member's. A reservation is settled once its transaction is sent, or
 * released when the cluster refused it. One that is neither (the Worker
 * died between the two) stays counted.
 *
 * The types of the runtime are spelled out here, structurally, so the
 * tests can run the same class over `node:sqlite`.
 */

export const LEDGER_NAME = "chit";
export const WALLET_DAILY = 3;
export const CLIENT_DAILY = 6;
export const DEFAULT_DAILY_MEMBERS = 10;
export const DEFAULT_DAILY_CI = 20;
/** How long an unsettled reservation keeps other requests for its wallet out. */
export const PENDING_SECONDS = 120;
const DAY = 86_400;
const KEEP_DAYS = 7;

export type Refusal = "busy" | "wallet" | "client" | "members" | "ci";
const REFUSALS: readonly string[] = ["busy", "wallet", "client", "members", "ci"];

export interface Claim {
  wallet: string;
  /** `clientKey` of the caller's address. */
  client: string;
  /** Asked for with the service token. */
  service: boolean;
  /** The drip takes lamports out of the faucet beyond the fee: a transfer, or a new token account's rent. */
  sol: boolean;
}

export type Reserved = { ok: true; id: number } | { ok: false; refusal: Refusal };

export interface Today {
  members: number;
  membersCap: number;
  ci: number;
  ciCap: number;
}

/** The ledger as the Worker uses it. Every method rejects when the object cannot answer. */
export interface Ledger {
  reserve(claim: Claim): Promise<Reserved>;
  settle(id: number): Promise<void>;
  release(id: number): Promise<void>;
  today(): Promise<Today>;
}

export interface LedgerEnv {
  FAUCET_DAILY_MEMBERS?: string | number;
  FAUCET_DAILY_CI?: string | number;
}

type Bound = string | number | null;
export interface SqlStorage {
  exec(query: string, ...bindings: Bound[]): { toArray(): Record<string, unknown>[] };
}
/** The part of `DurableObjectState` this class uses. */
export interface LedgerState {
  storage: { sql: SqlStorage; transactionSync<T>(closure: () => T): T };
}
/** The part of `DurableObjectNamespace` the Worker uses. */
export interface LedgerNamespace {
  idFromName(name: string): unknown;
  get(id: any): { fetch(input: string, init?: RequestInit): Promise<Response> };
}

const cap = (value: string | number | undefined, fallback: number) => (/^\d{1,6}$/.test(String(value ?? "").trim()) ? Number(value) : fallback);
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export class FaucetLedger {
  /** Seconds since the epoch. A test replaces it. */
  now = () => Math.floor(Date.now() / 1000);
  private readonly state: LedgerState;
  private readonly env: LedgerEnv;

  constructor(state: LedgerState, env: LedgerEnv) {
    this.state = state;
    this.env = env;
    const { sql } = state.storage;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS drips (id INTEGER PRIMARY KEY AUTOINCREMENT, day INTEGER NOT NULL, at INTEGER NOT NULL, wallet TEXT NOT NULL, client TEXT NOT NULL, service INTEGER NOT NULL, sol INTEGER NOT NULL, settled INTEGER NOT NULL DEFAULT 0)",
    );
    sql.exec("CREATE INDEX IF NOT EXISTS drips_wallet ON drips (wallet, day)");
  }

  private count(where: string, ...bindings: Bound[]): number {
    return Number(this.state.storage.sql.exec(`SELECT COUNT(*) AS n FROM drips WHERE ${where}`, ...bindings).toArray()[0].n);
  }

  private caps() {
    return { membersCap: cap(this.env.FAUCET_DAILY_MEMBERS, DEFAULT_DAILY_MEMBERS), ciCap: cap(this.env.FAUCET_DAILY_CI, DEFAULT_DAILY_CI) };
  }

  /** Checks every rule and books the drip, or says which rule refused it. */
  reserve(claim: Claim): Reserved {
    const now = this.now();
    const day = Math.floor(now / DAY);
    const { membersCap, ciCap } = this.caps();
    const { sql } = this.state.storage;
    return this.state.storage.transactionSync((): Reserved => {
      sql.exec("DELETE FROM drips WHERE day < ?", day - KEEP_DAYS);
      if (this.count("wallet = ? AND settled = 0 AND at > ?", claim.wallet, now - PENDING_SECONDS) > 0) return { ok: false, refusal: "busy" };
      if (this.count("day = ? AND wallet = ?", day, claim.wallet) >= WALLET_DAILY) return { ok: false, refusal: "wallet" };
      if (claim.service) {
        if (this.count("day = ? AND service = 1", day) >= ciCap) return { ok: false, refusal: "ci" };
      } else {
        if (this.count("day = ? AND service = 0 AND client = ?", day, claim.client) >= CLIENT_DAILY) return { ok: false, refusal: "client" };
        if (claim.sol && this.count("day = ? AND service = 0 AND sol = 1", day) >= membersCap) return { ok: false, refusal: "members" };
      }
      const [row] = sql
        .exec("INSERT INTO drips (day, at, wallet, client, service, sol) VALUES (?, ?, ?, ?, ?, ?) RETURNING id", day, now, claim.wallet, claim.client, claim.service ? 1 : 0, claim.sol ? 1 : 0)
        .toArray();
      return { ok: true, id: Number(row.id) };
    });
  }

  /** The drip was sent: it stays counted, and its wallet may ask again. */
  settle(id: number): void {
    this.state.storage.sql.exec("UPDATE drips SET settled = 1 WHERE id = ?", id);
  }

  /** The drip was not sent: forget it. A settled drip cannot be released. */
  release(id: number): void {
    this.state.storage.sql.exec("DELETE FROM drips WHERE id = ? AND settled = 0", id);
  }

  today(): Today {
    const day = Math.floor(this.now() / DAY);
    return { members: this.count("day = ? AND service = 0 AND sol = 1", day), ci: this.count("day = ? AND service = 1", day), ...this.caps() };
  }

  async fetch(request: Request): Promise<Response> {
    const route = `${request.method} ${new URL(request.url).pathname}`;
    if (route === "GET /today") return answer(this.today());
    if (request.method !== "POST") return answer({ error: "not found" }, 404);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (route === "POST /reserve") {
      const { wallet, client, service, sol } = body ?? {};
      if (typeof wallet !== "string" || !wallet || typeof client !== "string" || !client || typeof service !== "boolean" || typeof sol !== "boolean") return answer({ error: "not a claim" }, 400);
      return answer(this.reserve({ wallet, client, service, sol }));
    }
    if (route === "POST /settle" || route === "POST /release") {
      const id = body?.id;
      if (typeof id !== "number" || !Number.isSafeInteger(id)) return answer({ error: "not a reservation" }, 400);
      if (route === "POST /settle") this.settle(id);
      else this.release(id);
      return answer({ ok: true });
    }
    return answer({ error: "not found" }, 404);
  }
}

/** The Worker's side of the object. Anything but a well-formed answer is an error, so the caller refuses. */
export function ledgerOf(namespace: LedgerNamespace): Ledger {
  const call = async (path: string, body?: unknown): Promise<Record<string, unknown>> => {
    const stub = namespace.get(namespace.idFromName(LEDGER_NAME));
    const response = await stub.fetch(`https://ledger${path}`, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`the ledger answered ${response.status}`);
    const value = await response.json();
    if (!value || typeof value !== "object") throw new Error("the ledger's answer is not an object");
    return value as Record<string, unknown>;
  };
  const whole = (value: unknown): number => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("the ledger's answer is not a count");
    return value;
  };
  return {
    async reserve(claim) {
      const reply = await call("/reserve", claim);
      if (reply.ok === true) return { ok: true, id: whole(reply.id) };
      if (reply.ok === false && typeof reply.refusal === "string" && REFUSALS.includes(reply.refusal)) return { ok: false, refusal: reply.refusal as Refusal };
      throw new Error("the ledger's answer is not a reservation");
    },
    settle: async (id) => void (await call("/settle", { id })),
    release: async (id) => void (await call("/release", { id })),
    async today() {
      const reply = await call("/today");
      return { members: whole(reply.members), membersCap: whole(reply.membersCap), ci: whole(reply.ci), ciCap: whole(reply.ciCap) };
    },
  };
}
