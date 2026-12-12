/**
 * One builder per instruction, in the program's account order. Builders
 * that take `validator` append the rollup tails when it is set and nothing
 * in local mode. Every builder is checked byte for byte against an
 * instruction the program accepted in LiteSVM (`test/fixtures.test.ts`).
 */
import type { Address, Instruction } from "@solana/kit";
import {
  closeSessionInstruction,
  commitTail,
  Data,
  delegationTail,
  instruction,
  MAGIC_PROGRAM_ID,
  MAGIC_VAULT_ID,
  openSessionInstruction,
  programDataPda,
  r,
  rs,
  SYSTEM_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  w,
  ws,
  ZERO_ADDRESS,
  type Actor,
  type Int,
} from "rollup-kit-web";

import { CONSTANTS, HYDRA_PROGRAM_ID, OPCODES, PERMISSION_PROGRAM_ID, SLOT_HASHES_ID, VRF_PROGRAM_ID, VRF_QUEUE_ID } from "./constants.ts";
import { ataPda, bidsPda, bookPda, configPda, crankPda, livePda, permissionPda, programIdentityPda, receiptPda, recordPda, refPda, sponsorPda, vaultPda, circlePda } from "./pda.ts";

type Validator = Address | null | undefined;
const rollup = (validator: Validator): validator is Address => !!validator && validator !== ZERO_ADDRESS;
/** Where the open round's bids are: the rollup's ephemeral book at the circle's seal nonce, or the mainnet book in local mode. */
const bidsIn = (program: Address, circle: Address, sealNonce: Uint8Array, validator: Validator) => (rollup(validator) ? bidsPda(program, circle, sealNonce) : bookPda(program, circle));
const NO_NONCE = new Uint8Array(8);
const isNonce = (nonce: Uint8Array | undefined): nonce is Uint8Array => !!nonce && nonce.some((byte) => byte !== 0);
/** The session account slot: any account when the owner signs. */
const sessionOf = (actor: Actor) => r(actor.session ?? SYSTEM_PROGRAM_ID);

export interface Roles {
  reporter: Address;
  attester: Address;
  usdcMint: Address;
  /** `ZERO_ADDRESS` = none. */
  practiceMint: Address;
  altMints: [Address, Address];
}
const roles = (data: Data, a: Roles) => data.key(a.reporter).key(a.attester).key(a.usdcMint).key(a.practiceMint).key(a.altMints[0]).key(a.altMints[1]);

/**
 * 0. Mainnet, once, signed by the program's upgrade authority as `admin`
 * (the program checks its ProgramData account). `validator` unset or zero
 * initialises local mode.
 */
export async function initConfig(program: Address, a: Roles & { admin: Address; validator?: Validator }): Promise<Instruction> {
  const sponsor = await sponsorPda(program);
  const data = roles(new Data(OPCODES.initConfig).key(a.validator ?? ZERO_ADDRESS), a);
  const tail = rollup(a.validator) ? await delegationTail(sponsor, program) : [];
  return instruction(program, data, [ws(a.admin), w(await configPda(program)), w(sponsor), r(SYSTEM_PROGRAM_ID), r(await programDataPda(program)), ...tail]);
}

/** 1. Mainnet, the admin. `newAdmin` unset keeps the admin. */
export async function setConfig(program: Address, a: Roles & { admin: Address; newAdmin?: Address; pause: number }): Promise<Instruction> {
  const data = roles(new Data(OPCODES.setConfig).key(a.newAdmin ?? ZERO_ADDRESS), a).u8(a.pause);
  return instruction(program, data, [rs(a.admin), w(await configPda(program))]);
}

/** 2. Mainnet, the attester (who pays): records the wallet's Genesis Token. */
export async function attest(program: Address, a: { attester: Address; wallet: Address; sgtMint: Address }): Promise<Instruction> {
  const data = new Data(OPCODES.attest).key(a.wallet).key(a.sgtMint);
  return instruction(program, data, [ws(a.attester), r(await configPda(program)), w(await recordPda(program, a.wallet)), r(SYSTEM_PROGRAM_ID)]);
}

export interface Terms {
  id: Int;
  /** `Ref` slot of the unit. */
  unit: number;
  seatsMax: number;
  mode: number;
  sealing: number;
  /** Index into the config's other tokens; 255 = none. */
  altIndex: number;
  /** Contribution per round in millionths of the unit. */
  contributionUnits: Int;
  stake: Int;
  period: Int;
  window: Int;
  onTime: Int;
  fillDeadline: Int;
  maxDiscountBps: number;
  lateBps: number;
  holdbackBps: number;
  holdbackNewBps: number;
}

/** 3. Mainnet, the organiser. `altMint` is the config's other token when `terms.altIndex` names one. */
export async function createCircle(program: Address, a: { organiser: Address; terms: Terms; mint: Address; altMint?: Address }): Promise<Instruction> {
  const t = a.terms;
  const circle = await circlePda(program, a.organiser, t.id);
  const data = new Data(OPCODES.createCircle)
    .u64(t.id)
    .u16(t.unit)
    .u8(t.seatsMax)
    .u8(t.mode)
    .u8(t.sealing)
    .u8(t.altIndex)
    .u64(t.contributionUnits)
    .u64(t.stake)
    .i64(t.period)
    .i64(t.window)
    .i64(t.onTime)
    .i64(t.fillDeadline)
    .u16(t.maxDiscountBps)
    .u16(t.lateBps)
    .u16(t.holdbackBps)
    .u16(t.holdbackNewBps);
  const alt = t.altIndex !== CONSTANTS.noAlt && a.altMint ? [w(await vaultPda(program, circle, a.altMint)), r(a.altMint)] : [r(SYSTEM_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
  return instruction(program, data, [
    ws(a.organiser),
    r(await configPda(program)),
    w(circle),
    w(await bookPda(program, circle)),
    w(await vaultPda(program, circle, a.mint)),
    r(a.mint),
    ...alt,
    r(TOKEN_PROGRAM_ID),
    r(SYSTEM_PROGRAM_ID),
  ]);
}

/** 4. Mainnet, the wallet: takes a seat and moves the stake. */
export async function join(program: Address, a: { wallet: Address; circle: Address; mint: Address }): Promise<Instruction> {
  return instruction(program, new Data(OPCODES.join), [
    ws(a.wallet),
    r(await configPda(program)),
    w(a.circle),
    w(await receiptPda(program, a.circle, a.wallet)),
    r(await recordPda(program, a.wallet)),
    w(await ataPda(a.wallet, a.mint)),
    w(await vaultPda(program, a.circle, a.mint)),
    r(TOKEN_PROGRAM_ID),
    r(SYSTEM_PROGRAM_ID),
  ]);
}

/** 5. A non-member backs a seat during formation. Pass firstFor when
 * opening a guarantee to bind the occupant and reject duplicate funding.
 * The original seat-only form also allows adding to an existing guarantee. */
export async function guarantee(program: Address, a: { guarantor: Address; circle: Address; mint: Address; seat: number; amount: Int; firstFor?: Address }): Promise<Instruction> {
  const data = new Data(OPCODES.guarantee).u8(a.seat).u64(a.amount);
  if (a.firstFor !== undefined) data.key(a.firstFor);
  return instruction(program, data, [
    ws(a.guarantor),
    r(await configPda(program)),
    w(a.circle),
    w(await receiptPda(program, a.circle, a.guarantor)),
    w(await ataPda(a.guarantor, a.mint)),
    w(await vaultPda(program, a.circle, a.mint)),
    r(TOKEN_PROGRAM_ID),
    r(SYSTEM_PROGRAM_ID),
  ]);
}

/** 6. Mainnet, the wallet, while the circle forms: refunds everything and frees the seat. */
export async function leave(program: Address, a: { wallet: Address; circle: Address; mint: Address; altMint?: Address }): Promise<Instruction> {
  const alt = a.altMint ? [w(await ataPda(a.wallet, a.altMint)), w(await vaultPda(program, a.circle, a.altMint))] : [r(SYSTEM_PROGRAM_ID), r(SYSTEM_PROGRAM_ID)];
  return instruction(program, new Data(OPCODES.leave), [
    ws(a.wallet),
    w(a.circle),
    w(await receiptPda(program, a.circle, a.wallet)),
    w(await ataPda(a.wallet, a.mint)),
    w(await vaultPda(program, a.circle, a.mint)),
    ...alt,
    r(TOKEN_PROGRAM_ID),
  ]);
}

/**
 * 7. Mainnet, anyone, once the circle is full or past its fill deadline. In
 * rollup mode it asks the VRF program for the draw on MagicBlock's default
 * queue (the program refuses any other; `queue` is for a `local-vrf` build on
 * a local rollup, `VRF_TEST_QUEUE_ID`); in local mode `seed` is the draw
 * (tests only).
 */
export async function start(program: Address, a: { payer: Address; circle: Address; seed: Uint8Array; queue?: Address }, validator?: Validator): Promise<Instruction> {
  if (a.seed.length !== 32) throw new Error("the seed is 32 bytes");
  const vrf = rollup(validator) ? [r(await programIdentityPda(program)), w(a.queue ?? VRF_QUEUE_ID), r(SYSTEM_PROGRAM_ID), r(SLOT_HASHES_ID), r(VRF_PROGRAM_ID)] : [];
  return instruction(program, new Data(OPCODES.start).raw(a.seed), [ws(a.payer), r(await configPda(program)), w(a.circle), ...vrf]);
}

/** 9. Mainnet, anyone, after the draw: starts round one and delegates the circle (the book is never delegated). Send it with a 400,000 unit compute limit. */
export async function activate(program: Address, a: { payer: Address; circle: Address }, validator?: Validator): Promise<Instruction> {
  const tail = rollup(validator) ? await delegationTail(a.circle, program) : [];
  return instruction(program, new Data(OPCODES.activate), [ws(a.payer), r(await configPda(program)), w(a.circle), r(SYSTEM_PROGRAM_ID), ...tail]);
}

/** 10. Mainnet, the wallet: moves token `k` (0 or 1, of `mint`) into the circle's vault. */
export async function deposit(program: Address, a: { wallet: Address; circle: Address; mint: Address; k: number; amount: Int }): Promise<Instruction> {
  return instruction(program, new Data(OPCODES.deposit).u8(a.k).u64(a.amount), [
    rs(a.wallet),
    r(await configPda(program)),
    r(a.circle),
    w(await receiptPda(program, a.circle, a.wallet)),
    w(await ataPda(a.wallet, a.mint)),
    w(await vaultPda(program, a.circle, a.mint)),
    r(TOKEN_PROGRAM_ID),
  ]);
}

/** 11. Mainnet, the wallet: lets `key` pay, bid and ask for withdrawals in the rollup until `expiresAt`. */
export const openSession = (program: Address, a: { owner: Address; key: Address; expiresAt: Int; actions?: number }) =>
  openSessionInstruction(program, OPCODES.openSession, { ...a, actions: a.actions ?? CONSTANTS.action.all });

/** 12. Mainnet, the wallet: revokes the key. */
export const closeSession = (program: Address, a: { owner: Address; key: Address }) => closeSessionInstruction(program, OPCODES.closeSession, a);

/**
 * 13. Rollup, the reporter: creates `Ref` at `nonce` (fresh for every send;
 * another while it is refused with `AddressTaken`). `current` is the
 * sponsor's `refNonce` when it has one: a second `Ref` is made only once
 * the rollup lost that one.
 */
export async function initRef(program: Address, a: { reporter: Address; nonce: Uint8Array; current?: Uint8Array }): Promise<Instruction> {
  if (a.nonce.length !== 8) throw new Error("the nonce is 8 bytes");
  const current = isNonce(a.current) ? [r(await refPda(program, a.current))] : [];
  return instruction(program, new Data(OPCODES.initRef).raw(a.nonce), [
    ws(a.reporter),
    r(await configPda(program)),
    w(await sponsorPda(program)),
    w(await refPda(program, a.nonce)),
    r(SYSTEM_PROGRAM_ID),
    w(MAGIC_VAULT_ID),
    r(MAGIC_PROGRAM_ID),
    ...current,
  ]);
}

/** 14. Rollup, the reporter: posts one reference value at 12 decimals into `Ref` at the sponsor's `refNonce`. */
export async function postRef(program: Address, a: { reporter: Address; refNonce: Uint8Array; slot: number; value: Int; confidence: Int; publishTime: Int; flags: number }): Promise<Instruction> {
  const data = new Data(OPCODES.postRef).u8(a.slot).i64(a.value).u64(a.confidence).i64(a.publishTime).u8(a.flags);
  return instruction(program, data, [rs(a.reporter), r(await configPda(program)), r(await sponsorPda(program)), w(await refPda(program, a.refNonce))]);
}

/**
 * 15. Rollup, anyone: creates `Live`, the book of bids (both ephemeral)
 * and, in a Tee circle, the book's private permission, all at `nonce`
 * (`newNonce()`, fresh for every send: send again with another while it is
 * refused with `AddressTaken`, rollup-kit's `withFreshNonce`). `sealed` is
 * the circle's `sealNonce` when it has one: `seal` then runs only if what
 * was made at it is gone. `sealing` is the circle's: the permission is
 * writable only in a Tee circle, which creates it. The rollup refuses a
 * transaction that lists a non-delegated account writable and leaves it as
 * it was (`InvalidWritableAccount`, a local rollup, 10 Dec 2026). In local
 * mode it creates `Live` only, once.
 */
export async function seal(program: Address, a: { payer: Address; circle: Address; sealing: number; nonce: Uint8Array; sealed?: Uint8Array }, validator?: Validator): Promise<Instruction> {
  if (a.nonce.length !== 8) throw new Error("the nonce is 8 bytes");
  const book = await bidsIn(program, a.circle, a.nonce, validator);
  const permission = await permissionPda(book);
  const before = [];
  if (rollup(validator) && isNonce(a.sealed)) {
    const old = await bidsPda(program, a.circle, a.sealed);
    before.push(r(old), r(await livePda(program, a.circle, a.sealed)), r(await permissionPda(old)));
  }
  return instruction(program, new Data(OPCODES.seal).raw(a.nonce), [
    ws(a.payer),
    r(await configPda(program)),
    w(a.circle),
    w(book),
    w(await livePda(program, a.circle, a.nonce)),
    r(SYSTEM_PROGRAM_ID),
    w(MAGIC_VAULT_ID),
    r(MAGIC_PROGRAM_ID),
    a.sealing === CONSTANTS.sealing.tee ? w(permission) : r(permission),
    r(PERMISSION_PROGRAM_ID),
    ...before,
  ]);
}

/** 16. Rollup, anyone: copies the wallet's new deposits into its seat. */
export async function credit(program: Address, a: { circle: Address; wallet: Address }): Promise<Instruction> {
  return instruction(program, new Data(OPCODES.credit), [w(a.circle), r(await receiptPda(program, a.circle, a.wallet))]);
}

/** 17. Rollup, the member or a session: pays this round's contribution from the seat's balance in token `k`. */
export async function payDue(program: Address, a: { actor: Actor; circle: Address; sealNonce: Uint8Array; refNonce: Uint8Array; k: number; maxAmount: Int }): Promise<Instruction> {
  return instruction(program, new Data(OPCODES.payDue).u8(a.k).u64(a.maxAmount), [
    rs(a.actor.signer),
    w(a.circle),
    r(await receiptPda(program, a.circle, a.actor.owner)),
    r(await livePda(program, a.circle, a.sealNonce)),
    r(await sponsorPda(program)),
    r(await refPda(program, a.refNonce)),
    sessionOf(a.actor),
  ]);
}

async function bidAccounts(program: Address, actor: Actor, circle: Address, sealNonce: Uint8Array, validator: Validator) {
  return [rs(actor.signer), r(circle), w(await bidsIn(program, circle, sealNonce, validator)), sessionOf(actor), r(await configPda(program))];
}

/** 18. Rollup, commit and reveal circles: stores the commitment of a bid (`commitment` in `math.ts`). */
export async function placeBid(program: Address, a: { actor: Actor; circle: Address; sealNonce: Uint8Array; seat: number; commit: Uint8Array }, validator?: Validator): Promise<Instruction> {
  if (a.commit.length !== 32) throw new Error("the commitment is 32 bytes");
  return instruction(program, new Data(OPCODES.placeBid).u8(a.seat).raw(a.commit), await bidAccounts(program, a.actor, a.circle, a.sealNonce, validator));
}

/** 18. Rollup, Tee circles: stores a plain discount in the sealed book. */
export async function placeBidPlain(program: Address, a: { actor: Actor; circle: Address; sealNonce: Uint8Array; seat: number; discountBps: number }, validator?: Validator): Promise<Instruction> {
  const permission = rollup(validator) ? [r(await permissionPda(await bidsPda(program, a.circle, a.sealNonce)))] : [];
  return instruction(program, new Data(OPCODES.placeBid).u8(a.seat).u16(a.discountBps), [...(await bidAccounts(program, a.actor, a.circle, a.sealNonce, validator)), ...permission]);
}

/** 19. Rollup, commit and reveal circles, in the last quarter of the window. */
export async function revealBid(program: Address, a: { actor: Actor; circle: Address; sealNonce: Uint8Array; seat: number; discountBps: number; salt: Uint8Array }, validator?: Validator): Promise<Instruction> {
  if (a.salt.length !== 32) throw new Error("the salt is 32 bytes");
  return instruction(program, new Data(OPCODES.revealBid).u8(a.seat).u16(a.discountBps).raw(a.salt), await bidAccounts(program, a.actor, a.circle, a.sealNonce, validator));
}

/** 20. Rollup, no signer: opens the round when it is time, settles it when its window is over. */
export async function tick(program: Address, a: { circle: Address; sealNonce: Uint8Array; refNonce: Uint8Array }, validator?: Validator): Promise<Instruction> {
  return instruction(program, new Data(OPCODES.tick), [
    w(a.circle),
    w(await bidsIn(program, a.circle, a.sealNonce, validator)),
    r(await configPda(program)),
    r(await sponsorPda(program)),
    r(await refPda(program, a.refNonce)),
    w(await livePda(program, a.circle, a.sealNonce)),
    ...(await commitTail(validator)),
  ]);
}

/** 21. Rollup, the member or a session: releases `amount` of token `k`; mainnet pays the owner's own token account. */
export async function requestWithdrawal(program: Address, a: { actor: Actor; circle: Address; mint: Address; k: number; amount: Int }, validator?: Validator): Promise<Instruction> {
  return instruction(program, new Data(OPCODES.requestWithdrawal).u8(a.k).u64(a.amount), [
    rs(a.actor.signer),
    w(a.circle),
    r(await receiptPda(program, a.circle, a.actor.owner)),
    r(await configPda(program)),
    sessionOf(a.actor),
    r(await vaultPda(program, a.circle, a.mint)),
    r(await ataPda(a.actor.owner, a.mint)),
    ...(await commitTail(validator)),
  ]);
}

/**
 * 22. Rollup, anyone, after the last round, or once the circle has stalled
 * (its next step a period late, and at least `minStall` seconds), which
 * unwinds it: closes the ledger, cancels the circle's crank (`crankNonce`,
 * when it has one: its rent comes back to the circle) and returns the
 * circle to mainnet. A rollup circle never sealed has no book.
 */
export async function finish(program: Address, a: { circle: Address; sealNonce: Uint8Array; crankNonce?: Uint8Array }, validator?: Validator): Promise<Instruction> {
  const book = rollup(validator) && !isNonce(a.sealNonce) ? r(SYSTEM_PROGRAM_ID) : w(await bidsIn(program, a.circle, a.sealNonce, validator));
  const crank = rollup(validator) && isNonce(a.crankNonce) ? [w(await crankPda(a.circle, a.crankNonce)), w(MAGIC_VAULT_ID), r(HYDRA_PROGRAM_ID)] : [];
  return instruction(program, new Data(OPCODES.finish), [w(a.circle), book, r(await configPda(program)), ...(await commitTail(validator)), ...crank]);
}

/** 23. Mainnet, anyone: pays what the committed circle owes `wallet` in token `k`. Safe to send again. */
export async function pay(program: Address, a: { circle: Address; wallet: Address; mint: Address; k: number }): Promise<Instruction> {
  return instruction(program, new Data(OPCODES.pay).u8(a.k), [
    r(await configPda(program)),
    r(a.circle),
    w(await receiptPda(program, a.circle, a.wallet)),
    w(await vaultPda(program, a.circle, a.mint)),
    w(await ataPda(a.wallet, a.mint)),
    r(TOKEN_PROGRAM_ID),
  ]);
}

/** 24. Mainnet, anyone, once the circle is closed: folds a seat into its member's record. */
export async function record(program: Address, a: { circle: Address; seat: number; member: Address }): Promise<Instruction> {
  return instruction(program, new Data(OPCODES.record).u8(a.seat), [w(a.circle), w(await recordPda(program, a.member))]);
}

/** 25. Mainnet, the organiser: returns the rent of a closed or cancelled circle. */
export async function closeCircle(program: Address, a: { organiser: Address; circle: Address; mint: Address; altMint?: Address; sealNonce?: Uint8Array }): Promise<Instruction> {
  return instruction(program, new Data(OPCODES.closeCircle), [
    ws(a.organiser),
    w(a.circle),
    w(await bookPda(program, a.circle)),
    w(await vaultPda(program, a.circle, a.mint)),
    a.altMint ? w(await vaultPda(program, a.circle, a.altMint)) : r(SYSTEM_PROGRAM_ID),
    w(await livePda(program, a.circle, a.sealNonce ?? NO_NONCE)),
    r(TOKEN_PROGRAM_ID),
  ]);
}

/** 26. Mainnet, anyone: a circle past its fill deadline with fewer than three seats. */
export const cancel = async (program: Address, a: { circle: Address }): Promise<Instruction> => instruction(program, new Data(OPCODES.cancel), [w(a.circle)]);

/**
 * 27. Rollup mode only, anyone: creates the crank that ticks the circle, its
 * seed ending with `nonce` (fresh for every send; another while it is
 * refused with `AddressTaken`). `current` is the circle's `crankNonce` when
 * it has one: another crank is made only once that one is gone.
 */
export async function schedule(program: Address, a: { circle: Address; sealNonce: Uint8Array; refNonce: Uint8Array; nonce: Uint8Array; current?: Uint8Array }): Promise<Instruction> {
  if (a.nonce.length !== 8) throw new Error("the nonce is 8 bytes");
  const current = isNonce(a.current) ? [r(await crankPda(a.circle, a.current))] : [];
  return instruction(program, new Data(OPCODES.schedule).raw(a.nonce), [
    w(a.circle),
    r(await bidsPda(program, a.circle, a.sealNonce)),
    r(await configPda(program)),
    r(await sponsorPda(program)),
    r(await refPda(program, a.refNonce)),
    r(await livePda(program, a.circle, a.sealNonce)),
    w(await crankPda(a.circle, a.nonce)),
    w(MAGIC_VAULT_ID),
    r(MAGIC_PROGRAM_ID),
    r(HYDRA_PROGRAM_ID),
    ...current,
  ]);
}

/** 28. Mainnet, the wallet: returns a receipt's rent once nothing more can be owed on it. */
export async function closeReceipt(program: Address, a: { wallet: Address; circle: Address }): Promise<Instruction> {
  return instruction(program, new Data(OPCODES.closeReceipt), [ws(a.wallet), r(a.circle), w(await receiptPda(program, a.circle, a.wallet))]);
}
