// Shared by the devnet scripts. Every script is a dry run unless given
// --send: it builds and prints each transaction and touches nothing. A dry
// run signs with throwaway keys made on the spot and reads no key file.
//
//   node scripts/devnet-e2e.mjs                      # print the plan
//   CHIT_PROGRAM_ID=<id> node scripts/devnet-e2e.mjs --send --service <chitd url> --worker <Worker url>
//   CHIT_PROGRAM_ID=<id> node scripts/devnet-e2e.mjs --journey rehearsal --send --keypair <file> --validator <key> ...
import { address, generateKeyPairSigner } from "@solana/kit";
import * as chit from "chit-client";
import { ZERO_ADDRESS } from "rollup-kit-web";
import { banner as kitBanner, loadSigner, login, options, rpcFor, send } from "rollup-kit-web/scripts";

export { chit, rpcFor, send };

// Avoid writing RPC credentials to CI logs.
export function banner(o, title) {
  const origin = (value) => new URL(value).origin;
  kitBanner({ ...o, l1: origin(o.l1), er: origin(o.tee || o.er) }, title);
}

// Read at the same commitment as send(). A finalized read can lag an
// entire practice reveal window or show the receipt before its last pay.
export async function accountBytes(rpc, key) {
  const { value } = await rpc.getAccountInfo(key, { encoding: "base64", commitment: "confirmed" }).send();
  if (value === null) return null;
  if (typeof value?.data?.[0] !== "string" || typeof value.owner !== "string") throw new Error("Malformed account response");
  return { owner: value.owner, lamports: value.lamports, data: new Uint8Array(Buffer.from(value.data[0], "base64")) };
}

/** The id the program builds with when CHIT_PROGRAM_ID is unset: nobody holds its key. */
export const PLACEHOLDER_PROGRAM = "7h3hrzrEgVWzhBs2f47uGQMG9bTJkVx5CeVsCSJxZggF";

export function chitOptions(spec = {}) {
  const o = options({ program: process.env.CHIT_PROGRAM_ID ?? PLACEHOLDER_PROGRAM, usdc: process.env.USDC_MINT, practice: process.env.PRACTICE_MINT, tee: process.env.TEE_LOGIN === "0" ? undefined : process.env.TEE_RPC_URL, ...spec });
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

export const TEE_VALIDATOR = "MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo";
export const TEE_ENDPOINT = "https://devnet-tee.magicblock.app";

/** Private RPC tokens are scoped to the signer. Dry runs never authenticate. */
export async function rollupFor(o, signer) {
  if (!o.validatorAddress) return rpcFor(o.l1);
  if (!o.tee || !o.send) return rpcFor(o.tee || o.er);
  const door = o.tee.replace(/\/+$/, "");
  if (!LOCAL.test(door)) {
    if (![TEE_ENDPOINT, "https://devnet-tee-as.magicblock.app"].includes(door)) throw new Error("Use the devnet TEE endpoint or a local door");
    if (o.validatorAddress !== TEE_VALIDATOR ||
        (await rpcFor(door).getIdentity().send()).identity !== o.validatorAddress) throw new Error("Unexpected devnet TEE identity");
  }
  return rpcFor(`${door}/?token=${encodeURIComponent(await login(door, signer))}`);
}

export { devnetOnly } from "rollup-kit-web/scripts";
/** Solana devnet's genesis hash: what `devnetOnly` compares with. */
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
