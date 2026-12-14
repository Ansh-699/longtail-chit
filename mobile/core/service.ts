/**
 * The app's side of `chitd`, the devnet service that posts the reference
 * prices, hosts the open table and runs its bots: `GET {serviceUrl}/status`
 * (`services/chitd/src/status.rs`). Read-only and public; the service holds
 * its own keys and the app sends it nothing.
 */
import { isAddress, type Address } from "@solana/kit";

import type { Fetch } from "./tee.ts";

/** What a hosted table's `create_circle` carries, under the app's names (`host.rs` `terms_json`). */
export interface HostTerms {
  unit: number;
  seatsMax: number;
  mode: number;
  sealing: number;
  altIndex: number;
  contributionUnits: number;
  stake: number;
  period: number;
  window: number;
  onTime: number;
  /** How long a table waits for its members. */
  fillSeconds: number;
  maxDiscountBps: number;
  lateBps: number;
  holdbackBps: number;
  holdbackNewBps: number;
}

/** A hosted table that ran to its end and was closed. */
export interface FinishedTable {
  circle: string;
  rounds: number;
  /** Unix seconds. */
  closedAt: number;
  closeSignature: string;
}

/** The table host, as its last pass left it. */
export interface HostStatus {
  enabled: boolean;
  /** The service key: the organiser of every hosted table. */
  key: Address;
  /** The table a person can join now. */
  table: Address | null;
  /** Every table of the key's that is not closed yet. */
  hosted: Address[];
  createdToday: number;
  /** Lamports the service key spent on Solana today (UTC), and the most it may. */
  spentToday: number;
  dailyBudget: number;
  /** No new table now: the day's budget or count is used up, or the key is below its floor. */
  paused: boolean;
  terms: HostTerms | null;
  /** The last tables that ran to their end, newest first. */
  recent: FinishedTable[];
}

export interface ServiceStatus {
  /** The service answered `/status` with a body this app can read. */
  healthy: boolean;
  /** `host.table`: the open table, when there is one. */
  table: Address | null;
  /** The bots' wallets: a member with one of these addresses is a bot. */
  bots: Address[];
  host: HostStatus | null;
  /** When a reference price last landed on the rollup, unix seconds; `null` when none has since the service started. */
  lastPostAt: number | null;
}

const down = (): ServiceStatus => ({ healthy: false, table: null, bots: [], host: null, lastPostAt: null });

const root = (serviceUrl: string) => serviceUrl.replace(/\/+$/, "");
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const addresses = (value: unknown) => (Array.isArray(value) ? value.filter((key): key is Address => typeof key === "string" && isAddress(key)) : []);
const TERMS = ["unit", "seatsMax", "mode", "sealing", "altIndex", "contributionUnits", "stake", "period", "window", "onTime", "fillSeconds", "maxDiscountBps", "lateBps", "holdbackBps", "holdbackNewBps"] as const;

function hostOf(value: unknown): HostStatus | null {
  if (!record(value) || typeof value.key !== "string" || !isAddress(value.key)) return null;
  const terms = value.terms;
  return {
    enabled: value.enabled === true,
    key: value.key,
    table: typeof value.table === "string" && isAddress(value.table) ? value.table : null,
    hosted: addresses(value.hosted),
    createdToday: count(value.createdToday),
    spentToday: count(value.spentToday),
    dailyBudget: count(value.dailyBudget),
    paused: value.paused === true,
    terms: record(terms) && TERMS.every((name) => typeof terms[name] === "number") ? (Object.fromEntries(TERMS.map((name) => [name, terms[name]])) as unknown as HostTerms) : null,
    recent: (Array.isArray(value.recent) ? value.recent : []).filter(record).map((row) => ({ circle: String(row.circle ?? ""), rounds: count(row.rounds), closedAt: count(row.closedAt), closeSignature: String(row.closeSignature ?? "") })),
  };
}

/**
 * The service as it says it is. Any failure (unreachable, an error status,
 * a body that is not the service's) is `{ healthy: false }` with nothing
 * else set: it never throws, so a screen can show "not responding".
 */
export async function status(fetcher: Fetch, serviceUrl: string): Promise<ServiceStatus> {
  try {
    const response = await fetcher(`${root(serviceUrl)}/status`);
    if (!response.ok) return down();
    const body: unknown = await response.json();
    if (!record(body) || body.service !== "chitd" || !Array.isArray(body.bots)) return down();
    const host = hostOf(body.host);
    const landed = (Array.isArray(body.slots) ? body.slots : []).map((slot) => (record(slot) && record(slot.reporter) ? count(slot.reporter.lastLandedAt) : 0));
    return { healthy: true, table: host?.table ?? null, bots: addresses(body.bots), host, lastPostAt: Math.max(0, ...landed) || null };
  } catch {
    return down();
  }
}

/** `GET {serviceUrl}/healthz`: true while reference prices keep landing. Never throws. */
export async function healthz(fetcher: Fetch, serviceUrl: string): Promise<boolean> {
  try {
    return (await fetcher(`${root(serviceUrl)}/healthz`)).ok;
  } catch {
    return false;
  }
}
