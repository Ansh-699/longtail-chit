/**
 * The session key: generated on the phone, kept in secure storage, and
 * authorised on mainnet for a day in the same transaction as `join`. Until
 * then it signs everything in the rollup, so paying, bidding and asking for a
 * withdrawal need no wallet prompt. A withdrawal only ever pays the
 * owner's own token account, so the key cannot move funds elsewhere.
 *
 * The storage is passed in (`expo-secure-store` in the app, a map in tests).
 */
import { createKeyPairSignerFromPrivateKeyBytes, type Address, type Instruction } from "@solana/kit";
import { CONSTANTS, fromHex, openSession, sessionPda, toHex } from "chit-client";
import { decodeSession, fetchAccounts, sessionActive, tryDecode, type SessionKey } from "rollup-kit-web";

export interface SecureStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  deleteItem(key: string): Promise<void>;
}

/** A day: long enough for a table and the evening after it, short for a key that sits on a phone (the program allows thirty days). */
export const SESSION_SECONDS = 24 * 3_600;
/** A session this close to its end is replaced at the next mainnet transaction: an hour, several tables' worth. */
export const RENEW_BEFORE_SECONDS = 3_600;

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
export async function ensureSession(store: SecureStore, program: Address, owner: Address, now: number, rpc?: Parameters<typeof fetchAccounts>[0]): Promise<{ session: SessionKey; open: Instruction | null }> {
  const current = await loadSession(store, program, owner, now + RENEW_BEFORE_SECONDS);
  if (!current) return newSession(store, program, owner, now);
  // A rejected wallet prompt or a closed session leaves a local key with
  // no grant. Check the PDA before trusting the stored expiration.
  if (rpc) {
    const [account] = await fetchAccounts(rpc, [current.pda]);
    const grant = tryDecode(account, decodeSession);
    if (account?.owner !== program || grant?.owner !== owner || grant.key !== current.key.address ||
      grant.actions !== CONSTANTS.action.all || grant.expiresAt !== BigInt(current.expiresAt)) {
      return newSession(store, program, owner, now);
    }
  }
  return { session: current, open: null };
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
  /** Set once `reveal_bid` for this bid was confirmed, so a restart neither reveals again nor forgets that it did. */
  revealed?: boolean;
}

const bidKey = (circle: string, owner: Address) => `chit.bid.${owner}.${circle}`;

export const saveBid = (store: SecureStore, circle: Address, owner: Address, bid: PendingBid) => store.setItem(bidKey(circle, owner), JSON.stringify(bid));

/** The stored bid of `circle` if it belongs to `round`; an older one is dropped. */
export async function loadBid(store: SecureStore, circle: Address, owner: Address, round: number): Promise<PendingBid | null> {
  const text = await store.getItem(bidKey(circle, owner));
  if (!text) return null;
  try {
    const bid = JSON.parse(text) as PendingBid;
    if (bid.round === round) return bid;
    // A read from the committed layer can lag the accepted rollup bid.
    if (bid.round > round) return null;
  } catch {
    // Unreadable: drop it.
  }
  await store.deleteItem(bidKey(circle, owner));
  return null;
}

/** Keep a replacement separate from the last confirmed bid. A lost RPC
 * reply can mean either bid is on chain, so preserve both reveal salts.
 * A confirmed send replaces the older copy and clears the draft. */
const draftKey = (circle: Address, owner: Address) => `chit.draft.${owner}.${circle}`;
export const stageBid = (store: SecureStore, circle: Address, owner: Address, bid: PendingBid) =>
  store.setItem(draftKey(circle, owner), JSON.stringify(bid));
export async function stagedBid(store: SecureStore, circle: Address, owner: Address, round: number): Promise<PendingBid | null> {
  const key = draftKey(circle, owner);
  const text = await store.getItem(key);
  if (!text) return null;
  try {
    const bid = JSON.parse(text) as PendingBid;
    if (bid.round === round) return bid;
    // A read from the committed layer can lag the accepted rollup bid.
    if (bid.round > round) return null;
  } catch {
    // Discard just the unreadable draft. A confirmed bid stays intact.
  }
  await store.deleteItem(key);
  return null;
}
export async function confirmBid(store: SecureStore, circle: Address, owner: Address, bid: PendingBid) {
  await saveBid(store, circle, owner, bid);
  await store.deleteItem(draftKey(circle, owner));
}
