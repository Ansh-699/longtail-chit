/**
 * Seeker Genesis Token attestation. A wallet signs a nonce; the Worker
 * looks for a Genesis Token among the wallet's Token-2022 holdings; when
 * it finds one, the attester key writes it into the wallet's record with
 * the program's `attest` instruction. A real circle only admits wallets
 * with that record.
 *
 * Solana Mobile publishes the group and an example token at
 * https://docs.solanamobile.com/solana-mobile-stack/seeker-genesis-token
 * Run SGT_LIVE=1 pnpm --filter chit-worker test live to check both
 * constants against that mint through a read-only RPC call.
 */
import type { Address } from "@solana/kit";
import { decodeRecord, recordPda } from "chit-client";

import { checkNonce, sgtMessage, signedBy } from "./auth.ts";
import { Refused, type Accounts } from "./push.ts";

export const SGT_MINT_AUTHORITY = "GT2zuHVaZQYZSyQMgJPLzvkmyztfyXg2NJunqFp4p3A4";
export const SGT_GROUP = "GT22s89nU4iWFkNXj1Bw6uYhJJWDRPpShHt4Bk8f99Te";
/** A wallet's holdings are looked through this far. */
export const MAX_MINTS = 50;

export interface SgtEnv {
  SERVICE_TOKEN?: string;
  CHIT_PROGRAM_ID?: string;
  SGT_MINT_AUTHORITY?: string;
  SGT_GROUP?: string;
}

export interface SgtChain extends Accounts {
  /** Mints of the Token-2022 accounts the wallet holds exactly one whole token in. */
  heldMints(owner: string): Promise<string[]>;
  /** `getAccountInfo(mint, jsonParsed).value.data.parsed.info`, or null. */
  mintInfo(mint: string): Promise<Record<string, unknown> | null>;
  /** Sends `attest(wallet, sgtMint)` signed by the attester; returns the signature. */
  attest(wallet: string, sgtMint: string): Promise<string>;
}

interface Extension {
  extension?: string;
  state?: Record<string, unknown>;
}

/** True when a parsed Token-2022 mint is a Genesis Token: minted by the Genesis authority into the Genesis group. */
export function isGenesisToken(info: Record<string, unknown> | null, authority: string, group: string): boolean {
  if (!info || info.mintAuthority !== authority) return false;
  const extensions = Array.isArray(info.extensions) ? (info.extensions as Extension[]) : [];
  const member = extensions.find((e) => e.extension === "tokenGroupMember");
  return member?.state?.group === group;
}

/** `POST /v1/sgt/verify`: `{ wallet, nonce, signature }` over `sgtMessage(wallet, nonce)`. */
export async function verify(env: SgtEnv, chain: SgtChain, body: Record<string, unknown>, now: number): Promise<{ sgtMint: string; signature: string | null }> {
  const { wallet, nonce, signature } = body;
  if (![wallet, nonce, signature].every((v) => typeof v === "string" && v.length > 0 && v.length <= 256)) throw new Refused(400, "wallet, nonce and signature are required");
  const w = wallet as string;
  if (!env.SERVICE_TOKEN || !env.CHIT_PROGRAM_ID) throw new Refused(503, "the worker is not configured");
  if (!(await checkNonce(env.SERVICE_TOKEN, w, nonce as string, now))) throw new Refused(401, "the nonce is not ours or has expired");
  if (!(await signedBy(w, sgtMessage(w, nonce as string), signature as string))) throw new Refused(401, "the signature does not match");

  const [authority, group] = [env.SGT_MINT_AUTHORITY || SGT_MINT_AUTHORITY, env.SGT_GROUP || SGT_GROUP];
  let sgtMint: string | null = null;
  for (const mint of (await chain.heldMints(w)).slice(0, MAX_MINTS)) {
    if (isGenesisToken(await chain.mintInfo(mint), authority, group)) {
      sgtMint = mint;
      break;
    }
  }
  if (!sgtMint) throw new Refused(403, "no Seeker Genesis Token in this wallet");

  // Already on the record: nothing to send, nothing to pay.
  const program = env.CHIT_PROGRAM_ID as Address;
  const record = await chain.account(await recordPda(program, w as Address));
  if (record && record.owner === program) {
    try {
      if (decodeRecord(record.data).sgtMint === sgtMint) return { sgtMint, signature: null };
    } catch {
      // Not a record: attest writes it.
    }
  }
  return { sgtMint, signature: await chain.attest(w, sgtMint) };
}
