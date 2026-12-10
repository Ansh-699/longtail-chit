// Does MagicBlock's rollup commit a delegated account on its own once the
// account's commit frequency has passed? If it did, Chit's book could reach
// Solana with an open round's bids in it, whatever the program does. Also:
// can a program commit an ephemeral account, and does a private permission
// hide one behind the door. Runs the probe program (spikes/probe), not
// Chit, against the local rollup; nothing leaves this machine.
//
//   solana-keygen new --no-bip39-passphrase --silent -o target/e2e/probe-id.json
//   ID=$(solana-keygen pubkey target/e2e/probe-id.json)
//   cargo build-sbf --manifest-path spikes/probe/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/e2e
//   LOCAL_ROLLUP_PRIVATE=1 LOCAL_ROLLUP_MINUTES=4 ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/probe.so" -- \
//     node scripts/spike-autocommit.mjs --program "$ID" --send [--watch 60] [--out <file>]
//
// The probe is delegated with a commit frequency of 1,000 ms (rollup-kit's
// delegate asks for u32::MAX, 49.7 days), then written in the rollup every
// 2 s for --watch seconds while its copy on Solana is read every 500 ms.
// Then the program's own commit, as a control that the watch sees one.
import { writeFileSync } from "node:fs";
import { address, generateKeyPairSigner, lamports } from "@solana/kit";
import { addressBytes, commitTail, Data, DELEGATION_PROGRAM_ID, delegationTail, instruction, MAGIC_PROGRAM_ID, MAGIC_VAULT_ID, pda, r, SYSTEM_PROGRAM_ID, w, ws } from "rollup-kit-web";
import { accountBytes, CLUSTERS, login, options, rpcFor, send } from "rollup-kit-web/scripts";

import { isLocal } from "./lib.mjs";

const LOCAL_VALIDATOR = address("mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev");
const PERMISSION_PROGRAM_ID = address("ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1");
const FREQUENCY_MS = 1_000;
const o = options({ program: "", door: "http://127.0.0.1:6699", watch: "60", out: "" });
// This machine only: the kit's options default to devnet.
if (!o.get("l1") && !process.env.L1_RPC_URL) o.l1 = CLUSTERS.localnet;
if (!o.get("er") && !process.env.ER_RPC_URL) o.er = CLUSTERS["er-local"];
if (!isLocal(o) || !isLocal({ l1: o.door, er: o.door })) throw new Error(`spike-autocommit only runs against this machine: ${o.l1}, ${o.er}, ${o.door}`);
const program = address(o.program || "11111111111111111111111111111111");
const [l1, er] = [rpcFor(o.l1), rpcFor(o.er)];
const watchSeconds = Number(o.watch);

const results = [];
const facts = {};
const check = (name, pass, detail = "") => {
  if (!o.send) return console.log(`[dry-run] check: ${name}`);
  results.push({ check: name, pass: !!pass, detail: String(detail) });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const u64At = (data, at = 0) => (data && data.length >= at + 8 ? new DataView(data.buffer, data.byteOffset).getBigUint64(at, true) : null);
const valueOn = async (rpc, account) => u64At((await accountBytes(rpc, account).catch(() => null))?.data);
const refusal = (promise) => promise.then(() => null, (error) => error);

// ---- instructions --------------------------------------------------------
const probe = await pda(program, ["probe", new Uint8Array([1])]);
const sealed = await pda(program, ["sealed", new Uint8Array([1])]);
const permission = await pda(PERMISSION_PROGRAM_ID, ["permission:", addressBytes(sealed)]);
const delegateIx = async (payer) =>
  instruction(program, new Data(0).u8(1).u32(FREQUENCY_MS).key(LOCAL_VALIDATOR).u64(50_000_000n), [ws(payer), w(probe), r(SYSTEM_PROGRAM_ID), ...(await delegationTail(probe, program))]);
const writeIx = (account, value) => instruction(program, new Data(1).u64(value), [w(account)]);
const commitIx = async (account) => instruction(program, new Data(2).u8(1).key(LOCAL_VALIDATOR), [w(probe), w(account), ...(await commitTail(LOCAL_VALIDATOR))]);
const ephemeralIx = () => instruction(program, new Data(3).u8(1), [w(probe), w(sealed), w(MAGIC_VAULT_ID), r(MAGIC_PROGRAM_ID)]);
const sealIx = () => instruction(program, new Data(4).u8(1), [w(probe), r(sealed), w(permission), w(MAGIC_VAULT_ID), r(MAGIC_PROGRAM_ID), r(PERMISSION_PROGRAM_ID)]);

// ---- 0. A payer --------------------------------------------------------------
const payer = await generateKeyPairSigner();
if (o.send) {
  const signature = await l1.requestAirdrop(payer.address, lamports(10_000_000_000n)).send();
  for (let i = 0; i < 60 && !(await l1.getSignatureStatuses([signature]).send()).value[0]?.confirmationStatus; i++) await wait(500);
}

// ---- 1. Delegate with a 1-second commit frequency ---------------------------------
await send(o, l1, `delegate the probe, commit frequency ${FREQUENCY_MS} ms`, [await delegateIx(payer.address)], payer);
if (o.send) {
  const record = await accountBytes(l1, await pda(DELEGATION_PROGRAM_ID, ["delegation", addressBytes(probe)]));
  // DelegationRecord: discriminator 8, authority 32, owner 32, delegation slot 8, lamports 8, commit_frequency_ms u64.
  const recorded = u64At(record?.data, 88);
  check("the delegation record holds the probe's commit frequency", recorded === BigInt(FREQUENCY_MS), `commit_frequency_ms ${recorded}`);
  check("the probe is the delegation program's on Solana", (await accountBytes(l1, probe))?.owner === DELEGATION_PROGRAM_ID);
  for (let i = 0; i < 60 && (await accountBytes(er, probe).catch(() => null))?.owner !== program; i++) await wait(500);
  check("the rollup holds the probe as the program's", (await accountBytes(er, probe))?.owner === program);
}

// ---- 2. Write in the rollup; watch Solana ----------------------------------------
let written = 0n;
const seenOnL1 = new Set();
if (o.send) {
  const started = Date.now();
  let nextWrite = 0;
  while (Date.now() - started < watchSeconds * 1000) {
    if (Date.now() >= nextWrite) {
      written += 1n;
      await send(o, er, `write ${written} in the rollup`, [writeIx(probe, written)], payer, [], () => {});
      nextWrite = Date.now() + 2_000;
    }
    seenOnL1.add(String(await valueOn(l1, probe)));
    await wait(500);
  }
  const signatures = (await l1.getSignaturesForAddress(probe).send()).map((entry) => entry.signature);
  facts.watch = { seconds: watchSeconds, writes: Number(written), frequencyMs: FREQUENCY_MS, valuesSeenOnSolana: [...seenOnL1], solanaSignaturesOfProbe: signatures.length };
  check(
    `in ${watchSeconds} s (${Math.round((watchSeconds * 1000) / FREQUENCY_MS)} commit frequencies) the rollup committed nothing on its own`,
    seenOnL1.size === 1 && seenOnL1.has("0"),
    `${written} writes in the rollup (last ${written}); the value on Solana read ${[...seenOnL1].join(", ")}; ${signatures.length} Solana transactions name the probe (the delegation)`,
  );
}

// ---- 3. Control: the program's own commit does reach Solana ---------------------------
const commitStarted = Date.now();
await send(o, er, "commit (the program asks for it)", [await commitIx(probe)], payer);
if (o.send) {
  let landed = null;
  for (let i = 0; i < 100; i++) {
    if ((await valueOn(l1, probe)) === written) {
      landed = Date.now() - commitStarted;
      break;
    }
    await wait(100);
  }
  facts.programCommitMs = landed;
  check("the watch sees a commit: the program's own reached Solana", landed !== null, `value ${written} on Solana ${landed} ms after the commit was sent`);
  // After a first commit, still nothing on its own.
  const after = written;
  const values = new Set();
  for (let i = 0; i < 10; i++) {
    written += 1n;
    await send(o, er, `write ${written} in the rollup`, [writeIx(probe, written)], payer, [], () => {});
    await wait(1_500);
    values.add(String(await valueOn(l1, probe)));
  }
  check("after that commit, 15 s more of writes stay in the rollup", values.size === 1 && values.has(String(after)), `Solana read ${[...values].join(", ")}; the rollup holds ${written}`);
}

// ---- 4. An ephemeral account: never on Solana, and no commit takes it there --------------
await send(o, er, "create the ephemeral account (the probe pays)", [ephemeralIx()], payer);
await send(o, er, "write 42 into it", [writeIx(sealed, 42n)], payer);
if (o.send) {
  check("the ephemeral account holds 42 in the rollup and does not exist on Solana", (await valueOn(er, sealed)) === 42n && (await accountBytes(l1, sealed)) === null);
  const refused = await refusal(send(o, er, "commit the ephemeral account", [await commitIx(sealed)], payer));
  const reason = refused ? (refused.logs?.filter((line) => /rror|not|delegat/i.test(line)).slice(-2).join(" | ") || String(refused.message).split("\n")[0]) : "it went through";
  facts.ephemeralCommit = reason;
  await wait(2_000);
  check("the program cannot commit an ephemeral account", refused !== null && (await accountBytes(l1, sealed)) === null, reason);
}

// ---- 5. A private permission on the ephemeral account ------------------------------------
await send(o, er, "seal it: a private permission with no members", [sealIx()], payer);
if (o.send) {
  const token = await login(o.door, payer);
  const through = await fetch(`${o.door}/?token=${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [sealed, { encoding: "base64" }] }) }).then((response) => response.json());
  check("through the door nobody reads the sealed ephemeral account, the wallet that paid for it included", !through.result?.value, through.result?.value ? "returned data" : JSON.stringify(through.error ?? "no account"));
  await send(o, rpcFor(`${o.door}/?token=${token}`), "write 43 through the door", [writeIx(sealed, 43n)], payer, [], console.log, er);
  check("a wallet that cannot read it still writes it", (await valueOn(er, sealed)) === 43n, "read on the rollup's own port");
}

if (!o.send) {
  console.log("\nDry run complete: nothing was sent.");
  process.exit(0);
}
const failed = results.filter((x) => !x.pass);
if (o.out) writeFileSync(o.out, JSON.stringify({ program, results, facts }, null, 2));
console.log(`\n${JSON.stringify(facts)}\n${results.length - failed.length} of ${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
