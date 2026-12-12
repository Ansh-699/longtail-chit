// What a deployment takes, and the instructions that initialise it.
// This script never deploys: it prints the build and deploy commands for
// you to run, then (with --send) sends init_config, the sponsor's first
// top-up in rollup mode, and init_ref.
//
//   node scripts/deploy.mjs
//   node scripts/deploy.mjs --send --program <id> --validator <key> --usdc <mint> --practice <mint> \
//        --reporter <key> --attester <key> [--alt <mint>] [--sponsor-topup <lamports>]
import { topUp, topUpRentPoolPda, transferInstruction, withFreshNonce, ZERO_ADDRESS } from "rollup-kit-web";

import { accountBytes, banner, chit, chitOptions, isLocal, mintOr, rollupFor, rpcFor, send, signerFor, until } from "./lib.mjs";

const o = chitOptions({ reporter: undefined, attester: undefined, alt: undefined, "sponsor-topup": "10000000" });
banner(o, "Chit: deploy and initialise");
console.log(`
1. Build with the program's own address, then deploy it yourself:
     CHIT_PROGRAM_ID=<id> cargo build-sbf --manifest-path programs/chit/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/deploy
     solana program deploy target/deploy/chit.so --program-id <program keypair> --url <cluster>
   Build chitd and the app with the same CHIT_PROGRAM_ID.
2. init_config, below, signed by the program's upgrade authority (--keypair): the program
   checks its ProgramData account and refuses anyone else, and refuses for good once upgrades
   are disabled. In rollup mode it delegates the sponsor, which then gets its first top-up in the rollup.
3. init_ref in the rollup, below, by the reporter: Ref at a nonce the sponsor keeps (another
   nonce while one is refused as AddressTaken, someone having funded its address).
`);

const admin = await signerFor(o);
const er = await rollupFor(o, admin);
const initRef = () => withFreshNonce(async (nonce) => send(o, er, "init_ref", [await chit.initRef(o.program, { reporter: admin.address, nonce })], admin));
if (o.has("ref-only")) {
  await initRef();
} else {
  if (o.send && (!o.usdc || !o.practice || o.usdc === o.practice)) throw new Error("init_config needs distinct --usdc and --practice mints");
  const roles = {
    reporter: o.reporter ? o.reporter : admin.address,
    attester: o.attester ? o.attester : admin.address,
    usdcMint: mintOr(o.usdc, "--usdc"),
    practiceMint: mintOr(o.practice, "--practice"),
    altMints: [o.alt ?? ZERO_ADDRESS, ZERO_ADDRESS],
  };
  const l1 = rpcFor(o.l1);
  console.log(`program ${o.program}\nmode    ${o.validatorAddress ? `rollup, validator ${o.validatorAddress}` : "local (no validator: nothing is delegated)"}`);
  await send(o, l1, "init_config", [await chit.initConfig(o.program, { admin: admin.address, validator: o.validatorAddress, ...roles })], admin);

  if (o.validatorAddress) {
    // A delegated account that holds only its rent cannot pay for anything in
    // the rollup (07-rollup-findings rule 1). chitd keeps it topped up after this.
    const sponsor = await chit.sponsorPda(o.program);
    const amount = BigInt(o["sponsor-topup"]);
    const before = o.send ? ((await accountBytes(er, sponsor))?.lamports ?? 0n) : 0n;
    if (isLocal(o)) {
      // The ephemeral SPL program pays the rent of each transfer's one-shot
      // accounts from a shared pool, which a fresh local validator starts empty.
      await send(o, l1, "fund the ephemeral SPL rent pool (local validator only)", [transferInstruction(admin.address, await topUpRentPoolPda(), 50_000_000)], admin);
    }
    await send(o, l1, `top up the sponsor in the rollup (${amount} lamports)`, [await topUp(admin.address, sponsor, amount)], admin);
    await until(o, "the sponsor's top-up reached the rollup", async () => (await accountBytes(er, sponsor))?.lamports ?? 0n, (lamports) => lamports >= before + amount, 60);
  }

  if (roles.reporter === admin.address) {
    await initRef();
  } else {
    console.log("Run again with --ref-only --keypair <reporter file> and the same endpoints, --program and --validator.");
  }
}
console.log("\nNext: start chitd (it posts the reference values and tops up delegated fee payers), then scripts/devnet-e2e.mjs.");
