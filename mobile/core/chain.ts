/**
 * Reading a circle from both layers and composing what the app sends.
 *
 * A circle's ledger lives in the rollup once it is active; mainnet holds
 * the tokens, the receipts and the last committed copy. `readCircle`
 * returns both views. Every action is a list of `Step`s: which layer, who
 * signs (the wallet on mainnet, the session key in the rollup), and the
 * instructions, built by the checked client.
 */
import { getBase64Encoder, type Address, type Instruction, type Rpc, type SolanaRpcApi } from "@solana/kit";
import * as chit from "chit-client";
import { SESSION_SIZE, decodeSession, actor, computeUnitLimit, DELEGATION_PROGRAM_ID, execute, fetchAccounts, newNonce, sendWithWallet, tryDecode, ZERO_ADDRESS, type Actor, type Executed, type SessionKey, type SigningWallet } from "rollup-kit-web";

import type { PendingBid } from "./session.ts";
import { sender, type PhoneWallet } from "./wallet.ts";

export interface ChainConfig {
  program: Address;
  /** The validator circles are delegated to; `null` in local mode. */
  validator: Address | null;
  usdcMint: Address;
  practiceMint: Address;
  cluster: "solana:devnet" | "solana:mainnet";
}

export interface Rpcs {
  l1: Rpc<SolanaRpcApi>;
  /** The rollup; the same endpoint as `l1` in local mode. */
  rollup: Rpc<SolanaRpcApi>;
}

export interface CircleView {
  address: Address;
  /** The circle where it runs: the rollup copy while delegated, else mainnet's. */
  circle: chit.Circle;
  /** The last state committed to mainnet: what `pay` acts on. */
  committed: chit.Circle;
  delegated: boolean;
  live: chit.Live | null;
  ref: chit.Ref | null;
  /** The nonce `Ref` is at, which the sponsor keeps (zeros before `init_ref`). */
  refNonce: Uint8Array;
  /** The wallet's receipt (mainnet), when it has one. */
  receipt: chit.Receipt | null;
}

/** Both views of a circle, with the wallet's receipt and the round's reference accounts. */
export async function readCircle(rpcs: Rpcs, config: ChainConfig, circle: Address, me: Address | null): Promise<CircleView | null> {
  const receiptKey = me ? await chit.receiptPda(config.program, circle, me) : null;
  const [main, receiptAccount] = await fetchAccounts(rpcs.l1, receiptKey ? [circle, receiptKey] : [circle]);
  const committed = tryDecode(main, chit.decodeCircle);
  if (!main || !committed) return null;
  const delegated = main.owner === DELEGATION_PROGRAM_ID;
  if (main.owner !== config.program && !delegated) return null;
  if (await chit.circlePda(config.program, committed.organiser, committed.id) !== circle) return null;
  const [running, sponsor] = await fetchAccounts(rpcs.rollup, [circle, await chit.sponsorPda(config.program)]);
  const copy = delegated && running?.owner === config.program ? tryDecode(running, chit.decodeCircle) : null;
  if (copy && (copy.organiser !== committed.organiser || copy.id !== committed.id || copy.mint !== committed.mint)) {
    throw Error("Circle identity changed between layers. Refresh to continue.");
  }
  const current = copy ?? committed;
  // `Live` is at the nonce the circle was sealed at, which the running copy
  // keeps; `Ref` at the nonce the sponsor keeps.
  const refNonce = tryDecode(sponsor, chit.decodeSponsor)?.refNonce ?? new Uint8Array(8);
  const [live, ref] = await fetchAccounts(rpcs.rollup, [await chit.livePda(config.program, circle, current.sealNonce), await chit.refPda(config.program, refNonce)]);
  return {
    address: circle,
    circle: current,
    committed,
    delegated,
    live: tryDecode(live, chit.decodeLive),
    ref: tryDecode(ref, chit.decodeRef),
    refNonce,
    receipt: receiptAccount?.owner === config.program ? tryDecode(receiptAccount, chit.decodeReceipt) : null,
  };
}

export async function readRecord(rpcs: Rpcs, config: ChainConfig, wallet: Address): Promise<chit.Record_ | null> {
  const [account] = await fetchAccounts(rpcs.l1, [await chit.recordPda(config.program, wallet)]);
  const record = account?.owner === config.program ? tryDecode(account, chit.decodeRecord) : null;
  return record?.wallet === wallet ? record : null;
}

/** Restore a wallet's circles and manage all session grants, even those
 * created on another device. Recheck PDA and owner after the RPC filter. */
async function owned(rpc: Rpcs["l1"], program: Address, wallet: Address, size: number, offset: number) {
  const rows = await rpc.getProgramAccounts(program, {
    encoding: "base64",
    filters: [
      { dataSize: BigInt(size) },
      { memcmp: { offset: BigInt(offset), bytes: wallet as never, encoding: "base58" } },
    ],
  }).send();
  return rows.filter(row => row.account.owner === program)
    .map(({ pubkey, account }) => ({ pubkey, bytes: new Uint8Array(getBase64Encoder().encode(account.data[0])) }));
}

export async function walletReceipts(rpc: Rpcs["l1"], program: Address, wallet: Address) {
  const { size, fields } = chit.LAYOUTS.Receipt;
  const circles: Address[] = [];
  for (const {pubkey, bytes} of await owned(rpc, program, wallet, size, fields.wallet)) {
    const receipt = tryDecode(bytes, chit.decodeReceipt);
    if (receipt?.wallet === wallet && pubkey === await chit.receiptPda(program, receipt.circle, wallet)) circles.push(receipt.circle);
  }
  return circles;
}

export async function walletGrants(rpc: Rpcs["l1"], program: Address, wallet: Address) {
  const grants: ReturnType<typeof decodeSession>[] = [];
  for (const {pubkey, bytes} of await owned(rpc, program, wallet, SESSION_SIZE, 16)) {
    const grant = tryDecode(bytes, decodeSession);
    if (grant?.owner === wallet && pubkey === await chit.sessionPda(program, wallet, grant.key)) grants.push(grant);
  }
  return grants.sort((a,b) => Number(b.expiresAt - a.expiresAt));
}

export type Layer = "l1" | "rollup";

/** One transaction: its layer decides who signs it. */
export interface Step {
  layer: Layer;
  label: string;
  instructions: Instruction[];
}

/** The practice circle of the Practice screen: five seats, one-minute rounds, the valueless practice mint. */
export function practiceTerms(now: number, id: bigint): chit.Terms {
  return {
    id,
    unit: 0,
    seatsMax: 5,
    mode: chit.MODE.auction,
    sealing: chit.SEALING.commitReveal,
    altIndex: chit.CONSTANTS.noAlt,
    contributionUnits: 10_000_000n,
    stake: 5_000_000n,
    period: 60,
    window: 40,
    onTime: 20,
    fillDeadline: now + 600,
    maxDiscountBps: 3_000,
    lateBps: 500,
    holdbackBps: 2_000,
    holdbackNewBps: 5_000,
  };
}

/** Whether `terms` are inside what the program accepts, and the first reason they are not. */
export function termsProblem(terms: chit.Terms, now: number): string | null {
  const c = chit.CONSTANTS;
  const [period, window, onTime] = [Number(terms.period), Number(terms.window), Number(terms.onTime)];
  if (!Number.isInteger(terms.seatsMax) || terms.seatsMax < c.minSeats || terms.seatsMax > c.maxSeats) return `A circle has ${c.minSeats} to ${c.maxSeats} seats.`;
  if (BigInt(terms.contributionUnits) <= 0n) return "The contribution must be more than zero.";
  if (period < c.minPeriod || period > c.maxPeriod) return "The period is too short or too long.";
  if (window < c.minWindow || window > period) return "The bidding window must fit inside the period.";
  if (onTime < 1 || onTime > window) return "The on-time limit must fit inside the bidding window.";
  if (Number(terms.fillDeadline) <= now) return "The date to fill the circle by has passed.";
  if (terms.maxDiscountBps > c.maxDiscountBps) return `The largest discount allowed is ${c.maxDiscountBps / 100}%.`;
  if (terms.lateBps > c.maxLateBps) return `The late fee is at most ${c.maxLateBps / 100}%.`;
  if (terms.holdbackBps > c.bps || terms.holdbackNewBps > c.bps) return "A holdback is at most 100%.";
  return null;
}

/** Create a circle and take its first seat, with a session key: one mainnet transaction. */
export async function createSteps(config: ChainConfig, a: { organiser: Address; terms: chit.Terms; mint: Address; deposit?: bigint; openSession: Instruction | null }): Promise<{ circle: Address; steps: Step[] }> {
  const circle = await chit.circlePda(config.program, a.organiser, a.terms.id);
  const [join] = await joinSteps(config, { wallet: a.organiser, circle, mint: a.mint, deposit: a.deposit ?? 0n, openSession: a.openSession });
  const instructions = [await chit.createCircle(config.program, { organiser: a.organiser, terms: a.terms, mint: a.mint }), ...join.instructions];
  return { circle, steps: [{ layer: "l1", label: "Create the circle", instructions }] };
}

/** Join with one mainnet transaction: the stake, a first deposit and the session key. */
export async function joinSteps(config: ChainConfig, a: { wallet: Address; circle: Address; mint: Address; deposit: bigint; openSession: Instruction | null }): Promise<Step[]> {
  const instructions = [await chit.join(config.program, { wallet: a.wallet, circle: a.circle, mint: a.mint })];
  if (a.deposit > 0n) instructions.push(await chit.deposit(config.program, { wallet: a.wallet, circle: a.circle, mint: a.mint, k: 0, amount: a.deposit }));
  if (a.openSession) instructions.push(a.openSession);
  return [{ layer: "l1", label: "Join the circle", instructions }];
}

/** First-time guarantees are separate wallet transactions. An existing
 * receipt always requires opening the circle, even after a member left. */
export function guaranteeTargets(config: ChainConfig, view: CircleView, wallet: Address) {
  const c = view.committed;
  const mint = c.flags & chit.CONSTANTS.circleFlags.practice ? config.practiceMint : config.usdcMint;
  if (view.delegated || c.status !== chit.STATUS.forming || view.receipt || c.mint !== mint || mint === ZERO_ADDRESS ||
    wallet === ZERO_ADDRESS || chit.seatOf(c, wallet) !== -1) return [];
  return c.seat.slice(0, c.seatsMax).flatMap((s, seat) =>
    s.status === chit.SEAT_STATUS.active && s.member !== ZERO_ADDRESS && s.guarantor === ZERO_ADDRESS
      ? [{ seat, member: s.member }] : []);
}

export async function firstGuaranteeStep(config: ChainConfig, view: CircleView, wallet: Address,
  a: { seat: number; member: Address; amount: bigint }): Promise<Step> {
  if (a.amount <= 0n || a.amount > chit.U64_MAX - view.committed.guaranteed)
    throw Error("Choose a positive guarantee within the circle’s token limit.");
  if (!guaranteeTargets(config, view, wallet).some(t => t.seat === a.seat && t.member === a.member))
    throw Error("This member is no longer available to guarantee. Check the invitation again.");
  const ix = await chit.guarantee(config.program, { guarantor: wallet, circle: view.address, mint: view.committed.mint,
    seat: a.seat, amount: a.amount, firstFor: a.member });
  return { layer: "l1", label: "Confirm guarantee", instructions: [ix] };
}

/** Top up: a mainnet deposit, then a credit in the rollup (which needs no signature of the member). */
export async function topUpSteps(config: ChainConfig, view: CircleView, a: { wallet: Address; mint: Address; k: number; amount: bigint; openSession: Instruction | null }): Promise<Step[]> {
  const instructions = [await chit.deposit(config.program, { wallet: a.wallet, circle: view.address, mint: a.mint, k: a.k, amount: a.amount })];
  if (a.openSession) instructions.push(a.openSession);
  const steps: Step[] = [{ layer: "l1", label: "Deposit", instructions }];
  if (view.circle.status === chit.STATUS.active) steps.push({ layer: "rollup", label: "Credit the deposit", instructions: [await chit.credit(config.program, { circle: view.address, wallet: a.wallet })] });
  return steps;
}

/** Pay this round's contribution by hand (when the automatic debit found the balance short). */
export async function payDueSteps(config: ChainConfig, view: CircleView, who: Actor, k: number, maxAmount: bigint): Promise<Step[]> {
  return [{ layer: "rollup", label: "Pay this round", instructions: [await chit.payDue(config.program, { actor: who, circle: view.address, sealNonce: view.circle.sealNonce, refNonce: view.refNonce, k, maxAmount })] }];
}

/**
 * Place a bid. A Tee circle stores the discount in the sealed book. A
 * commit and reveal circle stores its commitment: keep `pending` (it
 * holds the salt) and send `revealSteps` in the last quarter of the window.
 */
/** A bid, and the copy of it the phone keeps (store it before sending: it cannot be read back). */
export async function bidSteps(config: ChainConfig, view: CircleView, who: Actor, seat: number, discountBps: number, salt: Uint8Array, sha256?: chit.Sha256): Promise<{ steps: Step[]; pending: PendingBid }> {
  if (view.circle.sealing === chit.SEALING.tee) {
    const bid = await chit.placeBidPlain(config.program, { actor: who, circle: view.address, sealNonce: view.circle.sealNonce, seat, discountBps }, view.delegated ? config.validator : null);
    return { steps: [{ layer: "rollup", label: "Place the bid", instructions: [bid] }], pending: { round: view.circle.round, seat, discountBps, salt: null } };
  }
  const commit = await chit.commitment(discountBps, salt, seat, sha256);
  const bid = await chit.placeBid(config.program, { actor: who, circle: view.address, sealNonce: view.circle.sealNonce, seat, commit }, view.delegated ? config.validator : null);
  return { steps: [{ layer: "rollup", label: "Commit the bid", instructions: [bid] }], pending: { round: view.circle.round, seat, discountBps, salt: chit.toHex(salt) } };
}

export async function revealSteps(config: ChainConfig, view: CircleView, who: Actor, pending: PendingBid): Promise<Step[]> {
  if (pending.salt === null) throw new Error("a plain bid has nothing to reveal");
  const reveal = await chit.revealBid(config.program, { actor: who, circle: view.address, sealNonce: view.circle.sealNonce, seat: pending.seat, discountBps: pending.discountBps, salt: chit.fromHex(pending.salt) }, view.delegated ? config.validator : null);
  return [{ layer: "rollup", label: "Reveal the bid", instructions: [reveal] }];
}

/**
 * Withdraw: the rollup releases the amount and commits with an action that
 * pays on mainnet. If that action is dropped, `payStep` does the same and
 * anyone may send it.
 */
export async function withdrawSteps(config: ChainConfig, view: CircleView, who: Actor, mint: Address, k: number, amount: bigint): Promise<Step[]> {
  const request = await chit.requestWithdrawal(config.program, { actor: who, circle: view.address, mint, k, amount }, view.delegated ? config.validator : null);
  return [{ layer: "rollup", label: "Withdraw", instructions: [request] }];
}

export async function payStep(config: ChainConfig, circle: Address, wallet: Address, mint: Address, k: number): Promise<Step> {
  return { layer: "l1", label: "Collect the payout", instructions: [await chit.pay(config.program, { circle, wallet, mint, k })] };
}

/** True when rollup steps go to a rollup, signed by the session key; in local mode they are mainnet steps for the wallet. */
const inRollup = (config: ChainConfig) => config.validator !== null && config.validator !== ZERO_ADDRESS;

/**
 * What a circle needs before its first round; anyone may send these.
 * `payer` is the wallet, which signs the mainnet steps; `rollupSigner` the
 * key that signs rollup steps (`run` signs them with the session key
 * alone), which pays nothing there.
 */
export async function startSteps(config: ChainConfig, view: CircleView, payer: Address, seed: Uint8Array, rollupSigner: Address = payer): Promise<Step[]> {
  const { status } = view.committed;
  if (status === chit.STATUS.forming) return [{ layer: "l1", label: "Draw the order", instructions: [await chit.start(config.program, { payer, circle: view.address, seed }, config.validator)] }];
  if (status === chit.STATUS.drawn) return [{ layer: "l1", label: "Start the circle", instructions: [computeUnitLimit(400_000), await chit.activate(config.program, { payer, circle: view.address }, config.validator)] }];
  // At a fresh nonce each time: one someone funded is refused (AddressTaken), and pressing again sends another.
  const sealer = inRollup(config) ? rollupSigner : payer;
  if (status === chit.STATUS.active && !view.live) return [{ layer: "rollup", label: "Open the circle's accounts", instructions: [await chit.seal(config.program, { payer: sealer, circle: view.address, sealing: view.committed.sealing, nonce: newNonce(), sealed: view.circle.sealNonce }, config.validator)] }];
  return [];
}

/** Who signs in the rollup for `owner`: the session key while it is usable, else the owner (which then needs the wallet). */
export const rollupActor = (owner: Address, session: SessionKey | null, now: number): Actor => actor(owner, session, now);

/**
 * Rollup steps for `owner`, with the session `ensureSession` gave: `run`
 * signs rollup steps with the session key alone, so an actor that fell back
 * to the owner (the stored key ran out) could never land. When `ensured`
 * carries a new key, a mainnet step that opens it goes first, for the
 * wallet to approve; send the steps with that session (`app.act`).
 */
export async function withSession(owner: Address, ensured: { session: SessionKey; open: Instruction | null }, now: number, build: (who: Actor) => Promise<Step[]>): Promise<Step[]> {
  const renew: Step[] = ensured.open ? [{ layer: "l1", label: "Renew the session key", instructions: [ensured.open] }] : [];
  return [...renew, ...(await build(rollupActor(owner, ensured.session, now)))];
}

export interface Signers {
  /** The phone wallet: mainnet, signed and sent by the wallet. */
  wallet: PhoneWallet;
  /** The session key: the rollup. */
  session: SigningWallet;
}

/** Sends the steps in order; a failure stops the rest and says why in the program's words. */
export async function run(rpcs: Rpcs, config: ChainConfig, signers: Signers, steps: Step[], onStep?: (step: Step, index: number) => void): Promise<Executed[]> {
  const done: Executed[] = [];
  for (const [index, step] of steps.entries()) {
    onStep?.(step, index);
    const rollup = step.layer === "rollup" && inRollup(config);
    const options = { chain: config.cluster, explain: chit.explain };
    done.push(await (rollup ? execute(rpcs.rollup, signers.session, step.instructions, options) : sendWithWallet(rpcs.l1, sender(signers.wallet), step.instructions, { ...options, signOnly: signers.wallet.signOnly })));
  }
  return done;
}

/** Manual recovery paths when an automated step is late. Never concatenate
 * base and rollup instructions, even when they share a local RPC. */
export type CircleAction = "leave" | "cancel" | "credit" | "tick" | "finish" | "record" | "closeReceipt" | "closeCircle";
export async function circleStep(config: ChainConfig, view: CircleView, wallet: Address, action: CircleAction): Promise<Step> {
  const { program } = config;
  const { circle: c, address: circle } = view;
  const validator = view.delegated ? config.validator : null;
  const base = (label: string, ix: Instruction): Step => ({ layer: "l1", label, instructions: [ix] });
  const rollup = (label: string, ix: Instruction): Step => ({ layer: "rollup", label, instructions: [ix] });
  switch (action) {
    case "leave":
      return base("Leave and refund", await chit.leave(program, { wallet, circle, mint: c.mint, altMint: c.altIndex === chit.CONSTANTS.noAlt ? undefined : c.altMint }));
    case "cancel":
      return base("Cancel the unfilled circle", await chit.cancel(program, { circle }));
    case "credit":
      return rollup("Credit the deposit", await chit.credit(program, { wallet, circle }));
    case "tick":
      return rollup("Advance the round", await chit.tick(program, { circle, sealNonce: c.sealNonce, refNonce: view.refNonce }, validator));
    case "finish":
      return rollup("Finish the circle", await chit.finish(program, { circle, sealNonce: c.sealNonce, crankNonce: c.crankNonce }, validator));
    case "record": {
      const seat = chit.seatOf(c, wallet);
      if (seat < 0) throw new Error("No seat to record for this wallet.");
      return base("Update your record", await chit.record(program, { circle, member: wallet, seat }));
    }
    case "closeCircle":
      if (view.delegated || c.organiser !== wallet || c.status < chit.STATUS.closed) throw Error("Only the organiser can close a finished circle on Solana.");
      return base("Reclaim circle rent", await chit.closeCircle(program, {
        organiser: wallet, circle, mint: c.mint, altMint: c.altIndex === chit.CONSTANTS.noAlt ? undefined : c.altMint, sealNonce: c.sealNonce,
      }));
    case "closeReceipt":
      return base("Reclaim receipt rent", await chit.closeReceipt(program, { circle, wallet }));
  }
}
