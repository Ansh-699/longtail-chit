/**
 * The round maths, as the program computes them (`programs/chit/src/round.rs`),
 * for showing a member what an action will do before they sign. The
 * fixtures hold vectors from the Rust functions; the test runs these
 * against them.
 */
import { BPS, PRICE_SCALE, U64_MAX } from "./constants.ts";

/** This round's contribution in atoms of token 0, or `null` without a usable price. */
export function dueAmount(contributionUnits: bigint, unitValue: bigint): bigint | null {
  if (unitValue <= 0n) return null;
  const due = (contributionUnits * unitValue) / PRICE_SCALE;
  return due > 0n && due <= U64_MAX ? due : null;
}

/** Atoms of the other token that pay `amount` of token 0, rounded up; `null` when it is not accepted. */
export function altAmount(amount: bigint, altPx: bigint): bigint | null {
  if (altPx <= 0n) return null;
  const alt = (amount * PRICE_SCALE + altPx - 1n) / altPx;
  return alt <= U64_MAX ? alt : null;
}

/** What `alt` atoms of the other token are worth in token 0, rounded down. */
export function altWorth(alt: bigint, altPx: bigint): bigint {
  const worth = (alt * altPx) / PRICE_SCALE;
  return worth > U64_MAX ? U64_MAX : worth;
}

export const lateFee = (due: bigint, lateBps: number): bigint => (due * BigInt(lateBps)) / BPS;

/** `amount * bps / 10_000`, rounded down. */
export const shareOf = (amount: bigint, bps: number): bigint => (amount * BigInt(Math.min(bps, Number(BPS)))) / BPS;

export interface Split {
  /** What the winner takes. */
  payout: bigint;
  /** What each other active seat receives. */
  share: bigint;
  /** The remainder, kept for the next pot. */
  carry: bigint;
}

/** How a pot is divided at `discountBps` among the winner and `others` seats. */
export function split(pot: bigint, discountBps: number, others: number): Split {
  if (others === 0) return { payout: pot, share: 0n, carry: 0n };
  const dividend = shareOf(pot, discountBps);
  const share = dividend / BigInt(others);
  return { payout: pot - dividend, share, carry: dividend - share * BigInt(others) };
}

/** Seconds between two ticks of a circle's crank. */
export const tickSeconds = (window: number): number => Math.min(60, Math.max(5, Math.floor(window / 4)));

export interface BidPreview extends Split {
  /** The part of the payout held back and released as the winner keeps paying. */
  held: bigint;
  /** What reaches the winner's balance at once. */
  now: bigint;
}

/**
 * "You receive X, others each get Y" for a bid of `discountBps`. `pot` is
 * what the round has collected (plus the carry), `others` the other active
 * seats. The last round has no discount and no holdback.
 */
export function previewBid(a: { pot: bigint; discountBps: number; others: number; holdbackBps: number; last: boolean }): BidPreview {
  const parts = split(a.pot, a.last ? 0 : a.discountBps, a.others);
  const held = a.last ? 0n : shareOf(parts.payout, a.holdbackBps);
  return { ...parts, held, now: parts.payout - held };
}

export type Sha256 = (bytes: Uint8Array) => Promise<Uint8Array>;

const webSha256: Sha256 = async (bytes) => new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes as BufferSource));

/**
 * What a bidder commits to in a commit and reveal circle:
 * `sha256(discount_bps u16 LE || salt [32] || seat u8)`. Keep the salt: the
 * bid cannot be revealed without it. Pass `sha256` where WebCrypto is
 * missing (React Native: `expo-crypto`).
 */
export async function commitment(discountBps: number, salt: Uint8Array, seat: number, sha256: Sha256 = webSha256): Promise<Uint8Array> {
  if (salt.length !== 32) throw new Error("the salt is 32 bytes");
  if (!Number.isInteger(discountBps) || discountBps < 0 || discountBps > 0xffff) throw new RangeError("discount out of range");
  const bytes = new Uint8Array(35);
  bytes[0] = discountBps & 0xff;
  bytes[1] = discountBps >> 8;
  bytes.set(salt, 2);
  bytes[34] = seat;
  return sha256(bytes);
}
