/**
 * What the screens show, derived from decoded accounts. Pure: no network,
 * no clock of its own, no React. Amounts are atoms of a 6-decimal token
 * unless a name says otherwise.
 */
import { isAddress, type Address } from "@solana/kit";
import { U64_MAX, CONSTANTS, dueAmount, PHASE, previewBid, SEAT_STATUS, seatOf, STATUS, type BidPreview, type Circle, type Live, type Receipt, type Record_, type Ref, type Seat } from "chit-client";

/** Units a circle can be denominated in, by `Ref` slot (the Worker's `/v1/units` list). */
export const UNITS = [
  { slot: 0, code: "USD", name: "US dollar", symbol: "$" },
  { slot: 1, code: "INR", name: "Indian rupee", symbol: "₹" },
  { slot: 2, code: "NGN", name: "Nigerian naira", symbol: "₦" },
  { slot: 3, code: "XAU-G", name: "Gram of gold", symbol: "g" },
  { slot: 4, code: "BTC", name: "Bitcoin", symbol: "₿" },
] as const;

export const unitOf = (slot: number) => UNITS.find((unit) => unit.slot === slot) ?? { slot, code: `#${slot}`, name: `Unit ${slot}`, symbol: "" };

/** Parse exactly as six-decimal atoms. Never round money typed by the user. */
export function parseAmount(text: string): bigint {
  const match = /^(\d{1,14})(?:\.(\d{0,6}))?$/.exec(text.trim());
  if (!match) return 0n;
  const atoms = BigInt(match[1] + (match[2] ?? "").padEnd(6, "0"));
  return atoms <= U64_MAX ? atoms : 0n;
}

/** Devnet test tokens are called test tokens, wherever an amount of them is shown. */
export const paymentUnit = (circle: Pick<Circle, "flags">) => circle.flags & CONSTANTS.circleFlags.practice ? "test tokens" : "USDC";

export const shortAddress = (address: string) => `${address.slice(0, 4)}…${address.slice(-4)}`;

/** How a seat's member is named: "You", a bot of the service's (`status.bots`) as a bot, anyone else by address. */
export const memberName = (member: Address, me: Address | null, bots: readonly Address[]): string =>
  member === me ? "You" : bots.includes(member) ? `Bot · ${shortAddress(member)}` : shortAddress(member);

/** Who organises a circle: the service key this build names, or an address. */
export const organiserName = (organiser: Address, host: string): string => (organiser === host ? "Hosted by Chit's devnet service" : `Organiser ${shortAddress(organiser)}`);

/** What a test-token circle does not do, said wherever one is offered. */
export const TEST_TABLE_NOTE = "No Seeker check and no repayment record";

/** A circle's size in a line: "3 seats · 2-minute rounds · 2 bots". */
export function tableLine(terms: { seatsMax: number; period: number | bigint }): string {
  const seconds = Number(terms.period);
  const rounds = seconds % 60 === 0 ? `${seconds / 60}-minute` : `${seconds}-second`;
  return `${terms.seatsMax} seats · ${rounds} rounds · ${terms.seatsMax - 1} bots`;
}

/** The faucet tops a wallet up when it holds less than a join costs: under 0.0034 SOL or under 60 test tokens. */
export const needsTestFunds = (funds: { lamports: bigint; tokens: bigint }): boolean => funds.lamports < 3_400_000n || funds.tokens < 60_000_000n;

/** Lamports as SOL, to the lamport: "0.005". */
export function sol(lamports: bigint): string {
  const rest = (lamports % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return `${lamports / 1_000_000_000n}${rest ? `.${rest}` : ""}`;
}

/** What a finished circle took from a member and gave back, from the receipt Solana holds: stake and deposits in, every payout out. */
export const finishedSummary = (receipt: Pick<Receipt, "deposited" | "paid">, token: string): string => `You paid ${units(receipt.deposited[0])} and received ${units(receipt.paid[0])} ${token}`;

/** Reveal attempts in one round: the first, and three more. */
export const REVEAL_TRIES = 4;
/** Seconds between two attempts. */
export const REVEAL_EVERY = 2;

/**
 * Whether the app should send `reveal_bid` now, by itself. Only inside the
 * reveal window (`roundActions(...).reveal`), only for the confirmed bid of
 * this round that has a salt and is not revealed yet, at most `REVEAL_TRIES`
 * times a round and `REVEAL_EVERY` seconds apart, and never while another
 * action is being sent.
 */
// ponytail: the window is timed by the phone's clock. A phone more than about six seconds ahead of the rollup uses up its tries before the window opens; read the rollup's Clock sysvar with the circle if that shows up.
export function shouldReveal(a: { reveal: boolean; bid: { round: number; salt: string | null; revealed?: boolean } | null; round: number; busy: boolean; tries: number; lastTryAt: number; now: number }): boolean {
  if (!a.reveal || a.busy || !a.bid || a.bid.salt === null || a.bid.round !== a.round || a.bid.revealed) return false;
  return a.tries < REVEAL_TRIES && a.now - a.lastTryAt >= REVEAL_EVERY;
}

/** Atoms of a 6-decimal token as "1,234.56". */
export function money(atoms: bigint): string {
  const negative = atoms < 0n;
  const cents = ((negative ? -atoms : atoms) + 5_000n) / 10_000n;
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${negative ? "-" : ""}${whole}.${(cents % 100n).toString().padStart(2, "0")}`;
}

/** Millionths of a unit as a short number: 5000000000 -> "5,000". */
export function units(millionths: bigint): string {
  const whole = millionths / 1_000_000n;
  const rest = (millionths % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${rest ? `.${rest}` : ""}`;
}

/** "2d 4h", "3h 12m", "45s", or "now". */
export function countdown(seconds: number): string {
  if (seconds <= 0) return "now";
  const [d, h, m] = [Math.floor(seconds / 86_400), Math.floor((seconds % 86_400) / 3_600), Math.floor((seconds % 3_600) / 60)];
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${seconds % 60}s`;
  return `${seconds}s`;
}

export type Stage = "forming" | "drawn" | "waiting" | "open" | "reveal" | "done" | "closed" | "cancelled";

/** When the current round opens, closes and (commit and reveal) starts taking reveals. Unix seconds. */
export function roundTimes(circle: Circle) {
  const opensAt = Number(circle.startAt) + (circle.round - 1) * Number(circle.period);
  const closesAt = Number(circle.roundOpenAt) + Number(circle.window);
  return { opensAt, closesAt, revealsAt: closesAt - Math.floor(Number(circle.window) / 4), onTimeUntil: Number(circle.roundOpenAt) + Number(circle.onTime) };
}

export function stageOf(circle: Circle, now: number): Stage {
  if (circle.status === STATUS.forming) return "forming";
  if (circle.status === STATUS.drawn) return "drawn";
  if (circle.status === STATUS.closed) return "closed";
  if (circle.status === STATUS.cancelled) return "cancelled";
  if (circle.phase === PHASE.done) return "done";
  if (circle.phase === PHASE.settled) return "waiting";
  const commitReveal = circle.sealing === CONSTANTS.sealing.commitReveal && circle.mode === CONSTANTS.mode.auction;
  return commitReveal && now >= roundTimes(circle).revealsAt ? "reveal" : "open";
}

/** This round's contribution: fixed in `Live` once the round is open, else estimated from the unit's price. */
export function dueNow(circle: Circle, live: Live | null, ref: Ref | null, now: number): { due: bigint | null; estimated: boolean } {
  if (live && live.round === circle.round && live.due > 0n) return { due: live.due, estimated: false };
  const slot = ref?.slots[circle.unit];
  const age = now - Number(slot?.publishTime);
  return { due: slot && age >= 0 && age <= CONSTANTS.maxRefAge ? dueAmount(circle.contributionUnits, slot.value) : null, estimated: true };
}

export type ChipState = "vacant" | "unpaid" | "paid" | "won" | "defaulted";

export interface SeatChip {
  index: number;
  member: Address;
  state: ChipState;
  /** The round the seat won, 0 if not yet. */
  won: number;
  mine: boolean;
}

/** The row of seat chips: who paid this round, who has won, who defaulted. */
export function seatChips(circle: Circle, me: Address | null): SeatChip[] {
  return circle.seat.map((seat, index) => {
    let state: ChipState = "unpaid";
    if (seat.status === SEAT_STATUS.vacant) state = "vacant";
    else if (seat.status === SEAT_STATUS.defaulted) state = "defaulted";
    else if (seat.won !== 0) state = "won";
    else if (circle.phase === PHASE.open && seat.paidRound === circle.round) state = "paid";
    return { index, member: seat.member, state, won: seat.won, mine: seat.status !== SEAT_STATUS.vacant && seat.member === me };
  });
}

export interface Balance {
  /** Free to pay rounds with or withdraw. */
  free: bigint;
  /** Held back from a won payout, released as rounds are paid on time. */
  held: bigint;
  stake: bigint;
  /** Deposited on mainnet and not yet seen by the rollup. */
  arriving: bigint;
  /** Released by the rollup and not yet paid on mainnet. */
  leaving: bigint;
  /** Rounds the free balance still covers at `due`, capped at the rounds left. */
  roundsCovered: number;
  /** 0..1 for the balance bar: covered rounds over rounds left. */
  cover: number;
}

/** A member's token 0 position in a circle, from the seat and the mainnet receipt. */
export function balanceOf(circle: Circle, seat: Seat, receipt: Receipt | null, due: bigint | null): Balance {
  const uncredited = receipt && receipt.deposited[0] > seat.credited[0] ? receipt.deposited[0] - seat.credited[0] : 0n;
  const arriving = circle.status >= STATUS.closed ? 0n : uncredited;
  const owed = circle.status === STATUS.cancelled && receipt ? receipt.deposited[0] : seat.withdrawn[0] + uncredited - arriving;
  const leaving = receipt && owed > receipt.paid[0] ? owed - receipt.paid[0] : 0n;
  const total = circle.rounds || circle.seatsMax;
  const paidThrough = circle.phase === PHASE.open ? seat.paidRound : circle.round - 1;
  const left = Math.max(0, total - Math.max(paidThrough, 0));
  const roundsCovered = due && due > 0n ? Math.min(left, Number((seat.bal[0] + arriving) / due)) : 0;
  return { free: seat.bal[0], held: seat.held[0], stake: seat.stake, arriving, leaving, roundsCovered, cover: left === 0 ? 1 : roundsCovered / left };
}

/** Only the committed layer can pay. Another request this round can be
 * visible in the rollup while still waiting for the next commit. */
export function collectible(committed: Circle, receipt: Receipt | null) {
  if (!receipt) return 0n;
  const seat = committed.seat[receipt.seat];
  if (!seat) return 0n;
  if (receipt.kind === CONSTANTS.receiptKind.guarantor) {
    const refund = committed.status === STATUS.cancelled || seat.guarantor !== receipt.wallet;
    const owed = refund ? receipt.deposited[0] : committed.status === STATUS.closed ? seat.guarantee : 0n;
    return owed > receipt.paid[0] ? owed - receipt.paid[0] : 0n;
  }
  return seat.member === receipt.wallet ? balanceOf(committed, seat, receipt, null).leaving : 0n;
}

export interface CircleCard {
  title: string;
  stage: Stage;
  /** "Round 2 of 5", "3 of 5 seats", ... */
  progress: string;
  /** What the countdown runs to, and its text. */
  countdownTo: string;
  countdown: string;
  dueText: string;
  balance: Balance | null;
  needsTopUp: boolean;
}

/** One card of the Circles tab. */
export function circleCard(circle: Circle, live: Live | null, ref: Ref | null, receipt: Receipt | null, me: Address | null, now: number): CircleCard {
  const unit = unitOf(circle.unit);
  const stage = stageOf(circle, now);
  const { due, estimated } = dueNow(circle, live, ref, now);
  const times = roundTimes(circle);
  const index = me ? seatOf(circle, me) : -1;
  const balance = index >= 0 ? balanceOf(circle, circle.seat[index], receipt, due) : null;
  const target: Record<Stage, [string, number]> = {
    forming: ["Fills by", Number(circle.fillDeadline)],
    drawn: ["Starts", now],
    waiting: ["Round opens", times.opensAt],
    open: [circle.mode === CONSTANTS.mode.lottery ? "Draw settles" : "Bidding closes", circle.sealing === CONSTANTS.sealing.commitReveal && circle.mode === CONSTANTS.mode.auction ? times.revealsAt : times.closesAt],
    reveal: ["Round settles", times.closesAt],
    done: ["Finishing", now],
    closed: ["Finished", now],
    cancelled: ["Cancelled", now],
  };
  const progress =
    stage === "forming" ? `${circle.seats} of ${circle.seatsMax} seats` : stage === "closed" || stage === "cancelled" || stage === "done" ? `${circle.rounds} rounds` : `Round ${circle.round} of ${circle.rounds || circle.seatsMax}`;
  const seat = index >= 0 ? circle.seat[index] : null;
  const unpaid = !!seat && seat.status === SEAT_STATUS.active && stage !== "closed" && stage !== "cancelled" && stage !== "done" && !(circle.phase === PHASE.open && seat.paidRound === circle.round);
  return {
    title: `${units(circle.contributionUnits)} ${unit.code} a round`,
    stage,
    progress,
    countdownTo: target[stage][0],
    countdown: countdown(target[stage][1] - now),
    dueText: due === null ? "Price not available" : `${estimated ? "About " : ""}${money(due)} ${paymentUnit(circle)}`,
    balance,
    needsTopUp: unpaid && due !== null && !!balance && balance.roundsCovered === 0,
  };
}

export interface BidPanel {
  /** Whether a bid can be placed or changed now, and why not. */
  canBid: boolean;
  reason: string | null;
  maxDiscountBps: number;
  /** What the slider's value would do. */
  preview: BidPreview | null;
  /** "You receive X now, Y held back; the others each get Z". */
  summary: string | null;
}

/**
 * CoinGecko's terms: "Data by CoinGecko API", linked, wherever its data is
 * shown, and "On-chain data provided by GeckoTerminal" where the data comes
 * from the `/onchain` endpoints. `test/attribution.test.ts` fails when a
 * screen shows prices without `<Attribution />`.
 */
export const ATTRIBUTION = {
  coingecko: { text: "Data by CoinGecko API", url: "https://www.coingecko.com/en/api" },
  geckoterminal: { text: "On-chain data provided by GeckoTerminal", url: "https://www.geckoterminal.com" },
} as const;

/**
 * What a member is told about a bid's privacy. A sealed book hides the
 * amount from every wallet; a commitment hides it until the reveal. Neither
 * hides that a member's wallet or session key sent a transaction during the
 * window, and when: anyone can list a wallet's rollup signatures. So the
 * app never says who bid, or how many, is secret.
 */
export const BID_PRIVACY = {
  sealed: "Your discount is sealed: no wallet can read it, yours included, so this phone keeps a copy. Others can see that you sent a bid, not what it was.",
  commitReveal: "Your discount stays hidden until the reveal at the end of the round; then every revealed bid is public. Others can see that you bid.",
} as const;

/** The bid panel for seat `index` at `discountBps`. */
export function bidPanel(circle: Circle, live: Live | null, index: number, discountBps: number, now: number): BidPanel {
  const seat = circle.seat[index];
  const stage = stageOf(circle, now);
  let reason: string | null = null;
  if (!seat || seat.status !== SEAT_STATUS.active) reason = "This seat is not active.";
  else if (circle.mode !== CONSTANTS.mode.auction) reason = "This circle draws its winners; there is nothing to bid.";
  else if (seat.won !== 0) reason = `You won round ${seat.won}.`;
  else if (circle.phase === PHASE.open && now >= roundTimes(circle).closesAt) reason = "This round is ready to settle.";
  else if (circle.phase === PHASE.open && circle.round === circle.rounds) reason = "The last pot is paid without a discount.";
  else if (stage === "reveal") reason = "Bidding is over; bids are being revealed.";
  else if (stage !== "open") reason = "No round is open.";
  else if (seat.paidRound !== circle.round) reason = "Pay this round's contribution first.";
  const active = circle.seat.filter((s) => s.status === SEAT_STATUS.active).length;
  const due = live && live.round === circle.round ? live.due : 0n;
  // What the round will have collected when everyone active has paid.
  const pot = circle.pot[0] + circle.carry[0] + due * BigInt(circle.seat.filter((s) => s.status === SEAT_STATUS.active && s.paidRound !== circle.round).length);
  const last = circle.round >= circle.rounds;
  const holdbackBps = seat && seat.tier === CONSTANTS.tier.established ? circle.holdbackBps : circle.holdbackNewBps;
  const preview = pot > 0n && seat ? previewBid({ pot, discountBps: Math.min(discountBps, circle.maxDiscountBps), others: Math.max(0, active - 1), holdbackBps, last }) : null;
  const summary = preview ? `You receive ${money(preview.now)} ${paymentUnit(circle)} now${preview.held > 0n ? ` and ${money(preview.held)} as you keep paying` : ""}; the others each get ${money(preview.share)}.` : null;
  return { canBid: reason === null, reason, maxDiscountBps: circle.maxDiscountBps, preview, summary };
}

export interface HistoryRow {
  round: number;
  winner: Address;
  mine: boolean;
  discountBps: number;
  forced: boolean;
}

/** Winner and discount of each settled round, newest first. */
export function history(circle: Circle, me: Address | null): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const seat of circle.seat) {
    if (seat.status === SEAT_STATUS.vacant || seat.won === 0) continue;
    rows.push({ round: seat.won, winner: seat.member, mine: seat.member === me, discountBps: circle.discounts[seat.won - 1] ?? 0, forced: (seat.flags & CONSTANTS.seatFlags.forced) !== 0 });
  }
  return rows.sort((a, b) => b.round - a.round);
}

/** The Record tab: a wallet's history across circles, and what it means for joining. */
export function recordSummary(record: Record_ | null) {
  if (!record) return { verified: false, rounds: 0, onTimeShare: null as number | null, lines: ["No record yet. Verify your Seeker to join a circle."], canJoin: false };
  const rounds = record.roundsOnTime + record.roundsLate + record.covered;
  const verified = record.sgtMint !== "11111111111111111111111111111111";
  return {
    verified,
    rounds,
    onTimeShare: rounds === 0 ? null : record.roundsOnTime / rounds,
    lines: [
      `${record.circlesDone} circle${record.circlesDone === 1 ? "" : "s"} finished`,
      `${record.roundsOnTime} rounds paid on time, ${record.roundsLate} late, ${record.covered} covered by a stake or guarantor`,
      record.defaults === 0 ? "No defaults" : `${record.defaults} default${record.defaults === 1 ? "" : "s"}: real circles will not admit this wallet`,
    ],
    canJoin: verified && record.defaults === 0,
  };
}

/** The link a circle's QR code carries, and its reverse. */
export const joinLink = (circle: Address) => `chit://join?c=${circle}`;
export function parseJoinLink(link: string): Address | null {
  const match = /^chit:\/\/join\?c=([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(link.trim());
  return match && isAddress(match[1]) ? match[1] : null;
}

/** A first-time member has no private RPC session until join lands. The
 * Worker supplies a fresh estimate for that transaction, like create. */
export function estimate(prices: import("./worker.ts").Units | undefined, unit: number, amount: bigint, now: number): bigint | null {
  if (!prices || !Number.isFinite(prices.asOf) || now < prices.asOf || now - prices.asOf > CONSTANTS.maxRefAge) return null;
  const price = prices.units.find((row) => row.slot === unit)?.usdcPerUnit;
  const value = Math.round(Number(amount) * (price ?? 0));
  return amount <= BigInt(Number.MAX_SAFE_INTEGER) && Number.isSafeInteger(value) && value > 0 ? BigInt(value) : null;
}

/** Rules shared by the forms and the circle detail page. */
export function roundActions(circle: Circle, live: Live | null, now: number, me: Address | null) {
  const active = circle.status === STATUS.active;
  const forming = circle.status === STATUS.forming;
  const passed = now > Number(circle.fillDeadline);
  const seat = me ? circle.seat[seatOf(circle, me)] : undefined;
  const times = roundTimes(circle);
  const open = active && circle.phase === PHASE.open;
  const settled = active && circle.phase === PHASE.settled;
  const done = active && circle.phase === PHASE.done;
  const stalled = (open || settled) && now >= (open ? times.closesAt : times.opensAt) + Math.max(Number(circle.period), CONSTANTS.minStall);
  const mayPay = open && now < times.closesAt && seat?.status === SEAT_STATUS.active && seat.paidRound !== circle.round && live?.round === circle.round;
  const due = mayPay && live ? live.due : 0n;
  const fee = now <= times.onTimeUntil ? 0n : due * BigInt(circle.lateBps) / 10_000n;
  return {
    draw: forming && (circle.seats === circle.seatsMax || (passed && circle.seats >= CONSTANTS.minSeats)),
    cancel: forming && passed && circle.seats < CONSTANTS.minSeats,
    join: forming && !seat && circle.seats < circle.seatsMax,
    leave: forming && !!seat,
    seal: active && !live && !done,
    tick: live && ((settled && now >= times.opensAt) || (open && now >= times.closesAt)) ? (open ? "Settle round" : "Open round") : null,
    finish: done || stalled,
    stalled,
    payment: due + fee,
    fee,
    record: circle.status === STATUS.closed && !!seat && !(circle.flags & CONSTANTS.circleFlags.practice) && !(seat.flags & CONSTANTS.seatFlags.recorded),
    reveal: stageOf(circle, now) === "reveal" && now < times.closesAt,
  };
}

/**
 * What a member reads where the circle's organiser has a button. Anyone may
 * send a circle's own steps, but a member has no reason to: Chit's devnet
 * service sends every one for a table it hosts (`hosted`) and the rollup
 * ones for any circle, and a crank opens and settles the rounds. The times
 * are what devnet showed on 14 Dec 2026, so each says "usually". `null`
 * when no step is waiting, and for a stalled circle, whose way out stays a
 * button for everyone.
 */
export function memberWait(a: { draw: boolean; drawn: boolean; seal: boolean; tick: string | null; finish: boolean; stalled: boolean }, hosted: boolean): string | null {
  if (a.stalled) return null;
  if (a.draw || a.drawn) return hosted ? "Chit’s devnet service draws the order and starts the circle, usually within a minute." : "The organiser draws the order and starts the circle.";
  if (a.seal) return "Chit’s devnet service opens the round’s accounts, usually within a minute.";
  if (a.tick) return `${a.tick === "Settle round" ? "This round settles" : "The next round opens"} by itself, usually within 10 seconds. Chit’s devnet service steps in if it is 20 seconds late.`;
  if (a.finish) return hosted ? "Chit’s devnet service finishes the circle and pays every seat on Solana, usually within a minute." : "Chit’s devnet service finishes the circle. Then collect your payout here.";
  return null;
}

/** Reminders contain only the round and its scheduled time. Never copy
 * oracle data, bids, wallet balances or the private rollup token. */
export function reminderFor(circle: Circle, now: number) {
  if (circle.status !== STATUS.active || circle.phase === PHASE.done) return null;
  const { opensAt, revealsAt, closesAt } = roundTimes(circle);
  if (circle.phase === PHASE.settled) return opensAt > now ? { at: opensAt, text: `Round ${circle.round} is scheduled to open. Check your contribution.` } : null;
  if (circle.mode === CONSTANTS.mode.auction && circle.sealing === CONSTANTS.sealing.commitReveal && revealsAt > now)
    return { at: revealsAt, text: `Round ${circle.round} is ready for bid reveals. Open Chit before the window closes.` };
  const at = closesAt - Math.min(900, Math.floor(Number(circle.window) / 8));
  return at > now ? { at, text: `Round ${circle.round} closes soon. Check your circle.` } : null;
}
