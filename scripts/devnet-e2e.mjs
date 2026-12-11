// One practice circle from fresh wallets to an empty vault, on devnet and a
// rollup. A dry run (the default) prints every transaction it would send.
// With --send it needs: a deployed and initialised program, chitd posting
// reference values, a funded keypair, and the practice mint with the
// keypair as its mint authority (or the wallets funded with it beforehand).
//
// Not run yet: there is no deployment.
import { generateKeyPairSigner } from "@solana/kit";
import { withFreshNonce } from "rollup-kit-web";

import { accountBytes, banner, check, chit, chitOptions, circleOn, mintOr, rpcFor, send, signerFor, until } from "./lib.mjs";

const o = chitOptions({ sealing: "commit-reveal", seats: "3" });
banner(o, "Chit: devnet end to end");
const tee = o.sealing === "tee";
const [l1, er] = [rpcFor(o.l1), rpcFor(o.validatorAddress ? (o.tee ?? o.er) : o.l1)];
const v = o.validatorAddress;
const payer = await signerFor(o);
const mint = mintOr(o.practice, "--practice");
const members = [payer, ...(await Promise.all(Array.from({ length: Number(o.seats) - 1 }, () => generateKeyPairSigner())))];
const now = Math.floor(Date.now() / 1000);
const terms = { id: BigInt(now), unit: 0, seatsMax: members.length, mode: chit.MODE.auction, sealing: tee ? chit.SEALING.tee : chit.SEALING.commitReveal, altIndex: chit.CONSTANTS.noAlt, contributionUnits: 10_000_000n, stake: 5_000_000n, period: 60, window: 40, onTime: 20, fillDeadline: now + 600, maxDiscountBps: 3_000, lateBps: 500, holdbackBps: 2_000, holdbackNewBps: 5_000 };
const circle = await chit.circlePda(o.program, payer.address, terms.id);
const owner = (m) => ({ signer: m.address, owner: m.address });
console.log(`circle ${circle}, ${members.length} seats, ${tee ? "sealed book (private rollup)" : "commit and reveal"}`);
if (o.send) console.log("Fund each printed member with SOL and practice tokens before continuing:", members.map((m) => m.address).join(" "));

// Mainnet: create, join, deposit every round up front, draw, activate.
await send(o, l1, "create_circle", [await chit.createCircle(o.program, { organiser: payer.address, terms, mint })], payer);
for (const [i, member] of members.entries()) {
  const deposit = await chit.deposit(o.program, { wallet: member.address, circle, mint, k: 0, amount: 11_000_000n * BigInt(members.length) });
  await send(o, l1, `join and deposit, seat ${i}`, [await chit.join(o.program, { wallet: member.address, circle, mint }), deposit], payer, i ? [member] : []);
}
await send(o, l1, "start (asks the VRF for the draw)", [await chit.start(o.program, { payer: payer.address, circle, seed: crypto.getRandomValues(new Uint8Array(32)) }, v)], payer);
await until(o, "the VRF callback drew the order", () => circleOn(l1, circle), (c) => c?.state.status === chit.STATUS.drawn);
await send(o, l1, "activate (delegates the circle)", [await chit.activate(o.program, { payer: payer.address, circle }, v)], payer);

// The rollup: seal, schedule the crank, credit, and let rounds run.
// At a fresh nonce (another while one is refused as AddressTaken); every later address is derived from the one the circle keeps.
let sealNonce = null;
await withFreshNonce(async (nonce) => send(o, er, "seal", [await chit.seal(o.program, { payer: payer.address, circle, sealing: terms.sealing, nonce: (sealNonce = nonce) }, v)], payer));
if (o.send) sealNonce = (await circleOn(er, circle)).state.sealNonce;
// Ref is at the nonce the sponsor keeps.
const refNonce = o.send ? chit.decodeSponsor((await accountBytes(er, await chit.sponsorPda(o.program))).data).refNonce : new Uint8Array(8).fill(1);
if (v) await withFreshNonce(async (nonce) => send(o, er, "schedule (the crank that ticks)", [await chit.schedule(o.program, { circle, sealNonce, refNonce, nonce })], payer));
for (const member of members) await send(o, er, "credit", [await chit.credit(o.program, { circle, wallet: member.address })], payer);
for (let round = 1; round <= members.length; round++) {
  await until(o, `round ${round} is open (crank or chitd ticked)`, () => circleOn(er, circle), (c) => c?.state.round === round && c.state.phase === chit.PHASE.open);
  const bidder = members[round % members.length];
  const seat = round % members.length;
  if (tee) {
    await send(o, er, `round ${round}: sealed bid by seat ${seat}`, [await chit.placeBidPlain(o.program, { actor: owner(bidder), circle, sealNonce, seat, discountBps: 500 }, v)], payer, [bidder]);
  } else {
    const salt = crypto.getRandomValues(new Uint8Array(32));
    await send(o, er, `round ${round}: commit by seat ${seat}`, [await chit.placeBid(o.program, { actor: owner(bidder), circle, sealNonce, seat, commit: await chit.commitment(500, salt, seat) }, v)], payer, [bidder]);
    // Reveals are taken in the last quarter of the window.
    const opened = o.send ? (await circleOn(er, circle)).state : null;
    const revealsAt = opened ? Number(opened.roundOpenAt) + Number(opened.window) - Math.floor(Number(opened.window) / 4) : 0;
    await until(o, "the reveal window", async () => Math.floor(Date.now() / 1000), (t) => t >= revealsAt + 1, 90);
    await send(o, er, `round ${round}: reveal`, [await chit.revealBid(o.program, { actor: owner(bidder), circle, sealNonce, seat, discountBps: 500, salt }, v)], payer, [bidder]);
  }
  await until(o, `round ${round} settled`, () => circleOn(er, circle), (c) => c?.state.round > round || c?.state.phase === chit.PHASE.done);
}

// A withdrawal with its post-commit action, then the end.
await send(o, er, "request_withdrawal (commit with the pay action)", [await chit.requestWithdrawal(o.program, { actor: owner(payer), circle, mint, k: 0, amount: 1_000_000n }, v)], payer);
await send(o, er, "finish (commit and undelegate)", [await chit.finish(o.program, { circle, sealNonce, crankNonce: o.send ? (await circleOn(er, circle)).state.crankNonce : undefined }, v)], payer);
await until(o, "the circle is back on mainnet, closed", () => circleOn(l1, circle), (c) => c?.owner === o.program && c.state.status === chit.STATUS.closed, 300);
for (const member of members) await send(o, l1, "pay (anyone; safe to repeat)", [await chit.pay(o.program, { circle, wallet: member.address, mint, k: 0 })], payer);
const vault = await chit.vaultPda(o.program, circle, mint);
const left = o.send ? (await l1.getTokenAccountBalance(vault).send()).value.amount : null;
check(o, "the vault is empty: everyone was paid what the closed circle owed", left === "0");
await send(o, l1, "close_circle", [await chit.closeCircle(o.program, { organiser: payer.address, circle, mint, sealNonce })], payer);
console.log(o.send ? "done" : "\nDry run complete: nothing was sent.");
