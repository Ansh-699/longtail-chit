// One practice circle from fresh wallets to an empty vault, on devnet and a
// rollup. A dry run (the default) prints every transaction it would send.
// With --send it needs: a deployed and initialised program, chitd posting
// reference values, a funded keypair, and the practice mint with the
// keypair as mint and freeze authority. Run chitd with CHIT_REPORT_ONLY=1.
//
// See README for the hosted devnet commit-and-reveal run.
import { generateKeyPairSigner } from "@solana/kit";
import { addressBytes, computeUnitLimit, Data, instruction, newNonce, r, rs, TOKEN_PROGRAM_ID, topUp, transferInstruction, w, withFreshNonce, ZERO_ADDRESS } from "rollup-kit-web";

import { provePrivateBid } from "./private-book.mjs";
import { mintTo } from "rollup-kit-web/scripts";
import { accountBytes, banner, check, chit, chitOptions, circleOn, devnetOnly, mintOr, rollupFor, rpcFor, send, signerFor, TEE_ENDPOINT, TEE_VALIDATOR, until } from "./lib.mjs";

const o = chitOptions({ sealing: "commit-reveal", seats: "3" });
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
