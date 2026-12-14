/**
 * The transactions this phone sent or asked for, per wallet and circle,
 * newest first: what the Activity tab links to an explorer. The chain is
 * the record; this is only the list of where to look, kept on the phone.
 */
import type { Address } from "@solana/kit";

import type { Layer } from "./chain.ts";
import type { SecureStore } from "./session.ts";

export interface Sent {
  label: string;
  layer: Layer;
  signature: string;
  /** Unix seconds. */
  at: number;
}

/** A layer as the screens name it. */
export const layerName = (layer: Layer, cluster: "solana:devnet" | "solana:mainnet" = "solana:devnet"): string =>
  layer === "rollup" ? "MagicBlock rollup" : cluster === "solana:devnet" ? "Solana devnet" : "Solana";

/**
 * How a logged transaction is announced, and what the emulator journey
 * reads off the screen: "Transaction <label> on <layer> <signature>".
 */
export const sentLabel = (sent: Sent, cluster: "solana:devnet" | "solana:mainnet" = "solana:devnet"): string => `Transaction ${sent.label} on ${layerName(sent.layer, cluster)} ${sent.signature}`;

/** Entries kept per wallet and circle. */
export const LOG_MAX = 40;
/** The scope of a wallet's transactions that belong to no circle: the faucet's drip, returning the funds. */
export const WALLET_LOG = "wallet";

// Secure store keys allow letters, digits, ".", "-" and "_".
const logKey = (wallet: Address, scope: string) => `chit.log.${wallet}.${scope}`;
const isSent = (row: unknown): row is Sent => {
  const sent = row as Sent | null;
  return !!sent && typeof sent.label === "string" && (sent.layer === "l1" || sent.layer === "rollup") && typeof sent.signature === "string" && typeof sent.at === "number";
};

/** The log of `scope` (a circle's address, or `WALLET_LOG`), newest first. Anything unreadable is an empty log. */
export async function loadLog(store: SecureStore, wallet: Address, scope: string): Promise<Sent[]> {
  try {
    const rows: unknown = JSON.parse((await store.getItem(logKey(wallet, scope))) ?? "[]");
    return Array.isArray(rows) ? rows.filter(isSent) : [];
  } catch {
    return [];
  }
}

/** Adds `entries` (in the order they were sent) on top of the log, keeps the newest `LOG_MAX` and returns them. */
export async function appendLog(store: SecureStore, wallet: Address, scope: string, entries: readonly Sent[]): Promise<Sent[]> {
  const next = [...entries].reverse().concat(await loadLog(store, wallet, scope)).slice(0, LOG_MAX);
  await store.setItem(logKey(wallet, scope), JSON.stringify(next));
  return next;
}
