// Chit end to end on a local Solana validator and a local MagicBlock rollup,
// in rollup mode: fresh wallets, three members, three rounds, a withdrawal
// with its post-commit action, the finish, and the final state on the
// mainnet-layer accounts (vault empty, money conserved, records written,
// circle closed). One refusal (a bid above the maximum) and one retry of a
// post-commit action by hand. Exit code 1 if any check fails.
//
//   ID=$(solana-keygen pubkey <a throwaway keypair under target/e2e>)
//   AUTHORITY=target/e2e/authority.json   # another throwaway keypair: the upgrade authority
//   CHIT_PROGRAM_ID=$ID cargo build-sbf --manifest-path programs/chit/Cargo.toml \
//     --features bpf-entrypoint,local-vrf --sbf-out-dir target/e2e
//   LOCAL_ROLLUP_PRIVATE=1 LOCAL_ROLLUP_VRF=base ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/chit.so@$AUTHORITY" -- \
//     node scripts/local-e2e.mjs --program "$ID" --authority "$AUTHORITY" --send
//
// `init_config` accepts only the program's upgrade authority, so the
// launcher loads the program with one ("<id>=<so>@<keypair>"; a program
// loaded as "<id>=<so>" has upgrades disabled and can never be
// initialised) and that keypair is the run's admin.
//
// The program must be built with the address it is loaded at (the VRF
// identities are derived from it at compile time) and with `local-vrf`;
// target/e2e keeps that build apart from target/deploy, which the LiteSVM
// tests load.
//
// Options: --sealing tee|commit-reveal (default tee), --crank manual|hydra
// (default manual), --door <url> (default http://127.0.0.1:6699), --out <file>.
// Without --send it prints the transactions, or the daemon run plan, and sends nothing.
//
// What it needs besides the two validators local-rollup.sh starts:
//
// * The VRF oracle on Solana, always (LOCAL_ROLLUP_VRF=base). `start` asks
//   MagicBlock's VRF program for the draw and only that program can sign
//   `on_draw`, so the draw has no manual path. A deployed Chit asks only
//   MagicBlock's default queue (Cuj97gg…), which no local oracle serves:
//   the base validator holds a copy of it, but its oracle is MagicBlock's
//   (a request there went unanswered for 90 s on 10 Dec 2026). The local
//   `vrf-oracle` runs as paywJi…, whose queue 0 is GKE6d7iv…
//   (`VRF_TEST_QUEUE_ID`), so this script asks that one, and only a
//   `local-vrf` build accepts it.
// * The query filtering service on 127.0.0.1:6699 for --sealing tee
//   (LOCAL_ROLLUP_PRIVATE=1 starts it). Every rollup transaction then goes
//   through it with the signer's login token, as on a private rollup, and
//   the privacy checks read the book through it. --sealing commit-reveal
//   needs nothing beyond the two validators and the VRF oracle.
// * Hydra's crank runner only with --crank hydra (LOCAL_ROLLUP_CRANKER=1).
//   The default, --crank manual, sends `tick` itself: it is permissionless,
//   so a direct call replaces the crank.
// * --chitd with --sealing commit-reveal --crank hydra runs target/debug/chitd
//   built with the same CHIT_PROGRAM_ID, using the configured CoinGecko
//   plan. Add --practice-bots for a five-seat practice circle that the
//   keeper runs from the first join to the last payout with four bot keys.
//   Without --chitd, the script supplies a fixed reference itself.
//
// Read results come from the rollup's own port (7799), which a real private
// rollup keeps inside its TEE: this run cannot show that the operator is
// unable to read the book.
import { readFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { pushMessage, sgtMessage } from "../worker/src/auth.ts";
import * as phone from "../mobile/core/chain.ts";
import { confirmBid, loadBid, stageBid } from "../mobile/core/session.ts";
import { address, createKeyPairSignerFromBytes, generateKeyPairSigner, getBase58Decoder, getBase58Encoder, getTransactionEncoder, lamports, signBytes } from "@solana/kit";
import { ADDRESS_TAKEN, addressBytes, computeUnitLimit, createMintInstructions, createSession, Data, DELEGATION_PROGRAM_ID, instruction, keyPairSigner, MINT_SIZE, newNonce, pda, r, rs, TOKEN_PROGRAM_ID, topUp, topUpRentPoolPda, transferInstruction, w, withFreshNonce, ZERO_ADDRESS } from "rollup-kit-web";
import { CLUSTERS, fetchTx, loadSigner, login as doorLogin, mintTo } from "rollup-kit-web/scripts";

import { accountBytes, banner, chit, chitOptions, isLocal, rpcFor, send } from "./lib.mjs";

const LOCAL_VALIDATOR = "mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev";
/** The local vrf-oracle's identity (rollup-kit's local-rollup.sh). */
const VRF_ORACLE = address("paywJiVATrVDLYLmowJqzG6MsaCt77L8WyTnBb2754t");
const CLOCK = address("SysvarC1ock11111111111111111111111111111111");
const USDC = 1_000_000n;
const { STATUS, PHASE, SEALING } = chit;

const o = chitOptions({ sealing: "tee", crank: "manual", door: "http://127.0.0.1:6699", out: "", authority: "" });
if (!o.get("l1") && !process.env.L1_RPC_URL) o.l1 = CLUSTERS.localnet;
if (!o.get("er") && !process.env.ER_RPC_URL) o.er = CLUSTERS["er-local"];
o.validator ||= LOCAL_VALIDATOR;
const validator = address(o.validator);
const tee = o.sealing === "tee";
const hydra = o.crank === "hydra";
const withService = o.has("chitd");
const withBots = o.has("practice-bots");
if (withBots && !withService) throw new Error("--practice-bots needs --chitd");
if (withService && (tee || !hydra || validator !== LOCAL_VALIDATOR)) throw new Error("--chitd needs the local validator, --sealing commit-reveal and --crank hydra");
if (!["tee", "commit-reveal"].includes(o.sealing) || !["manual", "hydra"].includes(o.crank)) throw new Error("--sealing tee|commit-reveal, --crank manual|hydra");
if (!isLocal(o) || !isLocal({ l1: o.door, er: o.door })) throw new Error(`local-e2e only runs against this machine: ${o.l1}, ${o.er}, ${o.door}`);
if (o.send && !o.authority) throw new Error('--authority <keypair file>: the upgrade authority the launcher loaded the program with ("<id>=<so>@<file>")');
banner(o, `Chit: local end to end (${o.sealing}, ${o.crank} crank)`);
if (withService && !o.send) {
  console.log("[dry-run] Use fresh local validators, a test mint, the local VRF oracle and Hydra.");
  console.log("[dry-run] Run chitd with five live rates from the configured CoinGecko plan.");
  if (withBots) {
    console.log("[dry-run] Make a separate practice mint. One organiser signs and four daemon wallets join.");
    console.log("[dry-run] Observe five settlements, all refunds and no repayment records.");
  } else {
    console.log("[dry-run] Test invitation refunds, session registration and a three-member auction.");
    console.log("[dry-run] Stop the keeper, freeze a test account, retry the payment and restart the keeper.");
    console.log("[dry-run] Verify payouts, records, closed accounts and session revocation.");
  }
  console.log("Dry run complete: nothing was sent.");
  process.exit(0);
}
const program = o.program;
const [l1, er] = [rpcFor(o.l1), rpcFor(o.er)];

// ---- checks, waits, reads ----------------------------------------------
const results = [];
function check(name, pass, detail = "") {
  if (!o.send) return console.log(`[dry-run] check: ${name}`);
  results.push({ check: name, pass: !!pass, detail: String(detail) });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? `  (${String(detail).slice(0, 200)})` : ""}`);
  return !!pass;
}
const note = (text) => o.send && console.log(`      ${text}`);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Polls `read` every `pollMs` until `done(value)`, running `between` after each miss. Returns the value, or null on timeout. */
async function until(label, read, done, seconds = 60, between = null, pollMs = 1000) {
  if (!o.send) return console.log(`[dry-run] wait: ${label}`), null;
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const value = await read().catch(() => null);
    if (value !== null && done(value)) return value;
    if (Date.now() > deadline) return console.log(`      timed out after ${seconds} s: ${label}`), null;
    if (between) await between().catch((error) => console.log(`      (${String(error.message).split("\n")[0]})`));
    await wait(pollMs);
  }
}

// ---- what the run measures (docs/cost.md) ----------------------------------
/** Milliseconds from an event this client saw confirmed to its effect on the other layer, polled every 100 ms. */
const latency = {};
async function timed(name, label, read, done, seconds, since = Date.now()) {
  const value = await until(label, read, done, seconds, null, 100);
  if (value !== null) latency[name] = Date.now() - since;
  return value;
}
/** Rollup balances of the fee payers at each milestone; the differences are what each step cost them. */
const ledger = [];
async function snap(at, payers) {
  if (!o.send) return;
  const row = { at };
  for (const [name, account] of Object.entries(payers)) row[name] = String(await lamportsOn(er, account));
  ledger.push(row);
  note(`${at}: ${Object.entries(payers).map(([name]) => `${name} ${row[name]}`).join(", ")} lamports in the rollup`);
}
const circleOn = async (rpc) => {
  const account = await accountBytes(rpc, circle);
  return account ? { owner: account.owner, lamports: account.lamports, state: chit.decodeCircle(account.data) } : null;
};
const lamportsOn = async (rpc, account) => (await accountBytes(rpc, account))?.lamports ?? 0n;
const tokens = async (account) => {
  const { value } = await l1.getTokenAccountBalance(account, { commitment: "confirmed" }).send();
  return BigInt(value.amount);
};
/** Unix seconds as the cluster's clock has it: the rollup and mainnet each time their own instructions. */
async function clock(rpc) {
  const account = o.send ? await accountBytes(rpc, CLOCK).catch(() => null) : null;
  return account ? Number(new DataView(account.data.buffer, account.data.byteOffset).getBigInt64(32, true)) : Math.floor(Date.now() / 1000);
}
/** A failed send's program error code (a number), or null when it went through. */
const refusal = (promise) => promise.then(() => null, (error) => error.code ?? String(error.message).split("\n")[0]);

// ---- the private rollup's front door ----------------------------------
const doorTokens = new Map();
/** The token a wallet uses the private rollup with, one login each. */
async function login(signer) {
  if (!doorTokens.has(signer.address)) doorTokens.set(signer.address, await doorLogin(o.door, signer));
  return doorTokens.get(signer.address);
}
/** Where `signer` sends rollup transactions: through the door with its own token in a Tee circle. */
const rollupFor = async (signer) => (tee && o.send ? rpcFor(`${o.door}/?token=${await login(signer)}`) : er);
async function doorCall(method, params, token) {
  const response = await fetch(`${o.door}/?token=${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return response.json().catch(() => ({ error: `${response.status}` }));
}
// The door returns no logs for a failed transaction: they are read on the rollup's own port.
const inRollup = async (label, instructions, signer, extra = []) => send(o, await rollupFor(signer), `ER ${label}`, instructions, signer, extra, console.log, er);
const onMainnet = (label, instructions, signer, extra = []) => send(o, l1, `L1 ${label}`, instructions, signer, extra);

// ---- 0. Fresh wallets and a USDC of our own -----------------------------
async function wallet(sol, signer = null) {
  signer ??= await generateKeyPairSigner();
  if (o.send) {
    const signature = await l1.requestAirdrop(signer.address, lamports(BigInt(sol) * 1_000_000_000n)).send();
    await until("the airdrop", async () => (await l1.getSignatureStatuses([signature]).send()).value[0]?.confirmationStatus ?? null, (s) => s === "confirmed" || s === "finalized", 30);
  }
  return signer;
}
if (o.send && (await accountBytes(l1, await chit.configPda(program)))) throw new Error(`the program at ${program} is already initialised; this run wants a fresh deployment`);
// The admin, the program's upgrade authority, is also the reporter, the
// attester, the organiser and the key that pays top-ups.
const admin = await wallet(50, o.send ? await loadSigner(o.authority) : null);
const members = [await wallet(5), await wallet(5), await wallet(5)];
const [A, B, C] = members;
// Real USDC has a freeze authority; so has this run's, which lets section 5 make a pay action fail.
const usdcMint = await generateKeyPairSigner();
const mintRent = o.send ? await l1.getMinimumBalanceForRentExemption(BigInt(MINT_SIZE)).send() : 1_461_600n;
await onMainnet("create a USDC (6 decimals, a freeze authority like the real one)", createMintInstructions({ payer: admin.address, mint: usdcMint.address, decimals: 6, authority: admin.address, freezeAuthority: admin.address, lamports: mintRent }), admin, [usdcMint]);
const usdc = usdcMint.address;
const rpcs = { l1, rollup: er };
const config = { program, validator, usdcMint: usdc, practiceMint: ZERO_ADDRESS, cluster: "solana:devnet" };
if (withBots) {
  const practice = await generateKeyPairSigner();
  await onMainnet("create a separate practice mint", createMintInstructions({ payer: admin.address, mint: practice.address, decimals: 6, authority: admin.address, lamports: mintRent }), admin, [practice]);
  config.practiceMint = practice.address;
}
const saved = new Map();
const store = { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value), deleteItem: key => saved.delete(key) };
// Exercise the same sign-and-send and session paths used on a phone with disposable keys.
const phoneRun = async (member, steps) => {
  const wallet = {
    address: member.address,
    async signAndSend(tx, minContextSlot) {
      const wire = await keyPairSigner(member).signTransaction(getTransactionEncoder().encode(tx));
      const signature = await l1.sendTransaction(Buffer.from(wire).toString("base64"), { encoding: "base64", minContextSlot, preflightCommitment: "confirmed" }).send();
      return getBase58Encoder().encode(signature);
    },
  };
  const done = await phone.run(rpcs, config, { wallet, session: keyPairSigner(session.key) }, steps);
  done.forEach(({ signature }, i) => note(`mobile ${steps[i].label}: ${signature}`));
  return done[0];
};
/** SPL Token FreezeAccount (10) or ThawAccount (11) of `owner`'s USDC account, by the freeze authority. */
const freezing = async (owner, thaw = false) => instruction(TOKEN_PROGRAM_ID, new Data(thaw ? 11 : 10), [w(await chit.ataPda(owner, usdc)), r(usdc), rs(admin.address)]);
const start = 100n * USDC;
if (!withBots) for (const member of members) await mintTo(o, l1, admin, usdc, member.address, start);
const atas = await Promise.all(members.map((m) => chit.ataPda(m.address, usdc)));

// ---- 1. Config, the sponsor, the reference --------------------------------
const initBy = async (signer) => chit.initConfig(program, { admin: signer.address, validator, reporter: admin.address, attester: admin.address, usdcMint: usdc, practiceMint: config.practiceMint, altMints: [ZERO_ADDRESS, ZERO_ADDRESS] });
// Anyone else is refused, against the real loader's ProgramData account.
const squatted = await refusal(onMainnet("init_config by a wallet that is not the upgrade authority", [await initBy(A)], A));
check("init_config is refused from anyone but the upgrade authority (Unauthorized)", squatted === 0x6b04, `refused with ${squatted}`);
await onMainnet("init_config by the upgrade authority (delegates the sponsor)", [await initBy(admin)], admin);
const sponsor = await chit.sponsorPda(program);
check("the sponsor is delegated on mainnet", o.send && (await accountBytes(l1, sponsor))?.owner === DELEGATION_PROGRAM_ID);

// A fresh local validator starts the ephemeral SPL program's rent pool empty.
await onMainnet("fund the ephemeral SPL rent pool (local only)", [transferInstruction(admin.address, await topUpRentPoolPda(), 100_000_000)], admin);
const sponsorBefore = o.send ? await lamportsOn(er, sponsor) : 0n;
await snap("after init_config", { sponsor });
await onMainnet("top up the sponsor (deploy.mjs does the same)", [await topUp(admin.address, sponsor, 10_000_000n)], admin);
const sponsorAfter = await timed("sponsorTopUp", "the sponsor's top-up in the rollup", () => lamportsOn(er, sponsor), (l) => l >= sponsorBefore + 10_000_000n, 30);
check("a top-up from mainnet reaches the delegated sponsor in the rollup", sponsorAfter !== null, `${sponsorBefore} -> ${sponsorAfter} lamports, ${latency.sponsorTopUp} ms after the mainnet transaction`);

// A stranger who funds an address on Solana before the rollup makes an
// account there stops it for good (local rollup, 11 Dec 2026): before round
// 5, ["ref"] (no round of any circle could open), a circle's ["bids"] and
// ["live"], and its crank. The stranger funds each old address here, and a
// new one at a nonce it saw, and nothing is stopped.
const stranger = await wallet(2);
const fund = async (what, at) => onMainnet(`a stranger funds ${what} on Solana`, [transferInstruction(stranger.address, at, 1_000_000)], stranger);
const SYSTEM = "11111111111111111111111111111111";
const funded = async (at) => {
  const account = o.send ? await accountBytes(er, at) : null;
  return account?.owner === SYSTEM && account.data.length === 0;
};
await fund('the old ["ref"] address', await pda(program, ["ref"]));
const seenRef = newNonce();
await fund("Ref's address at a nonce it saw", await chit.refPda(program, seenRef));
const refTaken = await refusal(inRollup("init_ref at that nonce", [await chit.initRef(program, { reporter: admin.address, nonce: seenRef })], admin));
check("init_ref at an address someone funded is refused (AddressTaken)", refTaken === ADDRESS_TAKEN, `refused with ${refTaken}`);
await withFreshNonce(async (nonce) => inRollup("init_ref at a fresh nonce (Ref, an ephemeral account the sponsor pays for)", [await chit.initRef(program, { reporter: admin.address, nonce })], admin));
// Readers find Ref at the nonce the sponsor keeps.
const refNonce = o.send ? chit.decodeSponsor((await accountBytes(er, sponsor)).data).refNonce : newNonce();
const ref = await chit.refPda(program, refNonce);
check("Ref exists in the rollup at the sponsor's nonce, and not on mainnet", o.send && (await accountBytes(er, ref))?.owner === program && (await accountBytes(l1, ref)) === null, chit.toHex(refNonce));
check('the old ["ref"] address the stranger funded holds its lamports and nothing else', o.send && (await funded(await pda(program, ["ref"]))));
await snap("after init_ref", { sponsor });
/** One dollar is one USDC; posted as chitd's reporter would, just before a round opens. */
const postUsd = async () => inRollup("post_ref (slot 0: USD)", [await chit.postRef(program, { reporter: admin.address, refNonce, slot: 0, value: chit.PRICE_SCALE, confidence: 0n, publishTime: (await clock(er)) - 1, flags: 0 })], admin);

// Only pass the local test authority, RPCs and the market credentials to the daemon.
let service;
const statusUrl = "http://127.0.0.1:28133";
const status = async () => (await fetch(statusUrl + "/status")).json();
function startService(bots = []) {
  const { COINGECKO_API_KEY, COINGECKO_PLAN } = process.env;
  service = spawn("target/debug/chitd", [], {
    stdio: "inherit",
    env: { COINGECKO_API_KEY, COINGECKO_PLAN, BOT_KEYPAIRS_JSON: JSON.stringify(bots), POST_WHEN_AGE_S: "10", TEE_LOGIN: "0", L1_RPC_URL: o.l1, TEE_RPC_URL: o.er,
      VALIDATOR: validator, REPORTER_KEYPAIR_JSON: readFileSync(o.authority, "utf8"),
      STATUS_ADDR: new URL(statusUrl).host, RUST_LOG: "warn" },
  });
}
process.on("exit", () => service?.kill());
const session = await createSession(program, B.address, 3_600, await clock(l1));

// A separate practice run. The organiser signs once. Four temporary keys
// are handed only to chitd. The client observes both ledgers until all payouts land.
if (withBots) {
  const mint = config.practiceMint;
  const bots = [], players = [B.address];
  for (let n = 0; n < 4; n++) {
    const key = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
    const bytes = Buffer.concat([Buffer.from(key.d, "base64url"), Buffer.from(key.x, "base64url")]);
    const bot = await wallet(1, await createKeyPairSignerFromBytes(bytes));
    bots.push([...bytes]);
    players.push(bot.address);
  }
  const funds = 110n * USDC;
  for (const owner of players) await mintTo(o, l1, admin, mint, owner, funds);
  const now = await clock(l1);
  const openSession = await chit.openSession(program, { owner: B.address, key: session.key.address, expiresAt: session.expiresAt });
  const plan = await phone.createSteps(config, { organiser: B.address, terms: phone.practiceTerms(now, BigInt(now)), mint, deposit: 100n * USDC, openSession });
  await phoneRun(B, plan.steps);
  const view = () => phone.readCircle(rpcs, config, plan.circle, B.address);
  const vault = await chit.vaultPda(program, plan.circle, mint);
  startService(bots);
  const joined = await until("four funded bot joins", view, v => v.committed.seats === 5, 45);
  if (!check("every practice bot joined with its stake and deposit", joined && await tokens(vault) === 525n * USDC && players.every(owner => chit.seatOf(joined.committed, owner) >= 0))) finish(1);
  const active = await until("draw, activation, seal and credit", view, v => v.delegated && v.live && v.circle.seat.every(seat => seat.credited[0] === 105n * USDC), 75);
  if (!check("chitd activated and credited the practice circle", active?.ref?.slots.slice(0, 5).every(slot => slot.sequence > 0n))) finish(1);
  for (let n = 1; n <= 5; n++) {
    const paid = await until(`practice settlement ${n}`, view, v => v.committed.seat.some(seat => seat.won === n), 100);
    if (!check(`practice round ${n} reached Solana with one winner`, paid?.committed.seat.filter(seat => seat.won === n).length === 1)) finish(1);
  }
  const closed = await until("practice payouts", view, v => !v.delegated && v.committed.status === STATUS.closed, 30);
  const empty = await until("practice vault empty", () => tokens(vault), balance => balance === 0n, 30);
  const { scheduler } = await status();
  check("the daemon drew, scheduled and finished without manual interventions", closed && !scheduler.errors &&
    ["start","activate","seal","schedule","finish"].every(name => scheduler.sent[name] >= 1) && scheduler.sent.pay >= 5);
  check("at least one bot committed and revealed a winning discount", scheduler.sent.bot > 4 && closed?.committed.discounts.some(bps => bps > 0));
  const paid = await Promise.all(players.map(async owner => tokens(await chit.ataPda(owner, mint))));
  check("the five practice wallets received all tokens back between them", empty === 0n && paid.reduce((a,b) => a + b, 0n) === funds * 5n);
  const records = await Promise.all(players.map(owner => phone.readRecord(rpcs, config, owner)));
  check("practice left no repayment records", !scheduler.sent.record && records.every(r => !r));
  if (closed) await phoneRun(B, [await phone.circleStep(config, closed, B.address, "closeCircle")]);
  check("the organiser recovered the closed practice circle", !await accountBytes(l1, plan.circle) && !await accountBytes(l1, vault));
  finish(0);
}

// ---- 2. A circle: attest, create, join, draw, activate -------------------
for (const member of members) {
  const sgt = (await generateKeyPairSigner()).address; // stands in for the member's Genesis Token
  await onMainnet(`attest ${member.address.slice(0, 6)}`, [await chit.attest(program, { attester: admin.address, wallet: member.address, sgtMint: sgt })], admin);
}
const now = await clock(l1);
const terms = { id: BigInt(now), unit: 0, seatsMax: 3, mode: chit.MODE.auction, sealing: tee ? SEALING.tee : SEALING.commitReveal, altIndex: chit.CONSTANTS.noAlt, contributionUnits: 10_000_000n, stake: 5n * USDC, period: 60, window: 40, onTime: 20, fillDeadline: now + 900, maxDiscountBps: 3_000, lateBps: 500, holdbackBps: 2_000, holdbackNewBps: 5_000 };
const circle = await chit.circlePda(program, admin.address, terms.id);
// The mainnet book is never delegated; the round's bids go into the rollup's ephemeral book, which `seal` makes at a nonce.
const book = await chit.bookPda(program, circle);
const vault = await chit.vaultPda(program, circle, usdc);
await onMainnet("create_circle (3 seats, 10 USD a round, 0.03 SOL prefund)", [await chit.createCircle(program, { organiser: admin.address, terms, mint: usdc })], admin);
const created = o.send ? await circleOn(l1) : null;
check("the circle forms on mainnet, owned by the program", created?.owner === program && created.state.status === STATUS.forming);

// B authorises a session key in its join transaction, as the app does.
/** The connected Worker reads the real local session PDA. No push is delivered. */
async function verifyWorker(revoked) {
  const { unstable_dev } = createRequire(new URL("../worker/package.json", import.meta.url))("wrangler");
  const worker = await unstable_dev("worker/src/index.ts", {
    config: "worker/wrangler.jsonc", local: true, persist: false, ip: "127.0.0.1", port: 0,
    vars: { SERVICE_TOKEN: crypto.randomUUID(), CHIT_PROGRAM_ID: program, HELIUS_RPC_URL: o.l1 },
    experimental: { disableExperimentalWarning: true, disableDevRegistry: true, watch: false },
    logLevel: "error",
  });
  try {
    const wallet = B.address;
    const nonceFor = async () => (await (await worker.fetch("/v1/nonce?wallet=" + wallet)).json()).nonce;
    const sign = async (key, text) => getBase58Decoder().decode(await signBytes(key.keyPair.privateKey, new TextEncoder().encode(text)));
    const post = (path, body) => worker.fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!revoked) {
      const nonce = await nonceFor();
      const res = await post("/v1/sgt/verify", { wallet, nonce, signature: await sign(B, sgtMessage(wallet, nonce)) });
      check("the Worker refuses a signed wallet without a Seeker token", res.status === 403 && (await res.json()).error === "no Seeker Genesis Token in this wallet");
    }
    const device = crypto.randomUUID();
    const nonce = await nonceFor();
    const registration = { wallet, sessionKey: session.key.address, nonce, device, signature: await sign(session.key, pushMessage(wallet, nonce, device)) };
    const res = await post("/v1/push/register", registration);
    if (revoked) check("the Worker refuses a revoked on-chain session", res.status === 403 && (await res.json()).error === "no live session of this wallet for this key");
    else {
      check("the Worker registers a device for a live on-chain session", res.ok && (await res.json()).ok);
      const changed = await post("/v1/push/register", { ...registration, device: crypto.randomUUID() });
      check("the Worker refuses a device change without a new signature", changed.status === 401);
    }
  } finally {
    await worker.stop();
  }
}
if (withService) {
  // An invitation that never fills. C reviews A's seat, then B replaces A.
  const fillDeadline = (await clock(l1)) + 12;
  const draft = await phone.createSteps(config, { organiser: A.address, terms: { ...terms, fillDeadline }, mint: usdc, deposit: USDC, openSession: null });
  const view = member => phone.readCircle(rpcs, config, draft.circle, member.address);
  const act = async (member, action) => phoneRun(member, [await phone.circleStep(config, await view(member), member.address, action)]);
  const approve = async member => phone.firstGuaranteeStep(config, await view(C), C.address, { seat: 0, member: member.address, amount: USDC });
  await phoneRun(A, draft.steps);
  const stale = await approve(A);
  await act(A, "leave");
  check("leaving the invitation refunded A's stake and first deposit", await tokens(atas[0]) === start);
  await phoneRun(B, await phone.joinSteps(config, { circle: draft.circle, wallet: B.address, mint: usdc, deposit: USDC, openSession: null }));
  const rejected = await refusal(onMainnet("guarantee after a seat changed", stale.instructions, C));
  check("a guarantee for A cannot debit C once B occupies the seat", rejected === 0x7008 && await tokens(atas[2]) === start);
  await phoneRun(C, [await approve(B)]);
  check("guarantee and stake reached the invitation vault", await tokens(await chit.vaultPda(program, draft.circle, usdc)) === 7n * USDC);
  await until("the invitation deadline", () => clock(l1), t => t > fillDeadline, 20);
  await act(A, "cancel");
  for (const member of [B, C]) {
    await phoneRun(member, [await phone.payStep(config, draft.circle, member.address, usdc, 0)]);
    await act(member, "closeReceipt");
  }
  await act(A, "closeCircle");
  check("the cancelled circle refunded the member and guarantor in full", (await Promise.all(atas.map(tokens))).every(balance => balance === start) && !await accountBytes(l1, draft.circle));
}
for (const [i, member] of members.entries()) {
  const openSession = member === B ? await chit.openSession(program, { owner: B.address, key: session.key.address, expiresAt: session.expiresAt }) : null;
  const steps = await phone.joinSteps(config, { wallet: member.address, circle, mint: usdc, deposit: 35n * USDC, openSession });
  const ixs = steps[0].instructions;
  if (o.send) await phoneRun(member, steps);
  else await onMainnet(`join and deposit 35 USDC, seat ${i}${member === B ? ", with a session key" : ""}`, ixs, member);
}
check("three seats taken, stakes and deposits in the vault", o.send && (await circleOn(l1))?.state.seats === 3 && (await tokens(vault)) === 3n * 40n * USDC);

if (withService) await verifyWorker(false);

// The draw is Chit's only randomness, asked for on Solana while the circle is still the program's.
const startIx = (seed) => chit.start(program, { payer: admin.address, circle, seed, queue: chit.VRF_TEST_QUEUE_ID }, validator);
// Where the VRF fee goes: the payer (who sends nothing else until the callback), the queue and the oracle, on Solana.
const vrfAccounts = { payer: admin.address, queue: chit.VRF_TEST_QUEUE_ID, oracle: VRF_ORACLE };
async function vrfSnap(at) {
  if (!o.send) return null;
  const row = { at };
  for (const [name, account] of Object.entries(vrfAccounts)) row[name] = await lamportsOn(l1, account);
  ledger.push(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, String(v)])));
  return row;
}
const vrf0 = await vrfSnap("vrf: before start");
await onMainnet("start (asks the VRF program for the draw, on Solana)", [await startIx(crypto.getRandomValues(new Uint8Array(32)))], admin);
const vrf1 = await vrfSnap("vrf: start confirmed");
note(`the request cost its payer ${vrf0 && vrf0.payer - vrf1.payer} lamports on Solana, the 5,000 fee included; the queue gained ${vrf1 && vrf1.queue - vrf0.queue}`);
const drawn = await timed("vrfCallback", "the VRF drew the order (needs the base vrf-oracle)", () => circleOn(l1), (c) => c.state.status === STATUS.drawn, 90);
const vrf2 = await vrfSnap("vrf: callback seen");
note(`with the callback: the payer ${vrf2 && vrf2.payer - vrf1.payer}, the queue ${vrf2 && vrf2.queue - vrf1.queue}, the oracle ${vrf2 && vrf2.oracle - vrf1.oracle} lamports`);
if (o.send && !check("the local oracle answered on Solana and the callback drew the order", drawn?.owner === program, drawn ? `order ${drawn.state.order.slice(0, 3).join(",")}, ${latency.vrfCallback} ms after start was confirmed` : "is LOCAL_ROLLUP_VRF=base set, and the program built with local-vrf?")) finish(1);

await onMainnet("activate (delegates the circle)", [computeUnitLimit(400_000), await chit.activate(program, { payer: admin.address, circle }, validator)], admin);
check("the circle is delegated on mainnet; the book is not and stays the program's", o.send && (await accountBytes(l1, circle))?.owner === DELEGATION_PROGRAM_ID && (await accountBytes(l1, book))?.owner === program);
const cloned = await until("the circle in the rollup", () => circleOn(er), (c) => c.owner === program && c.state.status === STATUS.active, 30);
check("the rollup has the circle as the program's, active", cloned);
note(`the circle holds ${cloned?.lamports} lamports in the rollup after activation (its rent plus the 0.03 SOL prefund would be ${(6000n + 128n) * 6960n + 30_000_000n})`);
// Once delegated, no randomness can be asked for again: not on Solana, where the delegation program owns the circle, and not in the rollup.
const againL1 = await refusal(onMainnet("start again on Solana, once delegated", [await startIx(new Uint8Array(32).fill(1))], admin));
const againEr = await refusal(inRollup("start in the rollup", [await startIx(new Uint8Array(32).fill(2))], admin));
// Solana: the circle is the delegation program's (InvalidAccount); the rollup: Chit itself refuses an active circle (CircleNotForming).
check("no randomness can be asked for once the circle is delegated", againL1 === 0x6b01 && againEr === 0x7006, `Solana refused with ${againL1}, the rollup with ${againEr}`);

// The circle pays its own commits, Live's rent, the permission and the crank: top it up first (chitd does this every pass).
const circleBefore = o.send ? await lamportsOn(er, circle) : 0n;
await snap("after activate", { circle });
await onMainnet("top up the circle (the delegated fee payer)", [await topUp(admin.address, circle, 20_000_000n)], admin);
const circleAfter = await timed("circleTopUp", "the circle's top-up in the rollup", () => lamportsOn(er, circle), (l) => l >= circleBefore + 20_000_000n, 30);
check("a top-up reaches the delegated circle in the rollup", circleAfter !== null, `${circleBefore} -> ${circleAfter} lamports, ${latency.circleTopUp} ms after the mainnet transaction`);

// ---- 3. The rollup: seal, crank, credit ------------------------------------
// Before round 5 `seal` made the book and Live at ["bids", circle] and
// ["live", circle], which anyone could work out once the circle existed: a
// stranger who funded them on Solana stopped the rollup from ever making
// them (local rollup, 11 Dec 2026). The stranger funds them here, and the
// book's permission there, and `seal` still goes through: it makes them at a
// nonce nobody can know before it lands.
const fixedBids = await pda(program, ["bids", addressBytes(circle)]);
const fixedAddresses = { bids: fixedBids, live: await pda(program, ["live", addressBytes(circle)]), ...(tee ? { permission: await chit.permissionPda(fixedBids) } : {}) };
for (const [name, at] of Object.entries(fixedAddresses)) await fund(`the old ${name} address`, at);
const sealIx = async (nonce) => chit.seal(program, { payer: admin.address, circle, sealing: terms.sealing, nonce }, validator);
// A nonce someone saw (a failed transaction shows it) and funded is refused before anything is made.
const seenNonce = newNonce();
await fund("the book's address at a nonce it saw", await chit.bidsPda(program, circle, seenNonce));
const taken = await refusal(inRollup("seal at that nonce", [await sealIx(seenNonce)], admin));
check("seal at an address someone funded is refused (AddressTaken) and makes nothing", taken === ADDRESS_TAKEN && o.send && (await circleOn(er)).state.sealNonce.every((byte) => byte === 0), `refused with ${taken}`);
let sealNonce = null;
await withFreshNonce(async (nonce) => inRollup(`seal at a fresh nonce (Live, the book of bids${tee ? ", and the book's private permission with no members" : ""})`, [await sealIx((sealNonce = nonce))], admin));
// Every reader derives the addresses from the nonce the circle keeps.
const sentNonce = sealNonce;
if (o.send) sealNonce = (await circleOn(er)).state.sealNonce;
check("the circle keeps the nonce seal was sent with", o.send && chit.toHex(sealNonce) === chit.toHex(sentNonce), chit.toHex(sealNonce ?? []));
const live = await chit.livePda(program, circle, sealNonce);
const bids = await chit.bidsPda(program, circle, sealNonce);
check("Live exists in the rollup only", o.send && (await accountBytes(er, live))?.owner === program && (await accountBytes(l1, live)) === null);
// The Magic program refuses to commit an ephemeral account (spike-autocommit.mjs), so no bid can reach Solana.
const rollupBook = o.send ? await accountBytes(er, bids) : null;
check("the book of bids is an ephemeral account: in the rollup only", rollupBook?.owner === program && (await accountBytes(l1, bids)) === null, `${rollupBook?.data.length} bytes, ${rollupBook?.lamports} lamports`);
if (tee) {
  const permission = o.send ? await accountBytes(er, await chit.permissionPda(bids)) : null;
  check("the book's permission exists in the rollup and is private", permission?.owner === chit.PERMISSION_PROGRAM_ID && permission.data[34] === 1, `${permission?.data.length} bytes`);
}
const stillFunded = o.send ? await Promise.all(Object.values(fixedAddresses).map(funded)) : [];
check("the old addresses the stranger funded hold its lamports and nothing else", stillFunded.length === Object.keys(fixedAddresses).length && stillFunded.every(Boolean));
await snap("after seal", { circle });
/** The circle's crank, at the nonce the circle keeps (`schedule`). */
let crank = null;
/** A Hydra crank's header (hydra-api 0.2.2 `state::Crank`): the slot of its next run, its interval and its runs so far. */
const u64 = (data, offset) => Number(new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true));
const crankOf = async () => {
  const account = await accountBytes(er, crank);
  return account && { owner: account.owner, size: account.data.length, lamports: account.lamports, nextExec: u64(account.data, 64), interval: u64(account.data, 72), executed: u64(account.data, 96) };
};
let scheduledAt = null;
if (hydra) {
  // The crank's seed ends with a nonce too: the old fixed seed's address, funded, changes nothing.
  await fund("the crank's old address", await pda(chit.HYDRA_PROGRAM_ID, ["crank", addressBytes(circle), chit.fromHex(chit.CONSTANTS.crankSeed)]));
  const seenCrank = newNonce();
  await fund("the crank's address at a nonce it saw", await chit.crankPda(circle, seenCrank));
  const scheduleIx = async (nonce) => chit.schedule(program, { circle, sealNonce, refNonce, nonce });
  const crankTaken = await refusal(inRollup("schedule at that nonce", [await scheduleIx(seenCrank)], admin));
  check("schedule at an address someone funded is refused (AddressTaken)", crankTaken === ADDRESS_TAKEN, `refused with ${crankTaken}`);
  const scheduled = await withFreshNonce(async (nonce) => inRollup("schedule at a fresh nonce (the Hydra crank that ticks)", [await scheduleIx(nonce)], admin));
  const crankNonce = o.send ? (await circleOn(er)).state.crankNonce : newNonce();
  crank = await chit.crankPda(circle, crankNonce);
  const made = o.send ? await crankOf() : null;
  check("the crank exists in the rollup, owned by Hydra", made?.owner === chit.HYDRA_PROGRAM_ID, `${made?.size} bytes, ${made?.lamports} lamports`);
  // rollup-kit's crank now starts one interval out; it started at slot 0, and Hydra caught up once a slot.
  scheduledAt = o.send ? Number((await fetchTx(er, scheduled.signature))?.slot ?? -1) : null;
  check("its first run is one interval after the slot it was made in", made?.executed === 0 && made.nextExec === scheduledAt + made.interval, `made in slot ${scheduledAt}, first run at ${made?.nextExec}, every ${made?.interval} slots`);
  await snap("after schedule", { circle, crank });
}
if (withService) {
  startService();
  const ready = await until("all five reference posts", status, s => s.scheduler.passes && s.slots.length === 5 && s.slots.every(row => row.reporter.landedPosts > 0), 45);
  if (!check("chitd posted all five live units and its health check passed", ready && (await fetch(statusUrl + "/healthz")).ok)) finish(1);
  check("chitd discovered the delegated circle and credited all members", ready.scheduler.circles === 1 && ready.scheduler.sent.credit === 3 && !ready.scheduler.errors);
  const posted = chit.decodeRef((await accountBytes(er, ref)).data);
  check("all live prices are present on the rollup alone", posted.slots.slice(0, 5).every(slot => slot.value > 0n && slot.sequence > 0n) && !await accountBytes(l1, ref));
} else {
  for (const member of members) await inRollup("credit", [await chit.credit(program, { circle, wallet: member.address })], admin);
}
const credited = o.send ? await circleOn(er) : null;
check("every seat received credit for stake and deposit", credited?.state.seat.every(seat => seat.credited[0] === 40n * USDC));

// ---- 4. Rounds ------------------------------------------------------------
const tick = async () => inRollup("tick", [await chit.tick(program, { circle, sealNonce, refNonce }, validator)], admin);
/** Waits for the crank, or ticks by hand, until `done`. */
const advance = (label, done, seconds) => until(label, () => circleOn(er), done, hydra ? seconds + 60 : seconds, hydra ? null : tick);
const actorOf = (member) => ({ signer: member.address, owner: member.address });
const salts = new Map();
/** A bid in the circle's own way: a plain discount into the sealed book, or a commitment now and its reveal later. */
async function bid(member, seat, discountBps, as = actorOf(member), signer = member) {
  if (tee) return inRollup(`place_bid ${discountBps} bps, seat ${seat}`, [await chit.placeBidPlain(program, { actor: as, circle, sealNonce, seat, discountBps }, validator)], signer);
  const salt = crypto.getRandomValues(new Uint8Array(32));
  if (o.send && signer === session.key) {
    const view = await phone.readCircle(rpcs, config, circle, B.address);
    const { steps, pending } = await phone.bidSteps(config, view, as, seat, discountBps, salt);
    await stageBid(store, circle, B.address, pending);
    const tx = await phoneRun(B, steps);
    await confirmBid(store, circle, B.address, pending);
    salts.set(seat, { as, signer, discountBps });
    return tx;
  }
  salts.set(seat, { salt, discountBps, as, signer });
  return inRollup(`place_bid (commitment), seat ${seat}`, [await chit.placeBid(program, { actor: as, circle, sealNonce, seat, commit: await chit.commitment(discountBps, salt, seat) }, validator)], signer);
}
async function revealAll(state) {
  if (tee) return;
  const revealsAt = o.send ? Number(state.roundOpenAt) + Number(state.window) - Math.floor(Number(state.window) / 4) : 0;
  await until("the reveal window (last quarter)", () => clock(er), (t) => t >= revealsAt, 60);
  for (const [seat, { salt, discountBps, as, signer }] of salts) {
    if (o.send && signer === session.key) {
      const view = await phone.readCircle(rpcs, config, circle, B.address);
      const pending = await loadBid(store, circle, B.address, state.round);
      await phoneRun(B, await phone.revealSteps(config, view, as, pending));
      continue;
    }
    const ix = await chit.revealBid(program, { actor: as, circle, sealNonce, seat, discountBps, salt }, validator);
    const refused = await refusal(inRollup(`reveal_bid seat ${seat}`, [ix], signer));
    if (discountBps > terms.maxDiscountBps) check("a reveal above the maximum discount is refused (BidTooHigh)", refused === 0x700d, `refused with ${refused}`);
    else if (refused) check(`seat ${seat}'s reveal`, false, refused);
  }
  salts.clear();
}
const seatOf = (state, member) => (state ? chit.seatOf(state, member.address) : members.indexOf(member));

/** When this client saw the tick that settled the last round confirmed (manual crank only). */
let settleTickAt = null;
async function round(n, bidSteps) {
  if (!withService) await postUsd();
  const open = await advance(`round ${n} open`, (c) => c.state.round === n && c.state.phase === PHASE.open, 90);
  const dueAt = open ? Number(open.state.startAt) + (n - 1) * Number(open.state.period) : 0;
  const contribution = o.send ? chit.decodeLive((await accountBytes(er, live)).data).due : 0n;
  check(`round ${n} opened and every seat paid the USD contribution`, open?.state.seat.every((seat) => seat.paidRound === n) &&
    contribution > 0n && (withService || contribution === 10n * USDC) && open.state.pot[0] >= contribution * 3n,
    open && `opened ${Number(open.state.roundOpenAt) - dueAt} s after it was due`);
  const state = open?.state ?? null;
  for (const step of bidSteps) await step(state);
  await revealAll(state);
  if (bidSteps.length && o.send) {
    // Bids are in the rollup's book now; Solana has neither them nor that book.
    const held = (await accountBytes(er, bids)).data;
    const onSolana = await accountBytes(l1, book);
    const mainnet = onSolana ? chit.decodeBook(onSolana.data) : null;
    check(
      `round ${n}: with bids in the rollup's book, Solana holds none`,
      chit.decodeBook(held).count > 0 && mainnet?.count === 0 && mainnet.entries.every((entry) => entry.at === 0n) && (await accountBytes(l1, bids)) === null,
      `${chit.decodeBook(held).count} in the rollup's book; Solana's book holds ${mainnet?.count}, and no account at the rollup book's address`,
    );
  }
  const payers = hydra ? { circle, crank } : { circle };
  await snap(`round ${n}: bids in, before the settlement`, payers);
  const closesAt = state ? Number(state.roundOpenAt) + Number(state.window) : 0;
  if (!hydra && state) {
    // One tick as soon as the window has closed, so the commit can be timed from it.
    await until(`round ${n}'s window closes`, () => clock(er), (t) => t >= closesAt, 90);
    settleTickAt = await tick().then(
      () => Date.now(),
      (error) => {
        note(`(the settling tick failed: ${String(error.message).split("\n")[0]})`);
        return null;
      },
    );
  }
  const settled = await advance(`round ${n} settled`, (c) => c.state.round > n || c.state.phase === PHASE.done, 90);
  if (settled) note(`round ${n} settled; the rollup's clock read ${(await clock(er)) - closesAt} s past the window's close when this client saw it`);
  await snap(`round ${n} settled, its commit scheduled`, payers);
  return settled?.state ?? null;
}

// Round 1: A bids 500, B 300; C bids above the maximum and is refused.
let bidSignature = null;
const after1 = await round(1, [
  async (s) => (bidSignature = (await bid(A, seatOf(s, A), 500))?.signature ?? null),
  async (s) => bid(B, seatOf(s, B), 300),
  async (s) => {
    if (tee) {
      const refused = await refusal(bid(C, seatOf(s, C), 3_001));
      check("a bid above the maximum discount is refused (BidTooHigh)", refused === 0x700d, `refused with ${refused}`);
    } else await bid(C, seatOf(s, C), 3_001); // refused at its reveal
  },
  async () => {
    if (!tee || !o.send) return;
    // Nobody reads the sealed book through the door: not another member, not the bidder.
    for (const [who, member] of [["an outsider", stranger], ["another member", B], ["the bidder", A]]) {
      const door = await rollupFor(member);
      check(`${who} can read the public circle through the door`, (await accountBytes(door, circle))?.owner === program);
      check(`${who} cannot read the sealed book through the door`, await accountBytes(door, bids) === null);
    }
    const bidData = getBase58Decoder().decode(new Data(chit.OPCODES.placeBid).u8(seatOf(null, A)).u16(500).done());
    const seen = await doorCall("getTransaction", [bidSignature, { encoding: "json", maxSupportedTransactionVersion: 0 }], await login(B));
    const exposed = (seen.result?.transaction?.message?.instructions ?? []).some((ix) => ix.data === bidData);
    check("another member cannot read the bid from its transaction", !seen.error && (seen.result === null || Array.isArray(seen.result?.transaction?.message?.instructions)) && !exposed, seen.result ? "a transaction came back without the bid" : "nothing returned");
    const listed = await doorCall("getSignaturesForAddress", [A.address], await login(B));
    const bidListed = (listed.result ?? []).some((entry) => entry.signature === bidSignature);
    note(`another member listing the bidder's rollup signatures gets ${listed.result ? `${listed.result.length}, ${bidListed ? "the bid's among them" : "not the bid's"}` : "none"}: that a wallet sent something, and when, is visible, which is why Chit does not promise to hide who bid`);
  },
]);
const winner1 = after1 ? after1.seat.findIndex((seat) => seat.won === 1) : -1;
check("round 1 went to the largest discount (A, 500 bps)", winner1 === seatOf(after1, A) && after1.discounts[0] === 500, `seat ${winner1}, ${after1?.discounts[0]} bps`);
const committed = await timed("settlementCommit", "round 1's settlement committed to mainnet", () => circleOn(l1), (c) => c.state.round === 2, 30, settleTickAt ?? Date.now());
check("the settlement reached mainnet by a commit", committed, `${latency.settlementCommit} ms after ${settleTickAt ? "the settling tick was confirmed" : "the rollup was seen settled"}`);

// A withdrawal: a rollup request whose commit carries an action that pays on mainnet.
const ataA = atas[0];
const beforeWithdraw = o.send ? await tokens(ataA) : 0n;
/** What the rollup's own fee payer (the validator identity) spends on mainnet, for commits and their actions. */
const validatorOnMainnet = () => (o.send ? lamportsOn(l1, validator) : 0n);
const validatorBeforeA = await validatorOnMainnet();
await snap("before request_withdrawal", { circle });
await inRollup("request_withdrawal 5 USDC (commit with the pay action)", [await chit.requestWithdrawal(program, { actor: actorOf(A), circle, mint: usdc, k: 0, amount: 5n * USDC }, validator)], A);
const paidByAction = await timed("withdrawalAction", "the pay action on mainnet", () => tokens(ataA), (t) => t === beforeWithdraw + 5n * USDC, 30);
check("the post-commit action paid A's own token account on mainnet", paidByAction !== null, paidByAction === null ? "not within 30 s: the manual pay below covers it" : `${latency.withdrawalAction} ms after the request was confirmed in the rollup`);
note(`the validator identity spent ${validatorBeforeA - (await validatorOnMainnet())} lamports on mainnet for A's commit and its action`);
await snap("after request_withdrawal (a commit with an action)", { circle });
await onMainnet("pay by hand (the retry of the action; anyone may send it)", [await chit.pay(program, { circle, wallet: A.address, mint: usdc, k: 0 })], admin);
check("after the retry A holds exactly the 5 USDC once", o.send && (await tokens(ataA)) === beforeWithdraw + 5n * USDC, `${o.send ? await tokens(ataA) : ""}`);

if (o.send) {
  const [circles, grants] = await Promise.all([phone.walletReceipts(l1, program, B.address), phone.walletGrants(l1, program, B.address)]);
  check("mobile recovery finds B's circle and one-tap grant", circles.includes(circle) && grants.some(g => g.key === session.key.address));
}
// Round 2: B bids 200 with its session key, which has no lamports of its own.
const after2 = await round(2, [
  async (s) => {
    const as = { signer: session.key.address, owner: B.address, session: session.pda };
    const refused = await refusal(bid(B, seatOf(s, B), 200, as, session.key));
    check("B's session key bids for it (no wallet prompt)", !refused, refused ?? "");
    if (refused) await bid(B, seatOf(s, B), 200);
  },
]);
check("round 2 went to B", after2?.seat[seatOf(after2, B)]?.won === 2);

// Stop the keeper before the frozen-account check. The last fresh reference
// still permits round 3, and the restart must rediscover the circle.
if (withService) {
  const stopped = once(service, "exit");
  service.kill();
  await stopped;
}
// Round 3, the last: no discount; C wins.
const after3 = await round(3, []);
check("round 3 went to C and the circle is done", after3?.seat[seatOf(after3, C)]?.won === 3 && after3.phase === PHASE.done);

// ---- 5. A pay action that fails, and the retry ------------------------------
// C's token account is frozen, so the pay action its withdrawal carries
// cannot pay it. What reaches mainnet, what is left owed, and whether the
// retry anyone may send pays it once.
const seatC = seatOf(after3, C);
const [ataC, receiptC] = [atas[2], await chit.receiptPda(program, circle, C.address)];
const paidC = async () => chit.decodeReceipt((await accountBytes(l1, receiptC)).data).paid[0];
const withdrawnC = async () => (await circleOn(l1))?.state.seat[seatC].withdrawn[0] ?? null;
await onMainnet("freeze C's token account (the mint's freeze authority)", [await freezing(C.address)], admin);
const beforeC = o.send ? { tokens: await tokens(ataC), vault: await tokens(vault), paid: await paidC(), withdrawn: await withdrawnC(), validator: await validatorOnMainnet() } : null;
await snap("before C's withdrawal", { circle });
await inRollup("request_withdrawal 1 USDC by C (its pay action meets a frozen account)", [await chit.requestWithdrawal(program, { actor: actorOf(C), circle, mint: usdc, k: 0, amount: USDC }, validator)], C);
const landed = await timed("failedActionCommit", "C's withdrawal committed to mainnet", withdrawnC, (x) => x === beforeC.withdrawn + USDC, 20);
if (o.send) await wait(3_000); // the action's turn, and a retry if the rollup made one
if (o.send) {
  // The action's transaction names C's receipt: list what mainnet has for it.
  const listed = await l1.getSignaturesForAddress(receiptC, { limit: 5, commitment: "confirmed" }).send();
  check("Solana recorded a failed payment on the frozen account before manual intervention", listed.some(e => Number(e.err?.InstructionError?.[1]?.Custom) === 17));
  for (const entry of listed.filter((e) => e.err)) {
    // The committor sends version 1 transactions; the kit's fetchTx reads them.
    const tx = await fetchTx(l1, entry.signature);
    const logs = (tx?.meta?.logMessages ?? []).filter((line) => /failed|error|frozen/i.test(line));
    note(`failed on mainnet: ${entry.signature.slice(0, 12)}… ${JSON.stringify(entry.err, (_, v) => (typeof v === "bigint" ? Number(v) : v))}, fee ${tx?.meta?.fee} paid by ${tx?.transaction?.message?.accountKeys?.[0]}${tx ? "" : " (getTransaction returned nothing)"}; ${logs.slice(-3).join(" | ")}`);
  }
  note(`the validator identity spent ${beforeC.validator - (await validatorOnMainnet())} lamports on mainnet for C's withdrawal: the failed attempt and the commit sent again without its action`);
  note(`mainnet lists ${listed.length} transactions naming C's receipt, ${listed.filter((e) => e.err).length} of them failed`);
}
check(
  "a failed pay action pays nothing, marks nothing paid and leaves the vault as it was",
  o.send && (await tokens(ataC)) === beforeC.tokens && (await paidC()) === beforeC.paid && (await tokens(vault)) === beforeC.vault,
  landed ? `the withdrawal itself reached mainnet ${latency.failedActionCommit} ms after the request` : "the withdrawal did not reach mainnet within 20 s",
);
check("the commit carrying the failed action still reached mainnet", landed, landed ? `C's withdrawn on mainnet ${beforeC.withdrawn} -> ${await withdrawnC()}` : o.send ? `still ${await withdrawnC()}` : "");
await snap("after C's withdrawal (its action failed)", { circle });
// A retry while the account is still frozen fails and costs the sender a fee.
const early = await onMainnet("pay C by hand while its account is frozen", [await chit.pay(program, { circle, wallet: C.address, mint: usdc, k: 0 })], admin).then(
  () => null,
  (error) => error,
);
const earlyFee = early?.signature ? (await fetchTx(l1, early.signature))?.meta?.fee : null;
check(
  "a retry while the account is frozen is refused by the token program (AccountFrozen) and changes nothing",
  o.send && early?.code === 17 && (await tokens(ataC)) === beforeC.tokens && (await paidC()) === beforeC.paid,
  `refused with ${early?.code ?? "nothing"}, landed with a fee of ${earlyFee} lamports to its sender`,
);
await onMainnet("thaw C's token account", [await freezing(C.address, true)], admin);
if (o.send) await wait(3_000);
check("nothing retried the action on its own once the account could take it", o.send && (await tokens(ataC)) === beforeC.tokens, `${o.send ? await tokens(ataC) : ""}`);
await onMainnet("pay C by hand (the retry; anyone may send it)", [await chit.pay(program, { circle, wallet: C.address, mint: usdc, k: 0 })], admin);
check("the retry paid C its 1 USDC", o.send && (await tokens(ataC)) === beforeC.tokens + USDC, `${o.send ? (await tokens(ataC)) - beforeC.tokens : ""} atoms`);
await onMainnet("pay C by hand again", [await chit.pay(program, { circle, wallet: C.address, mint: usdc, k: 0 })], admin);
check("a second retry pays nothing more", o.send && (await tokens(ataC)) === beforeC.tokens + USDC && (await paidC()) === beforeC.paid + USDC);

// ---- 6. Back to mainnet ---------------------------------------------------
if (hydra && o.send) {
  // Due at the first run and every interval after it, never more often.
  const [ran, at] = [await crankOf(), Number(await er.getSlot({ commitment: "confirmed" }).send())];
  const due = Math.floor((at - (scheduledAt + ran.interval)) / ran.interval) + 1;
  check("the crank ran once an interval, not once a slot", ran.executed >= 1 && ran.executed <= due, `${ran.executed} runs by slot ${at}, ${due} due`);
}
await snap("before finish", hydra ? { circle, crank } : { circle });
// The circle's crank goes along, to be cancelled: its tick could only fail
// once the circle is closed, and Hydra would retry it until it parked it.
const crankBefore = hydra && o.send ? await crankOf() : null;
const circleBefore2 = o.send ? await lamportsOn(er, circle) : 0n;
if (withService) startService();
else await inRollup(`finish (${hydra ? "cancel the crank, " : ""}commit and undelegate the circle)`, [await chit.finish(program, { circle, sealNonce, crankNonce: o.send ? (await circleOn(er)).state.crankNonce : undefined }, validator)], admin);
const back = await timed("undelegate", "the circle back on mainnet, closed", () => circleOn(l1), (c) => c.owner === program && c.state.status === STATUS.closed, 60);
check("the circle is the program's again on mainnet", back, `${latency.undelegate} ms after finish was confirmed in the rollup`);
if (hydra) {
  const refund = crankBefore ? BigInt((crankBefore.size + 60) * 32) : 0n;
  const crankAfter = o.send ? await accountBytes(er, crank) : null;
  check("finish cancelled the crank, and its rent came back to mainnet with the circle", o.send && crankBefore && crankAfter === null && back?.lamports === circleBefore2 + refund, `crank ${crankBefore?.size} bytes, ${crankBefore?.executed} runs, then ${crankAfter ? "still there" : "gone"}; the circle held ${circleBefore2} in the rollup and ${back?.lamports} on mainnet, ${refund} the crank's rent`);
  if (o.send) await wait(3_000);
  check("nothing runs the crank after finish", o.send && (await accountBytes(er, crank)) === null);
}
await snap("after finish (a commit and undelegation)", { circle });
note(`the circle holds ${back?.lamports} lamports on mainnet again; it held ${created?.lamports} when it was created there`);

if (withService) {
  const finished = await until("chitd payouts and records", status, s => s.scheduler.sent.pay >= 3 && s.scheduler.sent.record >= 3, 75);
  check("chitd recovered after restart, finished the circle and sent all payouts and records", finished?.scheduler.sent.finish === 1 && !finished.scheduler.errors);
  await until("the last payout", () => tokens(vault), amount => amount === 0n, 10);
} else for (const [i, member] of members.entries()) await onMainnet(`pay seat ${i}`, [await chit.pay(program, { circle, wallet: member.address, mint: usdc, k: 0 })], admin);
const finals = o.send ? await Promise.all(atas.map(tokens)) : [];
check("the vault is empty: everyone was paid what the closed circle owed", o.send && (await tokens(vault)) === 0n);
check("no USDC was made or lost: the members hold 300 between them", finals.reduce((a, b) => a + b, 0n) === 3n * start, finals.join(" + "));

if (!withService) for (const [i, member] of members.entries()) await onMainnet(`record seat ${i}`, [await chit.record(program, { circle, seat: i, member: member.address })], admin);
if (withService) await until("all record updates", async () => Promise.all(members.map(m => phone.readRecord(rpcs, config, m.address))), rows => rows.every(r => r?.circlesDone === 1), 20);
const records = o.send ? await Promise.all(members.map(async (m) => chit.decodeRecord((await accountBytes(l1, await chit.recordPda(program, m.address))).data))) : [];
check("each wallet's record shows one finished circle and no default", records.length === 3 && records.every((r) => r.circlesDone === 1 && r.defaults === 0), records.map((r) => `${r.circlesDone}/${r.roundsOnTime}/${r.defaults}`).join(" "));

await onMainnet("close_circle (the organiser takes the rent back)", [await chit.closeCircle(program, { organiser: admin.address, circle, mint: usdc, sealNonce })], admin);
check("the circle and its vault are gone", o.send && (await accountBytes(l1, circle)) === null && (await accountBytes(l1, vault)) === null);
const retired = o.send ? await accountBytes(l1, book) : null;
check("the book stays, empty, so the address never holds a circle again", retired?.owner === program && retired.data.length === 0);

if (o.send) {
  for (const member of members) {
    const instructions = [await chit.closeReceipt(program, { wallet: member.address, circle })];
    if (member === B) instructions.push(await chit.closeSession(program, { owner: B.address, key: session.key.address }));
    await phoneRun(member, [{ label: "Reclaim receipt and session rent", layer: "l1", instructions }]);
  }
  const receipts = await Promise.all(members.map(async m => accountBytes(l1, await chit.receiptPda(program, circle, m.address))));
  if (withService) await verifyWorker(true);
  check("all receipts and the session grant have closed", receipts.every(r => !r) && !(await accountBytes(l1, session.pda)));
}
finish(0);

function finish(code) {
  if (!o.send) {
    console.log("\nDry run complete: nothing was sent.");
    process.exit(0);
  }
  const failed = results.filter((x) => !x.pass);
  if (o.out) writeFileSync(o.out, JSON.stringify({ l1: o.l1, er: o.er, door: o.door, sealing: o.sealing, crank: o.crank, program, withService, withBots, results, latency, ledger }, null, 2));
  console.log(`\nlatency (ms): ${JSON.stringify(latency)}`);
  console.log(`\n${results.length - failed.length} of ${results.length} checks passed`);
  process.exit(failed.length || code ? 1 : 0);
}
