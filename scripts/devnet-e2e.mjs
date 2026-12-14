// Chit on devnet, end to end. Three journeys (--journey):
//
// * hosted (the default): what a person with an empty wallet does in the
//   app, with a generated keypair in place of the phone wallet and the
//   app's own code (mobile/core) building every transaction. It takes the
//   faucet's test funds, joins the table chitd hosts, plays its three
//   rounds against chitd's two bots with a session key, is paid out, and
//   returns everything to the faucet. chitd and the Worker must be running:
//     node scripts/devnet-e2e.mjs --send --service <chitd url> --worker <Worker url>
//       [--service-token-file <path>] [--out <file>] [--wait-close] [--faucet <address>]
// * own: "Host your own table". --keypair funds a generated organiser with
//   0.1 SOL (and test tokens: the faucet's with --worker, else its own),
//   which creates the table, starts and activates it, plays the same rounds
//   against the bots, pays everyone, closes the circle and sends the SOL
//   back:
//     node scripts/devnet-e2e.mjs --journey own --send --keypair <funder> --service <chitd url> [--worker <Worker url>]
// * rehearsal: one practice circle driven by this script alone, from fresh
//   wallets to an empty vault. It needs chitd posting reference values in
//   report-only mode (CHIT_REPORT_ONLY=1), a funded keypair, and the
//   practice mint with that keypair as mint and freeze authority.
//
// A dry run (no --send) prints the plan with every transaction the journey
// itself would sign, and touches no network. With --send the first two
// print one line per transaction (layer, signature, explorer link) and a
// JSON report (also written to --out), and exit 1 if any check failed.
import { readFileSync, writeFileSync } from "node:fs";
import { address, generateKeyPairSigner, getBase58Encoder, getTransactionEncoder } from "@solana/kit";
import { addressBytes, computeUnitLimit, confirmSignature, createAtaInstruction, Data, fetchAccounts, instruction, keyPairSigner, newNonce, noSigner, r, rs, TOKEN_PROGRAM_ID, topUp, transferInstruction, w, withFreshNonce, ZERO_ADDRESS } from "rollup-kit-web";
import { fetchTx, mintTo } from "rollup-kit-web/scripts";

import * as phone from "../mobile/core/chain.ts";
import { dueNow, estimate, roundTimes } from "../mobile/core/model.ts";
import { healthz, status as serviceStatus } from "../mobile/core/service.ts";
import { confirmBid, ensureSession, forgetSession, loadBid, stageBid } from "../mobile/core/session.ts";
import { faucet as askFaucet, faucetInfo, workerClient } from "../mobile/core/worker.ts";
import { provePrivateBid } from "./private-book.mjs";
import { accountBytes, banner, check, chit, chitOptions, circleOn, DEVNET_GENESIS, devnetOnly, mintOr, rollupFor, rpcFor, send, signerFor, TEE_ENDPOINT, TEE_VALIDATOR, until } from "./lib.mjs";

const o = chitOptions({ journey: "hosted", sealing: "commit-reveal", seats: "3", service: "", worker: "", out: "", faucet: "" });
if (!["hosted", "own", "rehearsal"].includes(o.journey)) throw new Error("--journey must be hosted, own or rehearsal");

// ---- the hosted table and "host your own": what the app does ---------------

/** What the faucet tops a new wallet up to (the Worker's figures). */
const DRIP = { lamports: 5_000_000n, tokens: 100_000_000n };
/** What the member bids every round until it has won. */
const BID_BPS = 1_000;
/** What `own` gives its organiser: a table's rent and prefund, the VRF fee and the fees. */
const OWN_LAMPORTS = 100_000_000n;
const CLOCK = address("SysvarC1ock11111111111111111111111111111111");
const { STATUS, PHASE, SEAT_STATUS } = chit;
const TERM_FIELDS = ["unit", "seatsMax", "mode", "sealing", "altIndex", "contributionUnits", "stake", "period", "window", "onTime", "maxDiscountBps", "lateBps", "holdbackBps", "holdbackNewBps"];

/** How often a wait reads again; the tests, against a fake devnet, shorten it. */
const POLL_MS = Number(process.env.CHIT_E2E_POLL_MS) || 2_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const firstLine = (error) => String(error?.message ?? error).split("\n")[0];
const nowSeconds = () => Math.floor(Date.now() / 1000);
const layerName = (layer) => (layer === "l1" ? "Solana devnet" : "MagicBlock rollup");
const origin = (url) => (url ? new URL(url).origin : "(not given)");
/** The app's explorer link; the rollup's by its origin alone, as an RPC URL can carry a key. */
const explorerOf = (layer, signature) => phone.explorerUrl(layer, signature, "solana:devnet", new URL(o.er).origin);
/** The app's secure storage, for one run. */
function memoryStore() {
  const map = new Map();
  return { getItem: async (key) => map.get(key) ?? null, setItem: async (key, value) => void map.set(key, value), deleteItem: async (key) => void map.delete(key) };
}
/** A circle's terms, read back from its account, against the terms it should have. */
const sameTerms = (circle, terms) => [...TERM_FIELDS, "id", "fillDeadline"].every((name) => BigInt(circle[name]) === BigInt(terms[name]));

/** A failed check that the journey cannot go on from; it is already in the report. */
class Stop extends Error {}

async function journey(kind) {
  const hosted = kind === "hosted";
  banner({ ...o, validator: o.validator ?? "the one the program's config names" }, hosted ? "Chit: a hosted table on devnet, joined by a new wallet with no SOL" : "Chit: host your own table on devnet");
  console.log(`  chitd ${origin(o.service)}\n  Worker ${origin(o.worker)}`);
  if (!o.send) return plan(hosted);
  if (!o.service) throw new Error("--send needs --service <url>: chitd's bots take the other seats and it runs the rounds");
  if (hosted && !o.worker) throw new Error("--send needs --worker <url>: the faucet funds the member");
  if (!hosted && !(o.get("keypair") ?? process.env.KEYPAIR)) throw new Error("--journey own --send needs --keypair <funder>");

  const report = { journey: kind, wallet: null, circle: null, bots: [], signatures: [], rounds: [], member: null, checks: [], spend: { faucetLamports: null, returnedLamports: null } };
  const note = (label, pass, detail = "") => {
    report.checks.push({ check: label, pass: !!pass, ...(detail === "" ? {} : { detail: String(detail) }) });
    console.log(`${pass ? "CHECK OK" : "CHECK FAILED"}: ${label}${detail === "" ? "" : ` (${detail})`}`);
    return !!pass;
  };
  const must = (label, pass, detail = "") => {
    if (!note(label, pass, detail)) throw new Stop(label);
  };
  const sent = (label, layer, signature) => {
    const explorer = explorerOf(layer, signature);
    report.signatures.push({ label, layer, signature, explorer });
    console.log(`tx ${layerName(layer)}: ${label}: ${signature} ${explorer}`);
  };
  /** Polls `read` (every two seconds) until `done(value)` and returns the value; a read that fails is tried again. */
  const wait = async (label, read, done, seconds = 240) => {
    const deadline = Date.now() + seconds * 1000;
    for (let failure = null; ; failure = null) {
      try {
        const value = await read();
        if (done(value)) return console.log(`ok: ${label}`), value;
      } catch (error) {
        failure = error;
      }
      if (Date.now() > deadline) throw new Error(`timed out after ${seconds} s waiting: ${label}${failure ? ` (the last read failed: ${firstLine(failure)})` : ""}`);
      await sleep(POLL_MS);
    }
  };

  const [l1, er] = [rpcFor(o.l1), rpcFor(o.er)];
  const rpcs = { l1, rollup: er };
  const fetcher = (url, init) => fetch(url, init);
  /** Unix seconds as the cluster's clock has it: the rollup times its own instructions. */
  const clock = async (rpc) => {
    const account = await accountBytes(rpc, CLOCK).catch(() => null);
    return account ? Number(new DataView(account.data.buffer, account.data.byteOffset).getBigInt64(32, true)) : nowSeconds();
  };
  const lamportsOf = async (key) => (await l1.getBalance(key, { commitment: "confirmed" }).send()).value;

  let config = null;
  let circle = null;
  /** The wallet that plays: the member of a hosted table, the organiser of its own. */
  let me = null;
  let session = null;
  /** Where "return funds" sends the tokens and the SOL. */
  let back = null;
  let funded = false;
  let returned = false;
  const store = memoryStore();
  const readView = () => phone.readCircle(rpcs, config, circle, me.address);

  /** The phone wallet, as a keypair: it signs and sends through Solana's RPC, as a wallet's sign-and-send does. */
  const softwareWallet = (signer) => ({
    address: signer.address,
    async signAndSend(transaction, minContextSlot) {
      const wire = await keyPairSigner(signer).signTransaction(getTransactionEncoder().encode(transaction));
      const signature = await l1.sendTransaction(Buffer.from(wire).toString("base64"), { encoding: "base64", minContextSlot, preflightCommitment: "confirmed" }).send();
      return getBase58Encoder().encode(signature);
    },
  });
  /** Sends the app's steps as the app does (`run`): the wallet for Solana, the session key for the rollup. */
  const act = async (steps, prefix = "") => {
    for (const step of steps) {
      const [done] = await phone.run(rpcs, config, { wallet: softwareWallet(me), session: session ? keyPairSigner(session.key) : noSigner }, [step]);
      sent(`${prefix}${step.label}`, step.layer, done.signature);
    }
  };

  async function run() {
    // 1. Where this runs, and that the service is up.
    must("this is Solana devnet (genesis hash)", (await l1.getGenesisHash().send()) === DEVNET_GENESIS);
    const held = await accountBytes(l1, await chit.configPda(o.program));
    let onchain = null;
    try {
      onchain = held?.owner === o.program ? chit.decodeConfig(held.data) : null;
    } catch {
      // Not a config account.
    }
    must("the program is deployed and initialised", onchain !== null, o.program);
    const identity = (await er.getIdentity().send()).identity;
    must(
      "the config names the rollup's validator and a test-token mint, with nothing paused",
      onchain.validator === identity && (!o.validatorAddress || o.validatorAddress === onchain.validator) && onchain.practiceMint !== ZERO_ADDRESS &&
        onchain.practiceMint !== onchain.usdcMint && (!o.practice || o.practice === onchain.practiceMint) && onchain.pause === 0,
      `validator ${onchain.validator}, test-token mint ${onchain.practiceMint}, pause ${onchain.pause}`,
    );
    config = { program: o.program, validator: onchain.validator, usdcMint: onchain.usdcMint, practiceMint: onchain.practiceMint, cluster: "solana:devnet" };
    const mint = config.practiceMint;
    must("chitd answers /healthz: reference prices are landing", await healthz(fetcher, o.service));
    const service = await serviceStatus(fetcher, o.service);
    must("chitd answers /status and runs two bots", service.healthy && service.bots.length === phone.TABLE.seatsMax - 1, `${service.bots.length} bots`);
    report.bots = service.bots;
    const worker = o.worker ? workerClient(o.worker, fetcher) : null;
    const token = o.get("service-token-file") ? readFileSync(o.get("service-token-file"), "utf8").trim() : undefined;
    const tokensOf = async (wallet) => (await phone.walletFunds(l1, config, wallet)).tokens;
    /** This round's contribution in atoms: from the rollup's reference price, else the Worker's. */
    const dueOf = async (terms, ref) => dueNow(terms, null, ref, nowSeconds()).due ?? estimate(await worker?.units().catch(() => undefined), Number(terms.unit), BigInt(terms.contributionUnits), nowSeconds());

    let view = null;
    let deposit = 0n;
    /** What the journey's wallet held in test tokens once funded, before the circle took any. */
    let start = 0n;
    const botsBefore = await Promise.all(service.bots.map(tokensOf));
    if (hosted) {
      // The open table: a forming circle of the service key's, on the hosted terms.
      const host = service.host;
      must("chitd hosts tables and has one open", host?.enabled === true && service.table !== null, host?.paused ? "the host is paused" : "");
      circle = report.circle = service.table;
      view = await phone.readCircle(rpcs, config, circle, null);
      const problem = phone.openTableProblem(config, view, host.key, nowSeconds());
      must("status.host.table is a forming table organised by status.host.key", problem === null, problem ?? "");
      const c = view.committed;
      must(
        "the table has the hosted terms, field by field: three seats, 120-second rounds",
        host.terms !== null && sameTerms(c, phone.practiceTerms(Number(c.id), c.id, host.terms.fillSeconds)) && TERM_FIELDS.every((name) => BigInt(host.terms[name]) === BigInt(phone.TABLE[name])),
        `id ${c.id}, fill deadline ${c.fillDeadline}`,
      );
      must("nobody sits at the table yet", c.seats === 0, `${c.seats} seats taken`);

      // 2. A new member, with nothing.
      me = await generateKeyPairSigner();
      report.wallet = me.address;
      const fresh = await phone.walletFunds(l1, config, me.address);
      must("the new member's wallet holds 0 lamports and no test tokens", fresh.lamports === 0n && fresh.tokens === 0n, me.address);

      // 3. The faucet.
      back = { faucet: address(o.faucet || (await faucetInfo(fetcher, o.worker)).address) };
      const drip = await askFaucet(fetcher, o.worker, me.address, token);
      must("the faucet sent test funds", drip.signature !== null, drip.signature === null ? `${drip.status}: ${drip.reason}` : "");
      funded = true;
      sent("Faucet: devnet SOL and test tokens", "l1", drip.signature);
      await confirmSignature(l1, drip.signature);
      const arrived = await wait("the faucet's transfer shows in the wallet", () => phone.walletFunds(l1, config, me.address), (funds) => funds.lamports > 0n, 60);
      note(
        `${DRIP.lamports} lamports and ${DRIP.tokens} test-token atoms arrived, as the faucet said`,
        arrived.lamports === DRIP.lamports && arrived.tokens === DRIP.tokens && drip.lamports === arrived.lamports && drip.tokens === arrived.tokens,
        `${arrived.lamports} lamports, ${arrived.tokens} atoms`,
      );
      start = arrived.tokens;
      const paid = await fetchTx(l1, drip.signature);
      note("the faucet's own key paid for the transfer", paid?.transaction?.message?.accountKeys?.[0] === back.faucet, back.faucet);
      report.spend.faucetLamports = paid?.meta ? Number(BigInt(paid.meta.preBalances[0]) - BigInt(paid.meta.postBalances[0])) : Number(drip.lamports);

      // 4. Join, as the app does: one approval for the stake, every round's deposit and the session key.
      const ensured = await ensureSession(store, config.program, me.address, nowSeconds(), l1);
      session = ensured.session;
      const due = await dueOf(c, view.ref);
      must("this round's contribution is known from a fresh reference price", due !== null);
      deposit = phone.joinDeposit(c, due);
      await act(await phone.joinSteps(config, { wallet: me.address, circle, mint, deposit, openSession: ensured.open }));
    } else {
      // A generated organiser, funded by --keypair, creates the table and takes its first seat.
      const funder = await signerFor(o);
      me = await generateKeyPairSigner();
      report.wallet = me.address;
      const funding = [transferInstruction(funder.address, me.address, OWN_LAMPORTS)];
      if (worker) {
        back = { faucet: address(o.faucet || (await faucetInfo(fetcher, o.worker)).address), sweepTo: funder.address };
      } else {
        // The funder's own test tokens, which come back to it with the SOL.
        back = { faucet: funder.address };
        funding.push(await createAtaInstruction(funder.address, me.address, mint));
        funding.push(instruction(TOKEN_PROGRAM_ID, new Data(3).u64(DRIP.tokens), [w(await chit.ataPda(funder.address, mint)), w(await chit.ataPda(me.address, mint)), rs(funder.address)]));
      }
      const gave = await send(o, l1, `fund the organiser ${me.address}`, funding, funder);
      funded = true;
      sent("Fund the organiser", "l1", gave.signature);
      if (worker) {
        const drip = await askFaucet(fetcher, o.worker, me.address, token);
        must("the faucet sent test tokens", drip.signature !== null, drip.signature === null ? `${drip.status}: ${drip.reason}` : "");
        sent("Faucet: test tokens", "l1", drip.signature);
        await confirmSignature(l1, drip.signature);
      }
      start = (await wait("the organiser holds its test tokens", () => phone.walletFunds(l1, config, me.address), (funds) => funds.tokens > 0n, 60)).tokens;

      const [sponsor] = await fetchAccounts(er, [await chit.sponsorPda(config.program)]);
      const [ref] = sponsor ? await fetchAccounts(er, [await chit.refPda(config.program, chit.decodeSponsor(sponsor.data).refNonce)]) : [null];
      const terms = phone.practiceTerms(nowSeconds(), BigInt(nowSeconds()));
      const due = await dueOf(terms, ref ? chit.decodeRef(ref.data) : null);
      must("this round's contribution is known from a fresh reference price", due !== null);
      deposit = phone.joinDeposit({ flags: chit.CONSTANTS.circleFlags.practice, seatsMax: terms.seatsMax }, due);
      const ensured = await ensureSession(store, config.program, me.address, nowSeconds(), l1);
      session = ensured.session;
      const made = await phone.createSteps(config, { organiser: me.address, terms, mint, deposit, openSession: ensured.open });
      circle = report.circle = made.circle;
      await act(made.steps);
    }

    view = await wait("the wallet has its seat and its receipt on Solana", readView, (v) => v !== null && chit.seatOf(v.committed, me.address) >= 0 && v.receipt !== null, 120);
    const stake = view.committed.stake;
    note("the receipt holds the stake and every round's deposit", view.receipt.deposited[0] === stake + deposit, `${stake} + ${deposit} atoms`);
    if (!hosted) note("the table the app created is one the bots join", phone.isTable(view.committed) && view.committed.organiser === me.address);

    // 5. The bots take the other seats; the draw; delegation; the rollup accounts.
    view = await wait("three seats are taken", readView, (v) => v.committed.seats === v.committed.seatsMax);
    const players = view.committed.seat.filter((seat) => seat.status === SEAT_STATUS.active).map((seat) => seat.member);
    const others = players.filter((member) => member !== me.address).sort();
    note("the two other seats are the service's bots", others.length === service.bots.length && [...service.bots].sort().every((bot, i) => bot === others[i]), others.join(", "));
    if (!hosted) await act(await phone.startSteps(config, view, me.address, crypto.getRandomValues(new Uint8Array(32)), session.key.address));
    view = await wait("the VRF drew the order", readView, (v) => v.committed.status !== STATUS.forming);
    if (!hosted && view.committed.status === STATUS.drawn) await act(await phone.startSteps(config, view, me.address, new Uint8Array(32), session.key.address));
    view = await wait("the circle is delegated and active in the rollup", readView, (v) => v.delegated && v.circle.status === STATUS.active);
    const sealed = (v) => v.live !== null || v.circle.status !== STATUS.active;
    if (hosted) {
      view = await wait("chitd opened the circle's rollup accounts (Live)", readView, sealed);
    } else {
      // chitd seals any circle in the rollup; the app's own button does it when chitd is late.
      view = await wait("the circle's rollup accounts are open (Live)", readView, sealed, 60).catch(async () => {
        await act(await phone.startSteps(config, await readView(), me.address, new Uint8Array(32), session.key.address));
        return wait("the circle's rollup accounts are open (Live)", readView, sealed, 60);
      });
    }

    // 6. The rounds. A bid is committed with the session key and revealed in the last quarter of the window.
    const seat = chit.seatOf(view.circle, me.address);
    const rounds = view.circle.seatsMax;
    const committed = [];
    for (let round = 1; round <= rounds; round++) {
      const open = await wait(
        `round ${round} is open and the wallet's contribution is paid`,
        readView,
        (v) => v.circle.status === STATUS.active && v.circle.round === round && v.circle.phase === PHASE.open && v.live?.round === round && (v.circle.seat[seat].won !== 0 || v.circle.seat[seat].paidRound === round),
        420,
      );
      if (open.circle.seat[seat].won === 0) {
        const who = phone.rollupActor(me.address, session, nowSeconds());
        const { steps, pending } = await phone.bidSteps(config, open, who, seat, BID_BPS, crypto.getRandomValues(new Uint8Array(32)));
        // The salt is kept before the bid is sent: it cannot be read back.
        await stageBid(store, circle, me.address, pending);
        await act(steps, `Round ${round}: `);
        await confirmBid(store, circle, me.address, pending);
        const { revealsAt, closesAt } = roundTimes(open.circle);
        await wait(`round ${round}: the reveal window`, () => clock(er), (time) => time >= revealsAt + 1, Math.max(60, closesAt - nowSeconds() + 30));
        await act(await phone.revealSteps(config, await readView(), who, await loadBid(store, circle, me.address, round)), `Round ${round}: `);
      } else {
        console.log(`round ${round}: the wallet won round ${open.circle.seat[seat].won}, so it does not bid`);
      }
      const settled = await wait(`round ${round} settled`, readView, (v) => v.circle.round > round || v.circle.phase === PHASE.done || v.circle.status === STATUS.closed, 420);
      const winners = settled.circle.seat.flatMap((s, index) => (s.won === round ? [index] : []));
      const discountBps = settled.circle.discounts[round - 1];
      const winner = winners.length === 1 ? settled.circle.seat[winners[0]].member : null;
      note(`round ${round} has exactly one winner`, winners.length === 1, winner ? `${winner}${winner === me.address ? " (the wallet)" : ""} at ${discountBps} bps` : `${winners.length} winners`);
      report.rounds.push({ round, winner, isBot: winner !== null && service.bots.includes(winner), discountBps });
      // The settlement's commit reaches Solana while the next round runs.
      committed.push(
        wait(`round ${round} is committed to Solana`, readView, (v) => v.committed.seat.some((s) => s.won === round), 300).then(
          (v) => note(`round ${round}: Solana has the same winner and its discount`, v.committed.seat.filter((s) => s.won === round).length === 1 && v.committed.seat[winners[0]]?.won === round && v.committed.discounts[round - 1] === discountBps, `${v.committed.discounts[round - 1]} bps`),
          (error) => note(`round ${round}: Solana has the same winner and its discount`, false, firstLine(error)),
        ),
      );
    }
    await Promise.all(committed);

    // 7. The circle closes on Solana and pays.
    view = await wait("the circle is closed and back on Solana", readView, (v) => !v.delegated && v.committed.status === STATUS.closed, 420);
    if (!hosted) {
      // chitd pays only the tables it hosts: this organiser pays its members itself.
      const pays = await Promise.all(players.map((wallet) => phone.payStep(config, circle, wallet, mint, 0)));
      await act([{ layer: "l1", label: "Pay every member", instructions: pays.flatMap((step) => step.instructions) }]);
    }
    view = await wait("the wallet's receipt is paid in full", readView, (v) => v.receipt !== null && v.receipt.paid[0] > 0n && phone.receiptState(v.committed, v.receipt) === "settled");
    const closed = view.committed;
    await wait(
      "every receipt is paid in full (a bot closes its own once it is)",
      () =>
        Promise.all(
          players.map(async (wallet) => {
            const receipt = await accountBytes(l1, await chit.receiptPda(config.program, circle, wallet));
            return receipt === null || phone.receiptState(closed, chit.decodeReceipt(receipt.data)) === "settled";
          }),
        ),
      (all) => all.every(Boolean),
    );

    // 8. What is left where.
    const vault = await accountBytes(l1, await chit.vaultPda(config.program, circle, mint));
    const left = vault ? new DataView(vault.data.buffer, vault.data.byteOffset).getBigUint64(64, true) : 0n;
    note("the vault holds 0", left === 0n, `${left} atoms`);
    const before = new Map([[me.address, start], ...service.bots.map((bot, i) => [bot, botsBefore[i]])]);
    const changes = await Promise.all(players.map(async (wallet) => (await tokensOf(wallet)) - (before.get(wallet) ?? 0n)));
    note("the three wallets' token changes sum to 0", changes.reduce((a, b) => a + b, 0n) === 0n, changes.join(" + "));
    note("the wallet won exactly once", closed.seat[seat].won >= 1 && report.rounds.filter((row) => row.winner === me.address).length === 1, `round ${closed.seat[seat].won}`);
    const [paidIn, received] = [view.receipt.deposited[0], view.receipt.paid[0]];
    note("the wallet's token change is what it was paid less its stake and deposit", paidIn === stake + deposit && changes[players.indexOf(me.address)] === received - paidIn, `${received} - (${stake} + ${deposit})`);
    report.member = { paidIn: String(paidIn), received: String(received), net: String(received - paidIn) };
    const records = await Promise.all(players.map(async (wallet) => accountBytes(l1, await chit.recordPda(config.program, wallet))));
    note("a test-token circle wrote no repayment record", records.every((record) => record === null));

    // 9. Everything goes back.
    if (!hosted) {
      await act([await phone.circleStep(config, view, me.address, "closeCircle")]);
      note("the organiser closed its circle and its vault", (await accountBytes(l1, circle)) === null && (await accountBytes(l1, await chit.vaultPda(config.program, circle, mint))) === null);
    }
    const receiver = back.sweepTo ?? back.faucet;
    const receiverBefore = await lamportsOf(receiver);
    const giving = await phone.returnFundsStep(l1, config, { wallet: me.address, circles: [circle], ...back });
    must("the app lets the wallet return its funds", giving.step !== null, giving.reason ?? "");
    await act([giving.step]);
    returned = true;
    await forgetSession(store, me.address);
    report.spend.returnedLamports = Number(giving.lamports);
    const emptied = await phone.walletFunds(l1, config, me.address);
    note("the wallet holds 0 lamports and no test tokens", emptied.lamports === 0n && emptied.tokens === 0n, `${emptied.lamports} lamports, ${emptied.tokens} atoms`);
    const gone = await Promise.all([await chit.receiptPda(config.program, circle, me.address), session.pda, await chit.ataPda(me.address, mint)].map((key) => accountBytes(l1, key)));
    note("the receipt, the session grant and the wallet's token account are closed", gone.every((account) => account === null));
    const receiverAfter = await lamportsOf(receiver);
    note(`${hosted ? "the faucet's" : "the funder's"} balance rose`, receiverAfter > receiverBefore, `${receiverBefore} -> ${receiverAfter} lamports, ${giving.lamports} returned`);

    // 10. The host closes its table and lists it.
    if (hosted && o.has("wait-close")) {
      await wait("chitd closed the table (its linger first)", () => accountBytes(l1, circle), (account) => account === null, 1_200);
      const listed = await wait("chitd lists the table as finished", () => serviceStatus(fetcher, o.service), (s) => s.host?.recent.some((row) => row.circle === circle) === true, 120).then((s) => s.host.recent.find((row) => row.circle === circle), () => null);
      note("the circle account is gone and status.host.recent lists it", listed !== null, listed ? `${listed.rounds} rounds, closed by ${listed.closeSignature}` : "not listed");
      if (listed?.closeSignature) sent("chitd: close_circle", "l1", listed.closeSignature);
    }
  }

  try {
    await run();
  } catch (error) {
    if (!(error instanceof Stop)) note("the journey ran to its end", false, firstLine(error));
    // What the wallet still holds is lost with its key, so try to send it back.
    if (funded && !returned && config && me && back) {
      try {
        const view = circle ? await readView() : null;
        if (view && !view.delegated && view.committed.status === STATUS.forming && chit.seatOf(view.committed, me.address) >= 0) await act([await phone.circleStep(config, view, me.address, "leave")]);
        const giving = await phone.returnFundsStep(l1, config, { wallet: me.address, circles: circle ? [circle] : [], ...back });
        if (giving.step) await act([giving.step]);
        console.log(giving.step ? `after the failure: returned ${giving.lamports} lamports and ${giving.tokens} test-token atoms` : `after the failure: nothing could be returned (${giving.reason})`);
        if (giving.step) report.spend.returnedLamports = Number(giving.lamports);
      } catch (failure) {
        console.log(`after the failure: nothing could be returned (${firstLine(failure)})`);
      }
    }
  }
  // Every Solana transaction that touched the circle, the service's and the committor's included.
  if (circle) {
    const history = await l1.getSignaturesForAddress(circle, { limit: 200, commitment: "confirmed" }).send().catch(() => []);
    report.circleTransactions = history.map((row) => ({ signature: row.signature, failed: row.err !== null, explorer: explorerOf("l1", row.signature) })).reverse();
    for (const row of report.circleTransactions) console.log(`tx ${layerName("l1")}: circle history${row.failed ? " (failed)" : ""}: ${row.signature} ${row.explorer}`);
  }
  const failed = report.checks.filter((row) => !row.pass);
  const text = JSON.stringify(report, null, 2);
  if (o.out) writeFileSync(o.out, `${text}\n`);
  console.log(text);
  console.log(failed.length ? `${failed.length} of ${report.checks.length} checks failed` : "done");
  process.exit(failed.length ? 1 : 0);
}

/** The dry run of a journey: its checks and waits in order, and every transaction it would sign, built by the app's code. */
async function plan(hosted) {
  const say = (text) => console.log(`[dry-run] ${text}`);
  const config = { program: o.program, validator: o.validatorAddress ?? o.program, usdcMint: ZERO_ADDRESS, practiceMint: mintOr(o.practice, "--practice"), cluster: "solana:devnet" };
  const mint = config.practiceMint;
  // Throwaway addresses stand in for the service key, the faucet, the funder and the wallet.
  const [me, host, faucet, funder] = await Promise.all(Array.from({ length: 4 }, () => generateKeyPairSigner()));
  const now = nowSeconds();
  const terms = phone.practiceTerms(now, BigInt(now), hosted ? 30 * 86_400 : undefined);
  const circle = await chit.circlePda(config.program, (hosted ? host : me).address, terms.id);
  const { session, open } = await ensureSession(memoryStore(), config.program, me.address, now);
  const due = dueNow(terms, null, { slots: [{ value: chit.PRICE_SCALE, publishTime: BigInt(now) }] }, now).due;
  const deposit = phone.joinDeposit({ flags: chit.CONSTANTS.circleFlags.practice, seatsMax: terms.seatsMax }, due);
  const signs = (steps, who = "the wallet") => {
    for (const step of steps) send(o, null, `${layerName(step.layer)}, signed by ${step.layer === "l1" ? who : "the session key"}: ${step.label}`, step.instructions, null);
  };
  /** The circle as a step builder reads it at `status`, in round `round`. */
  const at = (status, round = 0) => {
    const state = { ...terms, organiser: (hosted ? host : me).address, mint, status, round, sealNonce: new Uint8Array(8).fill(1), crankNonce: new Uint8Array(8).fill(2), flags: chit.CONSTANTS.circleFlags.practice };
    return { address: circle, circle: state, committed: state, delegated: status === STATUS.active, live: status === STATUS.active ? { round } : null, ref: null, refNonce: new Uint8Array(8).fill(3), receipt: null };
  };

  say("check: this is Solana devnet (genesis hash)");
  say("check: the config names the rollup's validator and a test-token mint, with nothing paused");
  say(`check: chitd answers /healthz and /status, and runs two bots: ${origin(o.service)}`);
  if (hosted) {
    say("check: status.host.table is a forming table organised by status.host.key, on the hosted terms, with nobody at it");
    say(`table terms: ${terms.seatsMax} seats, ${terms.period}-second rounds open for ${terms.window} s, reveals in the last ${Math.floor(terms.window / 4)} s, ${terms.contributionUnits} atoms a round, ${terms.stake} staked`);
    say("check: a new member keypair holds 0 lamports and no test tokens");
    say(`POST ${origin(o.worker)}/v1/faucet for the member${o.get("service-token-file") ? ", with the service token" : ""}`);
    say(`check: ${DRIP.lamports} lamports and ${DRIP.tokens} test-token atoms arrived, paid by the faucet's own key`);
    say(`join with the app's code: stake ${terms.stake}, deposit ${deposit} (every round, and a tenth more), a 24-hour session key`);
    signs(await phone.joinSteps(config, { wallet: me.address, circle, mint, deposit, openSession: open }));
  } else {
    say(`--keypair funds a generated organiser: ${OWN_LAMPORTS} lamports${o.worker ? "" : ` and ${DRIP.tokens} test-token atoms`}`);
    const funding = [transferInstruction(funder.address, me.address, OWN_LAMPORTS)];
    if (!o.worker) funding.push(await createAtaInstruction(funder.address, me.address, mint), instruction(TOKEN_PROGRAM_ID, new Data(3).u64(DRIP.tokens), [w(await chit.ataPda(funder.address, mint)), w(await chit.ataPda(me.address, mint)), rs(funder.address)]));
    send(o, null, "Solana devnet, signed by the funder: fund the organiser", funding, null);
    if (o.worker) say(`POST ${origin(o.worker)}/v1/faucet for the organiser: test tokens`);
    say(`create the table with the app's code: stake ${terms.stake}, deposit ${deposit} (every round, and a tenth more), a 24-hour session key`);
    signs((await phone.createSteps(config, { organiser: me.address, terms, mint, deposit, openSession: open })).steps);
  }
  say("check: the receipt holds the stake and every round's deposit");
  say("wait: three seats are taken");
  say("check: the two other seats are the service's bots (status.bots)");
  if (!hosted) signs(await phone.startSteps(config, at(STATUS.forming), me.address, new Uint8Array(32), session.key.address));
  say("wait: the VRF drew the order");
  if (!hosted) signs(await phone.startSteps(config, at(STATUS.drawn), me.address, new Uint8Array(32), session.key.address));
  say("wait: the circle is delegated and active in the rollup, and its rollup accounts are open (Live)");
  for (let round = 1; round <= terms.seatsMax; round++) {
    say(`wait: round ${round} is open and the wallet's contribution is paid`);
    say(`round ${round}, when the wallet has not won yet: bid ${BID_BPS} bps, then reveal one second into the reveal window`);
    const who = phone.rollupActor(me.address, session, now);
    const { steps, pending } = await phone.bidSteps(config, at(STATUS.active, round), who, 0, BID_BPS, new Uint8Array(32));
    signs(steps);
    signs(await phone.revealSteps(config, at(STATUS.active, round), who, pending));
    say(`wait: round ${round} settled`);
    say(`check: round ${round} has exactly one winner, and Solana has the same winner and its discount`);
  }
  say("wait: the circle is closed and back on Solana");
  if (!hosted) {
    const pays = await Promise.all([me, host, faucet].map((wallet) => phone.payStep(config, circle, wallet.address, mint, 0)));
    signs([{ layer: "l1", label: "Pay every member (the wallet and the two bots)", instructions: pays.flatMap((step) => step.instructions) }]);
  }
  say("wait: the wallet's receipt, and every other, is paid in full");
  for (const text of ["the vault holds 0", "the three wallets' token changes sum to 0", "the wallet won exactly once", "the wallet's token change is what it was paid less its stake and deposit", "a test-token circle wrote no repayment record"]) say(`check: ${text}`);
  if (!hosted) signs([await phone.circleStep(config, at(STATUS.closed), me.address, "closeCircle")]);
  say(`return funds with the app's code: close the receipt and the session, send every test token to ${hosted || o.worker ? "the faucet" : "the funder"} and every lamport to ${hosted ? "the faucet" : "the funder"} (the amounts are read from Solana)`);
  const back = hosted ? { faucet: faucet.address } : o.worker ? { faucet: faucet.address, sweepTo: funder.address } : { faucet: funder.address };
  signs([{ layer: "l1", label: "Return test funds", instructions: await phone.returnFundsInstructions(config, { wallet: me.address, ...back, receipts: [circle], sessions: [session.key.address], tokens: DRIP.tokens, lamports: 0n }) }]);
  say(`check: the wallet holds 0 lamports and no test tokens, its accounts are closed, and ${hosted ? "the faucet's" : "the funder's"} balance rose`);
  if (hosted) say(`${o.has("wait-close") ? "wait" : "with --wait-close, wait"}: chitd closed the table, and status.host.recent lists it`);
  console.log("\nDry run complete: nothing was sent.");
}

// ---- the rehearsal: this script drives the whole circle --------------------

async function rehearsal() {
  // Exercise every rollup instruction even without devnet configuration.
  const tee = o.sealing === "tee";
  if (!o.send) {
    if (tee) o.tee ??= TEE_ENDPOINT;
    if (!o.validatorAddress) o.validator = o.validatorAddress = tee ? TEE_VALIDATOR : o.program;
  }
  banner(o, "Chit: devnet end to end");
  if (!["tee", "commit-reveal"].includes(o.sealing)) throw new Error("--sealing must be tee or commit-reveal");
  if (!Number.isInteger(Number(o.seats)) || Number(o.seats) < 3 || Number(o.seats) > 32) throw new Error("--seats must be 3 to 32");
  const v = o.validatorAddress;
  if (o.send && (!v || v === ZERO_ADDRESS || !o.practice || (tee && !o.tee))) throw new Error("--send needs --validator, --practice and, for sealed circles, --tee");
  const l1 = rpcFor(o.l1);
  await devnetOnly(o, l1);
  const payer = await signerFor(o);
  const er = await rollupFor(o, payer);
  const mint = mintOr(o.practice, "--practice");
  const members = [payer, ...(await Promise.all(Array.from({ length: Number(o.seats) - 1 }, () => generateKeyPairSigner())))];
  const now = Math.floor(Date.now() / 1000);
  const terms = { id: new DataView(newNonce().buffer).getBigUint64(0, true), unit: 0, seatsMax: members.length, mode: chit.MODE.auction, sealing: tee ? chit.SEALING.tee : chit.SEALING.commitReveal, altIndex: chit.CONSTANTS.noAlt, contributionUnits: 10_000_000n, stake: 5_000_000n, period: 60, window: 40, onTime: 20, fillDeadline: now + 600, maxDiscountBps: 3_000, lateBps: 500, holdbackBps: 2_000, holdbackNewBps: 5_000 };
  const circle = await chit.circlePda(o.program, payer.address, terms.id);
  const owner = (m) => ({ signer: m.address, owner: m.address });
  console.log(`circle ${circle}, ${members.length} seats, ${tee ? "sealed book (private rollup)" : "commit and reveal"}`);
  const depositAmount = 20_000_000n * BigInt(members.length);
  const funding = terms.stake + depositAmount;
  const receiptRent = o.send ? await l1.getMinimumBalanceForRentExemption(BigInt(chit.LAYOUTS.Receipt.size)).send() : 1_670_400n;
  if (o.send) {
    const account = await accountBytes(l1, await chit.configPda(o.program));
    const config = account?.owner === o.program ? chit.decodeConfig(account.data) : null;
    check(o, "practice mint and validator match the deployed program", config?.practiceMint === mint && config.usdcMint !== mint && config.validator === v);
    const token = await accountBytes(l1, mint);
    const keyAt = (at) => token.data[at] === 1 && addressBytes(payer.address).every((v, i) => token.data[at + 4 + i] === v);
    check(o, "payer controls this six-decimal practice mint and its freeze authority", token?.owner === TOKEN_PROGRAM_ID && token.data[44] === 6 && keyAt(0) && keyAt(46));
  }
  const sponsor = await chit.sponsorPda(o.program);
  const refNonce = o.send ? chit.decodeSponsor((await accountBytes(er, sponsor)).data).refNonce : new Uint8Array(8).fill(1);
  check(o, "the reporter has initialised Ref", refNonce.some((b) => b !== 0));
  const accounts = [];
  for (const [i, member] of members.entries()) {
    if (i) await send(o, l1, `fund receipt rent for fresh seat ${i}`, [transferInstruction(payer.address, member.address, receiptRent)], payer);
    accounts.push(await mintTo(o, l1, payer, mint, member.address, funding));
  }
  const tokens = async (ata) => BigInt((await l1.getTokenAccountBalance(ata, { commitment: "confirmed" }).send()).value.amount);
  const total = async () => (await Promise.all(accounts.map(tokens))).reduce((a, b) => a + b, 0n);
  const initial = o.send ? await total() : 0n;
  const vault = await chit.vaultPda(o.program, circle, mint);

  // Mainnet: create, join, deposit every round up front, draw, activate.
  await send(o, l1, "create_circle", [await chit.createCircle(o.program, { organiser: payer.address, terms, mint })], payer);
  for (const [i, member] of members.entries()) {
    const deposit = await chit.deposit(o.program, { wallet: member.address, circle, mint, k: 0, amount: depositAmount });
    await send(o, l1, `join and deposit, seat ${i}`, [await chit.join(o.program, { wallet: member.address, circle, mint }), deposit], payer, i ? [member] : []);
  }
  check(o, "all deposits and stakes reached the vault", o.send && await tokens(vault) === funding * BigInt(members.length));
  await send(o, l1, "start (asks the VRF for the draw)", [await chit.start(o.program, { payer: payer.address, circle, seed: crypto.getRandomValues(new Uint8Array(32)) }, v)], payer);
  await until(o, "the VRF callback drew the order", () => circleOn(l1, circle), (c) => c?.state.status === chit.STATUS.drawn);
  await send(o, l1, "activate (delegates the circle)", [computeUnitLimit(400_000), await chit.activate(o.program, { payer: payer.address, circle }, v)], payer);

  await until(o, "the delegated circle is active on the rollup", () => circleOn(er, circle), (c) => c?.owner === o.program && c.state.status === chit.STATUS.active);

  // Once delegated, do not assume the base layer's prefund crossed with it.
  // In this rehearsal chitd has no scheduler to cover rent and paid commits.
  const rent = o.send ? await l1.getMinimumBalanceForRentExemption(BigInt(chit.LAYOUTS.Circle.size)).send() : 0n;
  const reserve = 20_000_000n;
  const balance = async () => (await accountBytes(er, circle))?.lamports ?? 0n;
  if (!o.send || await balance() < rent + reserve) {
    await send(o, l1, "top up the delegated circle if needed", [await topUp(payer.address, circle, reserve)], payer);
    await until(o, "the rollup circle has a commit reserve", balance, (n) => n >= rent + reserve);
  }
  // The rollup: seal, credit, schedule the crank and let the rounds run.
  // At a fresh nonce (another while one is refused as AddressTaken); every later address is derived from the one the circle keeps.
  let sealNonce = null;
  await withFreshNonce(async (nonce) => send(o, er, "seal", [await chit.seal(o.program, { payer: payer.address, circle, sealing: terms.sealing, nonce: (sealNonce = nonce) }, v)], payer));
  if (o.send) sealNonce = (await circleOn(er, circle)).state.sealNonce;
  for (const member of members) await send(o, er, "credit", [await chit.credit(o.program, { circle, wallet: member.address })], payer);
  let crankNonce;
  await withFreshNonce(async (nonce) => send(o, er, "schedule (the crank that ticks)", [await chit.schedule(o.program, { circle, sealNonce, refNonce, nonce: (crankNonce = nonce) })], payer));
  for (let round = 1; round <= members.length; round++) {
    await until(o, `round ${round} is open (crank or chitd ticked)`, () => circleOn(er, circle), (c) => c?.state.round === round && c.state.phase === chit.PHASE.open);
    const bidder = members[round % members.length];
    const seat = round % members.length;
    const client = await rollupFor(o, bidder);
    if (tee && round === 1) {
      await provePrivateBid(o, { l1, bidder: client, member: bidder, circle, seat, sealNonce, refNonce, discountBps: 500 });
    } else if (tee) {
      await send(o, client, `round ${round}: sealed bid by seat ${seat}`, [await chit.placeBidPlain(o.program, { actor: owner(bidder), circle, sealNonce, seat, discountBps: 500 }, v)], bidder);
    } else {
      const salt = crypto.getRandomValues(new Uint8Array(32));
      await send(o, client, `round ${round}: commit by seat ${seat}`, [await chit.placeBid(o.program, { actor: owner(bidder), circle, sealNonce, seat, commit: await chit.commitment(500, salt, seat) }, v)], bidder);
      // Reveals are taken in the last quarter of the window.
      const opened = o.send ? (await circleOn(er, circle)).state : null;
      const revealsAt = opened ? Number(opened.roundOpenAt) + Number(opened.window) - Math.floor(Number(opened.window) / 4) : 0;
      await until(o, "the reveal window", async () => Math.floor(Date.now() / 1000), (t) => t >= revealsAt + 1, 90);
      await send(o, client, `round ${round}: reveal`, [await chit.revealBid(o.program, { actor: owner(bidder), circle, sealNonce, seat, discountBps: 500, salt }, v)], bidder);
    }
    await until(o, `round ${round} settled`, () => circleOn(er, circle), (c) => c?.state.round > round || c?.state.phase === chit.PHASE.done);
    const settled = o.send ? (await circleOn(er, circle)).state : null;
    check(o, `round ${round} paid the bidder and recorded the correct discount`,
      settled?.seat[seat]?.won === round && settled.discounts[round - 1] === (round === members.length ? 0 : 500));
  }

  // Only a fresh test member can be frozen. The failed payment must leave
  // both the committed withdrawal and the unpaid receipt available to retry.
  const member = members[1];
  const ata = accounts[1];
  const freeze = (thaw) => instruction(TOKEN_PROGRAM_ID, new Data(thaw ? 11 : 10), [w(ata), r(mint), rs(payer.address)]);
  const receipt = await chit.receiptPda(o.program, circle, member.address);
  const paid = async () => chit.decodeReceipt((await accountBytes(l1, receipt)).data).paid[0];
  const pay = await chit.pay(o.program, { circle, wallet: member.address, mint, k: 0 });
  const before = o.send ? await tokens(ata) : 0n;
  const vaultBefore = o.send ? await tokens(vault) : 0n;
  const amount = 1_000_000n;
  await send(o, l1, "freeze the fresh practice account", [freeze(false)], payer);
  try {
    await send(o, await rollupFor(o, member), "request_withdrawal with a failing pay action", [await chit.requestWithdrawal(o.program, { actor: owner(member), circle, mint, k: 0, amount }, v)], member);
    await until(o, "withdrawal committed despite the failed action", () => circleOn(l1, circle), (c) => c?.state.seat[1].withdrawn[0] === amount);
    // The commit and its action can reach Solana in different transactions.
    // A new receipt has no earlier failures. Require an actual failed payment.
    await until(o, "Solana recorded a failed payment on the frozen account",
      async () => l1.getSignaturesForAddress(receipt, { limit: 8, commitment: "confirmed" }).send(),
      (entries) => entries.some((entry) => entry.err !== null), 30);
    check(o, "the failed action left the receipt unpaid", o.send && await paid() === 0n && await tokens(ata) === before && await tokens(vault) === vaultBefore);
  } finally {
    await send(o, l1, "thaw the practice account", [freeze(true)], payer);
  }
  await send(o, l1, "retry the failed action", [pay], payer);
  // A different message ensures this is a second execution even within one block.
  await send(o, l1, "repeat the retry", [computeUnitLimit(200_000), pay], payer);
  check(o, "retries paid exactly once", o.send && await paid() === amount && await tokens(ata) === before + amount && await tokens(vault) === vaultBefore - amount);
  await send(o, er, "finish (commit and undelegate)", [await chit.finish(o.program, { circle, sealNonce, crankNonce }, v)], payer);
  await until(o, "the circle is back on mainnet, closed", () => circleOn(l1, circle), (c) => c?.owner === o.program && c.state.status === chit.STATUS.closed, 300);
  for (const member of members) await send(o, l1, "pay (anyone; safe to repeat)", [await chit.pay(o.program, { circle, wallet: member.address, mint, k: 0 })], payer);
  const left = o.send ? await tokens(vault) : null;
  check(o, "the vault is empty: everyone was paid what the closed circle owed", left === 0n);
  check(o, "every practice atom is back with the members", o.send && await total() === initial);
  for (const [i, member] of members.entries()) {
    const cleanup = [await chit.closeReceipt(o.program, { wallet: member.address, circle })];
    if (i) {
      // Return the test tokens and reclaim both rents before losing this fresh key.
      const balance = o.send ? await tokens(accounts[i]) : funding;
      cleanup.push(
        instruction(TOKEN_PROGRAM_ID, new Data(3).u64(balance), [w(accounts[i]), w(accounts[0]), rs(member.address)]),
        instruction(TOKEN_PROGRAM_ID, new Data(9), [w(accounts[i]), w(payer.address), rs(member.address)]),
        transferInstruction(member.address, payer.address, receiptRent),
      );
    }
    await send(o, l1, `close seat ${i} and return rent`, cleanup, payer, i ? [member] : []);
  }
  await send(o, l1, "close_circle", [await chit.closeCircle(o.program, { organiser: payer.address, circle, mint, sealNonce })], payer);
  check(o, "circle and vault are closed", o.send && await accountBytes(l1, circle) === null && await accountBytes(l1, vault) === null);
  console.log(o.send ? "done" : "\nDry run complete: nothing was sent.");
}

await (o.journey === "rehearsal" ? rehearsal() : journey(o.journey));
