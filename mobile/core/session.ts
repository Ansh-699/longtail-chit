/**
 * The session key: generated on the phone, kept in secure storage, and
 * authorised once on mainnet in the same transaction as `join`. After that
 * it signs everything in the rollup, so paying, bidding and asking for a
 * withdrawal need no wallet prompt. A withdrawal only ever pays the
 * owner's own token account, so the key cannot move funds elsewhere.
 *
 * The storage is passed in (`expo-secure-store` in the app, a map in tests).
 */
import { createKeyPairSignerFromPrivateKeyBytes, type Address, type Instruction } from "@solana/kit";
import { CONSTANTS, fromHex, openSession, sessionPda, toHex } from "chit-client";
import { sessionActive, type SessionKey } from "rollup-kit-web";

export interface SecureStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  deleteItem(key: string): Promise<void>;
}

/** Thirty days: the longest grant the program allows. */
export const SESSION_SECONDS = CONSTANTS.maxSessionSeconds;
/** A session this close to its end is replaced at the next mainnet transaction. */
export const RENEW_BEFORE_SECONDS = 3 * 24 * 3_600;

interface Stored {
  owner: string;
  /** The 32-byte private key, hex. Never leaves secure storage. */
  secret: string;
  expiresAt: number;
}

// Secure store keys allow letters, digits, ".", "-" and "_".
const storeKey = (owner: string) => `chit.session.${owner}`;

async function restore(program: Address, stored: Stored): Promise<SessionKey> {
  const key = await createKeyPairSignerFromPrivateKeyBytes(fromHex(stored.secret));
  return { owner: stored.owner as Address, key, pda: await sessionPda(program, stored.owner as Address, key.address), expiresAt: stored.expiresAt };
}

/** The stored session of `owner`, if there is one and it is still usable. */
export async function loadSession(store: SecureStore, program: Address, owner: Address, now: number): Promise<SessionKey | null> {
  const text = await store.getItem(storeKey(owner));
  if (!text) return null;
  try {
    const session = await restore(program, JSON.parse(text) as Stored);
    return sessionActive(session, owner, now) ? session : null;
  } catch {
    return null;
  }
}

/**
 * A new session key for `owner`, stored at once, with the mainnet
 * instruction that authorises it. Put `open` in the next transaction the
 * wallet signs; until it lands the key is a stranger to the program.
 */
export async function newSession(store: SecureStore, program: Address, owner: Address, now: number, random: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array = (b) => crypto.getRandomValues(b)): Promise<{ session: SessionKey; open: Instruction }> {
  const secret = random(new Uint8Array(32));
  const stored: Stored = { owner, secret: toHex(secret), expiresAt: now + SESSION_SECONDS };
  const session = await restore(program, stored);
  await store.setItem(storeKey(owner), JSON.stringify(stored));
  return { session, open: await openSession(program, { owner, key: session.key.address, expiresAt: stored.expiresAt }) };
}

/** The session to use, and the instruction to add to the next mainnet transaction when a new one is needed. */
export async function ensureSession(store: SecureStore, program: Address, owner: Address, now: number): Promise<{ session: SessionKey; open: Instruction | null }> {
  const current = await loadSession(store, program, owner, now + RENEW_BEFORE_SECONDS);
  return current ? { session: current, open: null } : newSession(store, program, owner, now);
}

export const forgetSession = (store: SecureStore, owner: Address) => store.deleteItem(storeKey(owner));

/**
 * The member's own bid of a round, kept on the phone. Nobody can read a
 * bid back from the chain, its bidder included: a sealed book serves no
 * wallet, and a commitment is a hash. A committed bid also cannot be
 * revealed without its salt.
 */
export interface PendingBid {
  round: number;
  seat: number;
  discountBps: number;
  /** Hex, 32 bytes, for a commit and reveal circle; null for a plain bid in a sealed book. */
  salt: string | null;
}

const bidKey = (circle: string) => `chit.bid.${circle}`;

export const saveBid = (store: SecureStore, circle: Address, bid: PendingBid) => store.setItem(bidKey(circle), JSON.stringify(bid));

/** The stored bid of `circle` if it belongs to `round`; an older one is dropped. */
export async function loadBid(store: SecureStore, circle: Address, round: number): Promise<PendingBid | null> {
  const text = await store.getItem(bidKey(circle));
  if (!text) return null;
  try {
    const bid = JSON.parse(text) as PendingBid;
    if (bid.round === round) return bid;
  } catch {
    // Unreadable: drop it.
  }
  await store.deleteItem(bidKey(circle));
  return null;
}
