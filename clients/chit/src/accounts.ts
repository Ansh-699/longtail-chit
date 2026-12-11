/**
 * Decoders for the program's accounts. `LAYOUTS` holds the size and field
 * offsets of each `repr(C)` struct; the fixture test compares it with the
 * offsets the Rust compiler reports.
 */
import type { Address } from "@solana/kit";
import { decodeSlot, view, type View } from "rollup-kit-web";

import { CONSTANTS } from "./constants.ts";

export const LAYOUTS = {
  Config: { size: 272, disc: "CHITCONF", fields: { pause: 10, admin: 16, reporter: 48, attester: 80, validator: 112, usdc_mint: 144, practice_mint: 176, alt_mints: 208 } },
  Record: { size: 96, disc: "CHITRECD", fields: { circles_done: 12, rounds_on_time: 16, rounds_late: 20, covered: 24, defaults: 28, wallet: 32, sgt_mint: 64 } },
  Receipt: { size: 112, disc: "CHITRCPT", fields: { kind: 10, seat: 11, circle: 16, wallet: 48, deposited: 80, paid: 96 } },
  Circle: {
    size: 6000,
    disc: "CHITCIRC",
    fields: {
      status: 10,
      phase: 11,
      mode: 12,
      sealing: 13,
      seats: 14,
      seats_max: 15,
      round: 16,
      rounds: 17,
      last_winner: 18,
      flags: 19,
      vault_bumps: 20,
      unit: 22,
      max_discount_bps: 24,
      late_bps: 26,
      holdback_bps: 28,
      holdback_new_bps: 30,
      last_discount_bps: 32,
      alt_index: 34,
      order: 40,
      organiser: 72,
      mint: 104,
      alt_mint: 136,
      id: 168,
      contribution_units: 176,
      stake: 184,
      guaranteed: 192,
      period: 200,
      window: 208,
      on_time: 216,
      start_at: 224,
      round_open_at: 232,
      fill_deadline: 240,
      pot: 248,
      carry: 264,
      discounts: 280,
      seal_nonce: 344,
      crank_nonce: 352,
      seat: 368,
    },
  },
  Seat: {
    size: 176,
    disc: "",
    fields: { member: 0, guarantor: 32, bal: 64, credited: 80, withdrawn: 96, held: 112, release: 128, stake: 144, guarantee: 152, paid_total: 160, won: 168, paid_round: 169, status: 170, tier: 171, on_time: 172, late: 173, covered: 174, flags: 175 },
  },
  Sponsor: { size: 24, disc: "CHITSPON", fields: { ref_nonce: 16 } },
  Book: { size: 1600, disc: "CHITBOOK", fields: { round: 10, count: 11, circle: 16, entries: 64 } },
  Entry: { size: 48, disc: "", fields: { value: 0, at: 8, commit: 16 } },
  Ref: { size: 1040, disc: "CHITREF_", fields: { slots: 16 } },
  RefSlot: { size: 64, disc: "", fields: { px: 0, flags: 32 } },
  Live: { size: 64, disc: "CHITLIVE", fields: { round: 10, circle: 16, due: 48, alt_px: 56 } },
} as const;

/** One amount per token: `[token 0, the other token]`. */
export type Pair = [bigint, bigint];
const pair = (v: View, o: number): Pair => [v.u64(o), v.u64(o + 8)];
const bytesAt = (v: View, o: number, n: number) => Array.from(v.slice(o, n));

/** Roles, mints and pause bits (mainnet). `validator` all zeros means local mode. */
export function decodeConfig(bytes: Uint8Array) {
  const { size, disc, fields: f } = LAYOUTS.Config;
  const v = view(bytes, size, disc);
  return {
    pause: v.u8(f.pause),
    admin: v.key(f.admin),
    reporter: v.key(f.reporter),
    attester: v.key(f.attester),
    validator: v.key(f.validator),
    usdcMint: v.key(f.usdc_mint),
    practiceMint: v.key(f.practice_mint),
    altMints: [v.key(f.alt_mints), v.key(f.alt_mints + 32)] as [Address, Address],
  };
}
export type Config = ReturnType<typeof decodeConfig>;

/** Pays `Ref`'s rent in the rollup and keeps the nonce `Ref` is at (`refPda`); zeros before `init_ref`. */
export function decodeSponsor(bytes: Uint8Array) {
  const { size, disc, fields: f } = LAYOUTS.Sponsor;
  return { refNonce: view(bytes, size, disc).slice(f.ref_nonce, 8) };
}
export type Sponsor = ReturnType<typeof decodeSponsor>;

/** A wallet's repayment record across circles (mainnet). */
export function decodeRecord(bytes: Uint8Array) {
  const { size, disc, fields: f } = LAYOUTS.Record;
  const v = view(bytes, size, disc);
  return {
    circlesDone: v.u32(f.circles_done),
    roundsOnTime: v.u32(f.rounds_on_time),
    roundsLate: v.u32(f.rounds_late),
    covered: v.u32(f.covered),
    defaults: v.u32(f.defaults),
    wallet: v.key(f.wallet),
    sgtMint: v.key(f.sgt_mint),
  };
}
export type Record_ = ReturnType<typeof decodeRecord>;

/** What one wallet moved into and out of one circle's vaults (mainnet). */
export function decodeReceipt(bytes: Uint8Array) {
  const { size, disc, fields: f } = LAYOUTS.Receipt;
  const v = view(bytes, size, disc);
  return { kind: v.u8(f.kind), seat: v.u8(f.seat), circle: v.key(f.circle), wallet: v.key(f.wallet), deposited: pair(v, f.deposited), paid: pair(v, f.paid) };
}
export type Receipt = ReturnType<typeof decodeReceipt>;

function decodeSeat(v: View, at: number) {
  const f = LAYOUTS.Seat.fields;
  return {
    member: v.key(at + f.member),
    guarantor: v.key(at + f.guarantor),
    /** Free balance. */
    bal: pair(v, at + f.bal),
    credited: pair(v, at + f.credited),
    /** Total released to the wallet; mainnet pays it. */
    withdrawn: pair(v, at + f.withdrawn),
    /** The part of a won payout still held back. */
    held: pair(v, at + f.held),
    release: pair(v, at + f.release),
    stake: v.u64(at + f.stake),
    guarantee: v.u64(at + f.guarantee),
    paidTotal: v.u64(at + f.paid_total),
    /** The round this seat won; 0 = not yet. */
    won: v.u8(at + f.won),
    /** The last round this seat's contribution is paid for. */
    paidRound: v.u8(at + f.paid_round),
    status: v.u8(at + f.status),
    tier: v.u8(at + f.tier),
    onTime: v.u8(at + f.on_time),
    late: v.u8(at + f.late),
    covered: v.u8(at + f.covered),
    flags: v.u8(at + f.flags),
  };
}
export type Seat = ReturnType<typeof decodeSeat>;

/** A circle: its terms, its round, its pot and the first `seatsMax` seats. */
export function decodeCircle(bytes: Uint8Array) {
  const { size, disc, fields: f } = LAYOUTS.Circle;
  const v = view(bytes, size, disc);
  const seatsMax = v.u8(f.seats_max);
  return {
    status: v.u8(f.status),
    phase: v.u8(f.phase),
    mode: v.u8(f.mode),
    sealing: v.u8(f.sealing),
    seats: v.u8(f.seats),
    seatsMax,
    /** The current round, from 1. */
    round: v.u8(f.round),
    rounds: v.u8(f.rounds),
    lastWinner: v.u8(f.last_winner),
    flags: v.u8(f.flags),
    vaultBumps: bytesAt(v, f.vault_bumps, 2),
    /** `Ref` slot of the unit contributions are denominated in. */
    unit: v.u16(f.unit),
    maxDiscountBps: v.u16(f.max_discount_bps),
    lateBps: v.u16(f.late_bps),
    holdbackBps: v.u16(f.holdback_bps),
    holdbackNewBps: v.u16(f.holdback_new_bps),
    lastDiscountBps: v.u16(f.last_discount_bps),
    altIndex: v.u8(f.alt_index),
    /** Seat indices in drawn order; 255 past `rounds`. */
    order: bytesAt(v, f.order, CONSTANTS.maxSeats),
    organiser: v.key(f.organiser),
    mint: v.key(f.mint),
    altMint: v.key(f.alt_mint),
    id: v.u64(f.id),
    /** Contribution per round in millionths of the unit. */
    contributionUnits: v.u64(f.contribution_units),
    stake: v.u64(f.stake),
    guaranteed: v.u64(f.guaranteed),
    period: v.i64(f.period),
    window: v.i64(f.window),
    onTime: v.i64(f.on_time),
    startAt: v.i64(f.start_at),
    roundOpenAt: v.i64(f.round_open_at),
    fillDeadline: v.i64(f.fill_deadline),
    pot: pair(v, f.pot),
    carry: pair(v, f.carry),
    /** The winning discount of each settled round. */
    discounts: Array.from({ length: CONSTANTS.maxSeats }, (_, i) => v.u16(f.discounts + 2 * i)),
    /** The nonce `seal` made `Live` and the book of bids at; zeros before. Every address of those two is derived from it. */
    sealNonce: v.slice(f.seal_nonce, 8),
    /** The nonce at the end of its crank's seed (`crankPda`); zeros before `schedule`. */
    crankNonce: v.slice(f.crank_nonce, 8),
    seat: Array.from({ length: seatsMax }, (_, i) => decodeSeat(v, f.seat + i * LAYOUTS.Seat.size)),
  };
}
export type Circle = ReturnType<typeof decodeCircle>;

/** The bids of the open round, by seat. Only readable where the book is not sealed. */
export function decodeBook(bytes: Uint8Array) {
  const { size, disc, fields: f } = LAYOUTS.Book;
  const v = view(bytes, size, disc);
  const e = LAYOUTS.Entry;
  return {
    round: v.u8(f.round),
    count: v.u8(f.count),
    circle: v.key(f.circle),
    entries: Array.from({ length: CONSTANTS.maxSeats }, (_, i) => {
      const at = f.entries + i * e.size;
      return { value: v.u64(at + e.fields.value), at: v.i64(at + e.fields.at), commit: v.slice(at + e.fields.commit, 32) };
    }),
  };
}
export type Book = ReturnType<typeof decodeBook>;

/** Reference values at 12 decimals (rollup only). */
export function decodeRef(bytes: Uint8Array) {
  const { size, disc, fields: f } = LAYOUTS.Ref;
  view(bytes, size, disc);
  const s = LAYOUTS.RefSlot;
  return {
    slots: Array.from({ length: CONSTANTS.refSlots }, (_, i) => {
      const at = f.slots + i * s.size;
      return { ...decodeSlot(bytes, at + s.fields.px), flags: bytes[at + s.fields.flags] };
    }),
  };
}
export type Ref = ReturnType<typeof decodeRef>;

/** The open round's contribution (rollup only). `due` 0 = no round open. */
export function decodeLive(bytes: Uint8Array) {
  const { size, disc, fields: f } = LAYOUTS.Live;
  const v = view(bytes, size, disc);
  return { round: v.u8(f.round), circle: v.key(f.circle), due: v.u64(f.due), altPx: v.u64(f.alt_px) };
}
export type Live = ReturnType<typeof decodeLive>;

/** The seat `wallet` sits in, or -1. */
export const seatOf = (circle: Circle, wallet: Address) => circle.seat.findIndex((seat) => seat.status !== CONSTANTS.seatStatus.vacant && seat.member === wallet);
