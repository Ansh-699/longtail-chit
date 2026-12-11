/** Every address the program derives. */
import type { Address } from "@solana/kit";
import { addressBytes, ataPda, crankPda as kitCrankPda, crankSeed, pda, sessionPda, type Int } from "rollup-kit-web";

import { CONSTANTS, PERMISSION_PROGRAM_ID, VRF_PROGRAM_ID } from "./constants.ts";

const { seeds } = CONSTANTS;

export function u64le(value: Int): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out;
}

export function fromHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-f]/i.test(hex)) throw new Error("not hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
}

export const toHex = (bytes: ArrayLike<number>) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export const configPda = (program: Address) => pda(program, [seeds.config]);
/** Pays the rent of `Ref` in the rollup and keeps its nonce (`decodeSponsor`). */
export const sponsorPda = (program: Address) => pda(program, [seeds.sponsor]);
/** The reference values: an ephemeral account `init_ref` makes at a nonce the sponsor keeps. */
export const refPda = (program: Address, nonce: Uint8Array) => pda(program, [seeds.ref, nonce]);
export const recordPda = (program: Address, wallet: Address) => pda(program, [seeds.record, addressBytes(wallet)]);
export const circlePda = (program: Address, organiser: Address, id: Int) => pda(program, [seeds.circle, addressBytes(organiser), u64le(id)]);
/** The mainnet book: never delegated; it holds the bids in local mode and stays, empty, after the circle closes. */
export const bookPda = (program: Address, circle: Address) => pda(program, [seeds.book, addressBytes(circle)]);
/**
 * The rollup's book of bids: an ephemeral account `seal` makes at a nonce
 * (`circle.sealNonce`), which no commit can take to mainnet. Nobody can
 * know the address before `seal` lands, so nobody can block it.
 */
export const bidsPda = (program: Address, circle: Address, nonce: Uint8Array) => pda(program, [seeds.bids, addressBytes(circle), nonce]);
/** The open round's contribution, which `seal` makes at the same nonce. */
export const livePda = (program: Address, circle: Address, nonce: Uint8Array) => pda(program, [seeds.live, addressBytes(circle), nonce]);
export const receiptPda = (program: Address, circle: Address, wallet: Address) => pda(program, [seeds.receipt, addressBytes(circle), addressBytes(wallet)]);
/** The circle's token account of `mint`; it is its own authority. */
export const vaultPda = (program: Address, circle: Address, mint: Address) => pda(program, [seeds.vault, addressBytes(circle), addressBytes(mint)]);
/** The Hydra crank that ticks `circle`: `["crank", circle, seed]`, the seed ending with the nonce the circle keeps (`circle.crankNonce`). */
export const crankPda = (circle: Address, nonce: Uint8Array) => kitCrankPda(circle, crankSeed(fromHex(CONSTANTS.crankSeed), nonce));
/** Where the private rollup keeps the permission of `account`. */
export const permissionPda = (account: Address) => pda(PERMISSION_PROGRAM_ID, ["permission:", addressBytes(account)]);
/** Signs the program's randomness requests. */
export const programIdentityPda = (program: Address) => pda(program, ["identity"]);
/** The VRF program's signer for callbacks into `program`. */
export const vrfCallbackSignerPda = (program: Address) => pda(VRF_PROGRAM_ID, ["identity", addressBytes(program)]);

export { ataPda, sessionPda };
