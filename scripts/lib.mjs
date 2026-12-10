// Shared by the devnet scripts. Every script is a dry run unless given
// --send: it builds and prints each transaction and touches nothing. A dry
// run signs with throwaway keys made on the spot and reads no key file.
//
//   node scripts/devnet-e2e.mjs                      # print the plan
//   CHIT_PROGRAM_ID=<id> node scripts/devnet-e2e.mjs --send --keypair <file> --validator <key> ...
import { address, generateKeyPairSigner } from "@solana/kit";
import * as chit from "chit-client";
import { ZERO_ADDRESS } from "rollup-kit-web";
import { accountBytes, banner, loadSigner, options, rpcFor, send } from "rollup-kit-web/scripts";

export { accountBytes, banner, chit, rpcFor, send };

/** The id the program builds with when CHIT_PROGRAM_ID is unset: nobody holds its key. */
export const PLACEHOLDER_PROGRAM = "7h3hrzrEgVWzhBs2f47uGQMG9bTJkVx5CeVsCSJxZggF";

export function chitOptions(spec = {}) {
  const o = options({ program: process.env.CHIT_PROGRAM_ID ?? PLACEHOLDER_PROGRAM, usdc: process.env.USDC_MINT, practice: process.env.PRACTICE_MINT, tee: process.env.TEE_RPC_URL, ...spec });
  if (o.send && o.program === PLACEHOLDER_PROGRAM) throw new Error("--send needs the deployed program: set CHIT_PROGRAM_ID or --program");
  return { ...o, program: address(o.program), validatorAddress: o.validator ? address(o.validator) : null };
}

const LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/;
/** True when both endpoints are on this machine. */
export const isLocal = (o) => LOCAL.test(o.l1) && LOCAL.test(o.er);

/** The user's keypair with --send; a throwaway key in a dry run. */
export const signerFor = (o) => (o.send ? loadSigner(o.keypair) : generateKeyPairSigner());

export const mintOr = (value, label) => {
  if (value) return address(value);
  console.log(`  (no ${label} given: using a placeholder address in this dry run)`);
  return ZERO_ADDRESS;
};

/** Polls `read` until `done(value)`; a dry run does not wait. */
export async function until(o, label, read, done, seconds = 120) {
  if (!o.send) return console.log(`[dry-run] wait: ${label}`);
  for (let i = 0; i < seconds; i++) {
    if (done(await read())) return console.log(`ok: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`timed out waiting: ${label}`);
}

/** A check of the run: printed in a dry run, thrown on with --send. */
export function check(o, label, ok) {
  if (!o.send) return console.log(`[dry-run] check: ${label}`);
  if (!ok) throw new Error(`CHECK FAILED: ${label}`);
  console.log(`CHECK OK: ${label}`);
}

export const circleOn = async (rpc, circle) => {
  const account = await accountBytes(rpc, circle);
  return account ? { owner: account.owner, state: chit.decodeCircle(account.data) } : null;
};
