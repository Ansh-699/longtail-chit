// What a deployment takes, and the two instructions that initialise it.
// This script never deploys: it prints the build and deploy commands for
// you to run, then (with --send) sends init_config and init_ref.
//
//   node scripts/deploy.mjs
//   node scripts/deploy.mjs --send --program <id> --validator <key> --usdc <mint> --practice <mint> \
//        --reporter <key> --attester <key> [--alt <mint>]
import { ZERO_ADDRESS } from "rollup-kit-web";

import { banner, chit, chitOptions, mintOr, rpcFor, send, signerFor } from "./lib.mjs";

const o = chitOptions({ reporter: undefined, attester: undefined, alt: undefined });
banner(o, "Chit: deploy and initialise");
console.log(`
1. Build with the program's own address, then deploy it yourself:
     CHIT_PROGRAM_ID=<id> cargo build-sbf --manifest-path programs/chit/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/deploy
     solana program deploy target/deploy/chit.so --program-id <program keypair> --url <cluster>
   Build chitd and the app with the same CHIT_PROGRAM_ID.
2. init_config, below. It is first come, first served: send it in the same sitting as the deploy.
3. init_ref in the rollup, below, by the reporter.
`);

const admin = await signerFor(o);
const roles = {
  reporter: o.reporter ? o.reporter : admin.address,
  attester: o.attester ? o.attester : admin.address,
  usdcMint: mintOr(o.usdc, "--usdc"),
  practiceMint: mintOr(o.practice, "--practice"),
  altMints: [o.alt ?? ZERO_ADDRESS, ZERO_ADDRESS],
};
console.log(`program ${o.program}\nmode    ${o.validatorAddress ? `rollup, validator ${o.validatorAddress}` : "local (no validator: nothing is delegated)"}`);
await send(o, rpcFor(o.l1), "init_config", [await chit.initConfig(o.program, { admin: admin.address, validator: o.validatorAddress, ...roles })], admin);
if (roles.reporter === admin.address) {
  await send(o, rpcFor(o.validatorAddress ? (o.tee ?? o.er) : o.l1), "init_ref", [await chit.initRef(o.program, { reporter: admin.address })], admin);
} else {
  console.log("init_ref: the reporter is another key; run chitd's key through this script with --reporter unset, or send init_ref from it.");
}
console.log("\nNext: start chitd (it posts the reference values), then scripts/devnet-e2e.mjs.");
