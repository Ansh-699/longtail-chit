/**
 * Opcodes, limits and enums of the Chit program. `test/fixtures.test.ts`
 * compares both objects with what the Rust side writes, so a change in the
 * program that is not made here fails there.
 */
import { address } from "@solana/kit";

/** Hydra, the rollup's crank program (rollup-kit's). */
export { HYDRA_EPHEMERAL_PROGRAM_ID as HYDRA_PROGRAM_ID } from "rollup-kit-web";

/** First data byte of each instruction. */
export const OPCODES = {
  initConfig: 0,
  setConfig: 1,
  attest: 2,
  createCircle: 3,
  join: 4,
  guarantee: 5,
  leave: 6,
  start: 7,
  onDraw: 8,
  activate: 9,
  deposit: 10,
  openSession: 11,
  closeSession: 12,
  initRef: 13,
  postRef: 14,
  seal: 15,
  credit: 16,
  payDue: 17,
  placeBid: 18,
  revealBid: 19,
  tick: 20,
  requestWithdrawal: 21,
  finish: 22,
  pay: 23,
  record: 24,
  closeCircle: 25,
  cancel: 26,
  schedule: 27,
  closeReceipt: 28,
} as const;

export const CONSTANTS = {
  seeds: { config: "config", sponsor: "sponsor", record: "record", receipt: "receipt", vault: "vault", circle: "circle", book: "book", bids: "bids", ref: "ref", live: "live" },
  /** Seed of the one crank a circle schedules ("chit-tick-" padded with zeros), as hex; `schedule` puts its nonce in the last 8 bytes. */
  crankSeed: "636869742d7469636b2d30303030303030303030303030303030303030303030",
  maxSeats: 32,
  minSeats: 3,
  /** Token 0 is the circle's mint, token 1 its optional other token. */
  tokens: 2,
  noSeat: 255,
  noAlt: 255,
  pause: { circles: 1, deposits: 2, payouts: 4 },
  status: { forming: 0, drawn: 1, active: 2, closed: 3, cancelled: 4 },
  phase: { settled: 0, open: 1, done: 2 },
  mode: { auction: 0, lottery: 1 },
  sealing: { tee: 0, commitReveal: 1 },
  /** `unwound`: closed by `finish` after it stalled, before its last round. */
  circleFlags: { practice: 4, unwound: 8 },
  seatStatus: { vacant: 0, active: 1, defaulted: 2 },
  tier: { new: 0, established: 1 },
  seatFlags: { recorded: 1, forced: 2 },
  receiptKind: { member: 0, guarantor: 1 },
  refSlots: 16,
  /** Slots below this price units; the rest price the config's other tokens. */
  unitSlots: 14,
  refRefuse: 1,
  /** Seconds a reference value stays usable. */
  maxRefAge: 300,
  /** Prices carry 12 decimals. */
  priceScale: "1000000000000",
  bps: 10000,
  /** Session action bits. */
  action: { pay: 1, bid: 2, withdraw: 4, all: 7 },
  maxSessionSeconds: 2592000,
  maxDiscountBps: 4000,
  maxLateBps: 2000,
  minPeriod: 60,
  maxPeriod: 34560000,
  minWindow: 20,
  /** Lamports `create_circle` adds to the circle in rollup mode. */
  circlePrefund: "30000000",
  slotsPerSecond: 20,
  /** Seconds, at least, a circle's next step must be late before `finish` unwinds it (or a period, if longer). */
  minStall: 86400,
} as const;

export const { status: STATUS, phase: PHASE, mode: MODE, sealing: SEALING, seatStatus: SEAT_STATUS, tier: TIER, action: ACTION } = CONSTANTS;
export const PRICE_SCALE = BigInt(CONSTANTS.priceScale);
export const BPS = BigInt(CONSTANTS.bps);
export const U64_MAX = (1n << 64n) - 1n;

/** MagicBlock's VRF program and its default mainnet-layer queue, the only one `start` accepts. */
export const VRF_PROGRAM_ID = address("Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz");
export const VRF_QUEUE_ID = address("Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh");
/** The queue the vrf-oracle of MagicBlock's local validators serves: only a program built with `local-vrf` accepts it, for a local rollup. */
export const VRF_TEST_QUEUE_ID = address("GKE6d7iv8kCBrsxr78W3xVdjGLLLJnxsGiuzrsZCGEvb");
export const SLOT_HASHES_ID = address("SysvarS1otHashes111111111111111111111111111");
/** The private rollup's permission program. */
export const PERMISSION_PROGRAM_ID = address("ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1");
