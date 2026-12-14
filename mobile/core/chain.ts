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
import { SESSION_SIZE, decodeSession, actor, computeUnitLimit, Data, DELEGATION_PROGRAM_ID, execute, fetchAccounts, instruction, newNonce, rs, sendWithWallet, TOKEN_PROGRAM_ID, transferInstruction, tryDecode, view as viewOf, w, ZERO_ADDRESS, type Actor, type Executed, type FetchedAccount, type SessionKey, type SigningWallet } from "rollup-kit-web";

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
  /**
   * The endpoint the phone wallet sends through, when it is not `l1`. A
   * wallet submits a transaction once, with the slot the app read the
   * blockhash at as its minimum, so `run` reads both there (`forWalletSend`).
   */
  wallet?: Rpc<SolanaRpcApi>;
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
 * created on another device. Recheck PDA and owner after the RPC filter.
 * Read at `confirmed`, as a send is: a grant opened a moment ago is there. */
async function owned(rpc: Rpcs["l1"], program: Address, wallet: Address, size: number, offset: number) {
  const rows = await rpc.getProgramAccounts(program, {
    encoding: "base64",
    commitment: "confirmed",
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

/** Accounts as Solana has them at `confirmed`, the commitment a send waits for; `null` where there is none. */
async function accountsNow(rpc: Rpcs["l1"], keys: readonly Address[]): Promise<(FetchedAccount | null)[]> {
  const out: (FetchedAccount | null)[] = [];
  for (let at = 0; at < keys.length; at += 100) {
    const { value } = await rpc.getMultipleAccounts(keys.slice(at, at + 100), { encoding: "base64", commitment: "confirmed" }).send();
    for (const account of value) out.push(account ? { data: new Uint8Array(getBase64Encoder().encode(account.data[0])), lamports: BigInt(account.lamports), owner: account.owner } : null);
  }
  return out;
}

/** An SPL token account of `mint` that `owner` holds: its atoms and whether it is frozen. `null` for anything else. */
function tokenAccount(account: FetchedAccount | null, mint: Address, owner: Address): { amount: bigint; frozen: boolean } | null {
  if (account?.owner !== TOKEN_PROGRAM_ID || account.data.length < 165) return null;
  const v = viewOf(account.data, 165);
  const state = v.u8(108);
  return state !== 0 && v.key(0) === mint && v.key(32) === owner ? { amount: v.u64(64), frozen: state === 2 } : null;
}

/** What `wallet` holds on Solana: lamports, and atoms of the test token. Zeros for a wallet that was never funded. */
export async function walletFunds(rpc: Rpcs["l1"], config: ChainConfig, wallet: Address): Promise<{ lamports: bigint; tokens: bigint }> {
  const [account, token] = await accountsNow(rpc, [wallet, await chit.ataPda(wallet, config.practiceMint)]);
  return { lamports: account?.lamports ?? 0n, tokens: tokenAccount(token, config.practiceMint, wallet)?.amount ?? 0n };
}

export type Layer = "l1" | "rollup";

/** One transaction: its layer decides who signs it. */
export interface Step {
  layer: Layer;
  label: string;
  instructions: Instruction[];
}

/**
 * The table: three seats (one person, two bots), two-minute rounds that
 * stay open the whole period, so a committed bid is revealed in the last
 * 30 s and a table takes about six minutes, in test tokens. The same
 * constants as `TABLE` in `services/chitd/src/host.rs`, which the service
 * creates its tables from and its bots recognise one by.
 */
export const TABLE = {
  unit: 0,
  seatsMax: 3,
  mode: chit.MODE.auction,
  sealing: chit.SEALING.commitReveal,
  altIndex: chit.CONSTANTS.noAlt,
  contributionUnits: 10_000_000n,
  stake: 5_000_000n,
  period: 120,
  window: 120,
  onTime: 60,
  maxDiscountBps: 3_000,
  lateBps: 500,
  holdbackBps: 2_000,
  holdbackNewBps: 5_000,
} as const;

/**
 * The table's terms for a circle created at `now` with this `id`, open to
 * members for `fillSeconds`. `practiceTerms(now, BigInt(now), fillSeconds)`
 * is the service's `table_terms(now, fill_seconds)`: a table it hosts waits
 * 30 days for a person, one a member hosts ten minutes for the bots.
 */
export function practiceTerms(now: number, id: bigint, fillSeconds = 600): chit.Terms {
  return { id, ...TABLE, fillDeadline: now + fillSeconds };
}

/** True for a circle on the table's terms, as the service's bots decide it (`is_table`): they join no other. */
export function isTable(circle: chit.Circle): boolean {
  return (circle.flags & chit.CONSTANTS.circleFlags.practice) !== 0 && circle.unit === TABLE.unit && circle.seatsMax === TABLE.seatsMax &&
    circle.contributionUnits === TABLE.contributionUnits && circle.stake === TABLE.stake && circle.period === BigInt(TABLE.period) &&
    circle.window === BigInt(TABLE.window) && circle.mode === TABLE.mode && circle.altIndex === TABLE.altIndex;
}

/**
 * Why `view` is not a table of `host` (the service key) that a member can
 * join now, or `null` when it is: on Solana and forming, organised by
 * `host`, on the table's terms in the test token, with a seat free.
 */
export function openTableProblem(config: ChainConfig, view: CircleView | null, host: Address, now: number): string | null {
  if (!view) return "No circle at this address.";
  const c = view.committed;
  if (c.organiser !== host) return "Chit's devnet service does not organise this circle.";
  if (!isTable(c) || c.mint !== config.practiceMint || c.mint === ZERO_ADDRESS) return "This circle is not on the open table's terms.";
  if (view.delegated || c.status !== chit.STATUS.forming) return "This table has already started.";
  if (c.seats >= c.seatsMax) return "This table is full.";
  if (now > Number(c.fillDeadline)) return "This table is no longer taking members.";
  return null;
}

/** Every round of a circle paid for up front, and a tenth more: a late round costs 5% on top. */
export const prepaidDeposit = (due: bigint, seatsMax: number): bigint => (due * BigInt(seatsMax) * 11n) / 10n;

/**
 * What a member deposits with `join`, given this round's contribution
 * `due`. A test-token circle is prepaid, so the one approval that joins
 * covers every round and what is unused returns at the end; any other
 * circle takes its first round.
 */
export const joinDeposit = (circle: Pick<chit.Circle, "flags" | "seatsMax">, due: bigint): bigint =>
  circle.flags & chit.CONSTANTS.circleFlags.practice ? prepaidDeposit(due, circle.seatsMax) : due;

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

/** Join with one mainnet transaction: the stake, the deposit (`joinDeposit`) and the session key. */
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

/**
 * `rpc` for a transaction the phone wallet sends itself: the blockhash, and
 * the slot the wallet must not send before, come from `walletRpc` (where the
 * wallet sends) at `confirmed`, so the hash is as young as that endpoint has
 * and the slot is one it has reached. Everything else, the wait for the
 * confirmation included, stays on `rpc`.
 */
export function forWalletSend(rpc: Rpcs["l1"], walletRpc: Rpcs["l1"]): Rpcs["l1"] {
  return new Proxy(rpc, { get: (target, name) => (name === "getLatestBlockhash" ? () => walletRpc.getLatestBlockhash({ commitment: "confirmed" }) : Reflect.get(target, name)) });
}

/**
 * True when the wallet signed and nothing reached the cluster: Mobile Wallet
 * Adapter's "not submitted" (-4), and "invalid payloads" (-2), which is what
 * Solana Mobile's Fake Wallet answers when its RPC refuses a transaction.
 */
export const notSubmitted = (error: unknown): boolean => [-4, -2].includes((error as { code?: unknown } | null)?.code as number);

/**
 * Sends the steps in order; a failure stops the rest and says why in the
 * program's words. A Solana step the wallet says it could not submit is
 * built again, with a new blockhash, and offered to the wallet once more.
 */
export async function run(rpcs: Rpcs, config: ChainConfig, signers: Signers, steps: Step[], onStep?: (step: Step, index: number) => void): Promise<Executed[]> {
  const done: Executed[] = [];
  const l1 = rpcs.wallet ? forWalletSend(rpcs.l1, rpcs.wallet) : rpcs.l1;
  for (const [index, step] of steps.entries()) {
    onStep?.(step, index);
    const rollup = step.layer === "rollup" && inRollup(config);
    const options = { chain: config.cluster, explain: chit.explain };
    const viaWallet = () => sendWithWallet(l1, sender(signers.wallet), step.instructions, { ...options, signOnly: signers.wallet.signOnly });
    done.push(
      await (rollup
        ? execute(rpcs.rollup, signers.session, step.instructions, options)
        : viaWallet().catch((error) => {
            if (!notSubmitted(error)) throw error;
            return viaWallet();
          })),
    );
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

/** Where a transaction can be looked up: Solana Explorer, pointed at the rollup's own RPC for a rollup one. */
export function explorerUrl(layer: Layer, signature: string, cluster: ChainConfig["cluster"], rollupRpcUrl: string): string {
  const base = `https://explorer.solana.com/tx/${signature}`;
  // Without its query: a private rollup's carries the login token.
  if (layer === "rollup") return `${base}?cluster=custom&customUrl=${encodeURIComponent(rollupRpcUrl.split("?")[0].replace(/\/+$/, ""))}`;
  return cluster === "solana:devnet" ? `${base}?cluster=devnet` : base;
}

/**
 * What the committed circle owes `receipt` in token `k`, in all: the
 * program's `owed` (`programs/chit/src/custody.rs`). `pay` sends this less
 * what the receipt was already paid.
 */
export function receiptOwed(circle: chit.Circle, receipt: chit.Receipt, k: 0 | 1): bigint {
  const { status: STATUS, seatStatus, receiptKind, maxSeats } = chit.CONSTANTS;
  if (receipt.seat >= maxSeats) return 0n;
  if (circle.status === STATUS.cancelled) return receipt.deposited[k];
  // Past `seatsMax` the program reads a seat nobody ever took.
  const seat = circle.seat[receipt.seat];
  if (receipt.kind === receiptKind.guarantor) {
    if (seat?.guarantor !== receipt.wallet) return receipt.deposited[k];
    return k === 0 && circle.status === STATUS.closed ? seat.guarantee : 0n;
  }
  if (!seat || seat.status === seatStatus.vacant || seat.member !== receipt.wallet) return 0n;
  const uncredited = circle.status === STATUS.closed && receipt.deposited[k] > seat.credited[k] ? receipt.deposited[k] - seat.credited[k] : 0n;
  const owed = seat.withdrawn[k] + uncredited;
  return owed > chit.U64_MAX ? chit.U64_MAX : owed;
}

/**
 * Whether `close_receipt` would take `receipt` now. `circle` is the copy
 * Solana has, or `null` once the circle account is gone (its vaults were
 * empty when it closed). "running": the circle is not over, so more can
 * still be owed. "unpaid": it is over and `pay` has not sent everything.
 */
export function receiptState(circle: chit.Circle | null, receipt: chit.Receipt): "settled" | "running" | "unpaid" {
  if (!circle) return "settled";
  const orphan = receipt.kind === chit.CONSTANTS.receiptKind.guarantor && receipt.seat < chit.CONSTANTS.maxSeats && circle.seat[receipt.seat]?.guarantor !== receipt.wallet;
  if (!orphan && circle.status !== chit.STATUS.closed && circle.status !== chit.STATUS.cancelled) return "running";
  return receiptOwed(circle, receipt, 0) > receipt.paid[0] || receiptOwed(circle, receipt, 1) > receipt.paid[1] ? "unpaid" : "settled";
}

/** Solana's fee for a transaction with one signature and no priority fee. */
export const SIGNATURE_FEE = 5_000n;
/** Receipts and session grants one "return funds" transaction can close and stay under Solana's 1,232 bytes. */
const RETURN_CLOSES_MAX = 10;

export interface ReturnFundsParts {
  wallet: Address;
  /** Takes the test tokens back, into its token account. */
  faucet: Address;
  /** Takes the SOL; the faucet unless given. */
  sweepTo?: Address;
  /** Circles whose receipt of the wallet is closed. */
  receipts: readonly Address[];
  /** Session keys whose grant is closed. */
  sessions: readonly Address[];
  /** Atoms in the wallet's test-token account; `null` when it has none. */
  tokens: bigint | null;
  /** What the last instruction sends: everything the wallet holds once the rents are back and the fee is paid. */
  lamports: bigint;
}

/**
 * The instructions of "Return test funds", in the order they must run:
 * close each receipt, close each session grant, send every test token to
 * the faucet's token account, close the wallet's own, and send every
 * lamport left to the faucet. It reads nothing and checks nothing:
 * `returnFundsStep` decides whether they may be sent and with what amounts.
 */
export async function returnFundsInstructions(config: ChainConfig, a: ReturnFundsParts): Promise<Instruction[]> {
  const instructions: Instruction[] = [];
  for (const circle of a.receipts) instructions.push(await chit.closeReceipt(config.program, { wallet: a.wallet, circle }));
  for (const key of a.sessions) instructions.push(await chit.closeSession(config.program, { owner: a.wallet, key }));
  if (a.tokens !== null) {
    const own = await chit.ataPda(a.wallet, config.practiceMint);
    // SPL Token `Transfer` (3), then `CloseAccount` (9): its rent comes back to the wallet and leaves with the rest.
    if (a.tokens > 0n) instructions.push(instruction(TOKEN_PROGRAM_ID, new Data(3).u64(a.tokens), [w(own), w(await chit.ataPda(a.faucet, config.practiceMint)), rs(a.wallet)]));
    instructions.push(instruction(TOKEN_PROGRAM_ID, new Data(9), [w(own), w(a.wallet), rs(a.wallet)]));
  }
  instructions.push(transferInstruction(a.wallet, a.sweepTo ?? a.faucet, a.lamports));
  return instructions;
}

export type ReturnFunds =
  | {
      step: Step;
      reason: null;
      /** Lamports the faucet (or `sweepTo`) receives: the wallet is left with none. */
      lamports: bigint;
      /** Test-token atoms the faucet receives. */
      tokens: bigint;
      /** Circles whose receipt the step closes. */
      receipts: Address[];
      /** Session keys whose grant the step closes. */
      sessions: Address[];
    }
  | { step: null; reason: string };

/**
 * "Return test funds": one Solana transaction that leaves the wallet with
 * nothing. It closes the wallet's receipts (those of `circles`, the ones
 * the phone remembers, and any other Solana finds), closes every session
 * grant, returns the test tokens and the SOL to the faucet
 * (`returnFundsInstructions`).
 *
 * It refuses, with the reason and no step, while a receipt of the wallet
 * is in a circle that is not over or has not been paid in full: `pay` only
 * pays the wallet's own token account, which this closes, and a circle's
 * vault cannot be closed while it holds a member's tokens. Every rent is
 * read from the account that holds it. Forget the stored session once the
 * step has landed (`forgetSession`).
 */
export async function returnFundsStep(rpc: Rpcs["l1"], config: ChainConfig, a: { wallet: Address; faucet: Address; circles: readonly Address[]; sweepTo?: Address; fee?: bigint }): Promise<ReturnFunds> {
  const refuse = (reason: string): ReturnFunds => ({ step: null, reason });
  const { program, practiceMint } = config;
  if (a.wallet === a.faucet || a.wallet === a.sweepTo) return refuse("This wallet is where the funds go back to.");
  const [found, grants] = await Promise.all([walletReceipts(rpc, program, a.wallet), walletGrants(rpc, program, a.wallet)]);
  const circles = [...new Set([...a.circles, ...found])];
  const receiptKeys = await Promise.all(circles.map((circle) => chit.receiptPda(program, circle, a.wallet)));
  const sessionKeys = await Promise.all(grants.map((grant) => chit.sessionPda(program, a.wallet, grant.key)));
  const [ownToken, faucetToken] = await Promise.all([chit.ataPda(a.wallet, practiceMint), chit.ataPda(a.faucet, practiceMint)]);
  // One read, so every balance is of the same moment.
  const accounts = await accountsNow(rpc, [a.wallet, ownToken, faucetToken, ...circles, ...receiptKeys, ...sessionKeys]);
  const [wallet, own, theirs] = accounts;
  const at = (group: number, index: number) => accounts[3 + group * circles.length + index];

  let lamports = wallet?.lamports ?? 0n;
  const receipts: Address[] = [];
  for (const [index, circle] of circles.entries()) {
    const held = at(1, index);
    const receipt = held?.owner === program ? tryDecode(held, chit.decodeReceipt) : null;
    if (!held || receipt?.wallet !== a.wallet || receipt.circle !== circle) continue;
    // As `close_receipt` reads it: no data, no circle; else the committed copy, delegated or not.
    const main = at(0, index);
    let state: chit.Circle | null = null;
    if (main && main.data.length > 0) {
      state = main.owner === program || main.owner === DELEGATION_PROGRAM_ID ? tryDecode(main, chit.decodeCircle) : null;
      if (!state) return refuse("One of your circles could not be read. Try again in a moment.");
    }
    const settled = receiptState(state, receipt);
    if (settled === "running") return refuse("A circle you are in has not finished. Return test funds once it is over.");
    if (settled === "unpaid") return refuse("A finished circle has not paid you yet. Return test funds once its payout has arrived.");
    receipts.push(circle);
    lamports += held.lamports;
  }
  const sessions: Address[] = [];
  for (const [index, grant] of grants.entries()) {
    const held = accounts[3 + 2 * circles.length + index];
    if (held?.owner !== program) continue;
    sessions.push(grant.key);
    lamports += held.lamports;
  }
  if (receipts.length + sessions.length > RETURN_CLOSES_MAX) return refuse("Too many receipts and session keys for one transaction. Reclaim some from their circle pages or revoke keys in Settings first.");

  const token = tokenAccount(own, practiceMint, a.wallet);
  if (token?.frozen) return refuse("Your test-token account is frozen.");
  if (token && token.amount > 0n && !tokenAccount(theirs, practiceMint, a.faucet)) return refuse("The faucet has no token account to take the test tokens back.");
  if (token && own) lamports += own.lamports;

  // The fee is taken before any rent comes back.
  const fee = a.fee ?? SIGNATURE_FEE;
  if ((wallet?.lamports ?? 0n) < fee) return refuse("This wallet holds too little SOL to pay the transaction fee.");
  lamports -= fee;
  const tokens = token?.amount ?? 0n;
  const instructions = await returnFundsInstructions(config, { wallet: a.wallet, faucet: a.faucet, sweepTo: a.sweepTo, receipts, sessions, tokens: token ? tokens : null, lamports });
  return { step: { layer: "l1", label: "Return test funds", instructions }, reason: null, lamports, tokens, receipts, sessions };
}

/** Most circles `listCircles` reads. */
export const LIST_MAX = 10;

/**
 * The circles on the cluster now, for a screen that lists them without a
 * wallet (the web): every account with a circle's size and tag that the
 * program owns, or the delegation program while a circle runs in the
 * rollup, each read with `readCircle`, which rechecks the address. At most
 * `LIST_MAX`, running circles first. An account that cannot be read as a
 * circle is left out. A listing that fails throws, and so does one where
 * no account at all could be read: an RPC that is down is not "no circles".
 */
export async function listCircles(rpcs: Rpcs, config: ChainConfig): Promise<CircleView[]> {
  const { size, disc } = chit.LAYOUTS.Circle;
  const keys = async (owner: Address) => {
    const rows = await rpcs.l1.getProgramAccounts(owner, {
      encoding: "base64",
      commitment: "confirmed",
      dataSlice: { offset: 0, length: 0 },
      filters: [{ dataSize: BigInt(size) }, { memcmp: { offset: 0n, bytes: btoa(disc) as never, encoding: "base64" } }],
    }).send();
    return rows.filter((row) => row.account.owner === owner).map((row) => row.pubkey);
  };
  const found = [...(await keys(DELEGATION_PROGRAM_ID)), ...(await keys(config.program))].slice(0, LIST_MAX);
  const views: CircleView[] = [];
  let failed: unknown = null;
  // One at a time: public RPCs limit bursts, and a list is at most ten circles.
  for (const key of found) {
    try {
      const view = await readCircle(rpcs, config, key, null);
      if (view) views.push(view);
    } catch (error) {
      failed = error;
    }
  }
  if (failed !== null && views.length === 0) throw failed;
  return views;
}
