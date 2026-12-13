/** Practice only. Every seat starts with all dues prepaid. The client
 * computes payouts, holdbacks and dividends exactly as for a real circle. */
import { previewBid } from "chit-client";
import { money, units, UNITS } from "./model.ts";
import type { Units, UnitPrice } from "./worker.ts";

export const SEATS = ["You", "Mira", "Kai", "Dev", "Nia"];
export const DUE = 10_000_000n;
export const POT = DUE * BigInt(SEATS.length);
export const PERIOD = 60;
export const PRACTICE_DUES = [5, 10, 25, 100];
// Three or five seats divide the discount exactly at every 1% slider step.
export const PRACTICE_SEATS = [3, 5];
export type Setup = { seats: number; credits: number; mode: "auction" | "draw" };
export const DEFAULT: Setup = { seats: 5, credits: 10, mode: "auction" };

type Result = { winner: number; discount: number };
export type Practice = {
  setup: Setup;
  deadline: number;
  results: Result[];
  bid: number | null;
  bots: number[][];
  order: number[];
};

function supported(setup: Setup) {
  return PRACTICE_DUES.includes(setup.credits) && PRACTICE_SEATS.includes(setup.seats)
    && (setup.mode === "draw" || setup.mode === "auction");
}

/** Only the terms travel with a practice code. Each device has its own run. */
export const practiceCode = (setup: Setup) => `CHIT-${setup.seats}-${setup.credits}-${setup.mode.toUpperCase()}`;
export function parsePracticeCode(input: string): Setup | null {
  const match = /^CHIT-(\d)-(\d{1,3})-(AUCTION|DRAW)$/.exec(input.trim().toUpperCase());
  if (!match) return null;
  const setup: Setup = { seats: Number(match[1]), credits: Number(match[2]), mode: match[3] === "DRAW" ? "draw" : "auction" };
  return supported(setup) && practiceCode(setup) === input.trim().toUpperCase() ? setup : null;
}

export const potOf = (setup: Setup) => BigInt(setup.seats * setup.credits) * 1_000_000n;

/** Dividends and staged holdbacks can include fractions of a cent. */
export function credits(atoms: bigint): string {
  if (atoms % 10_000n === 0n) return money(atoms);
  return atoms < 0n ? "-" + units(-atoms) : units(atoms);
}

// Some translated ARM64 Hermes builds return Math.random() values above 1.
function draw(limit: number) {
  const byte = new Uint8Array(1);
  do { crypto.getRandomValues(byte); } while (byte[0] >= 256 - 256 % limit);
  return byte[0] % limit;
}

export function begin(now: number, setup = DEFAULT): Practice {
  if (!supported(setup)) throw new Error("Invalid practice settings");
  const order = SEATS.slice(0, setup.seats).map((_, i) => i);
  for (let i = setup.seats - 1; i > 0; --i) {
    const j = draw(i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  // Generate the whole run once so resuming cannot reroll a round.
  const bots = order.map(() => order.slice(1).map(() => draw(3) === 0 ? -1 : draw(30) * 100));
  return { setup, deadline: now + PERIOD, results: [], bots, order, bid: null };
}

/** Accept the original five-seat saves. Treat a damaged or incomplete
 * snapshot as recoverable, never let it enter a render or settlement. */
export function restorePractice(text: string): Practice {
  const parsed = JSON.parse(text);
  const game: Practice = { ...parsed, setup: parsed?.setup ?? DEFAULT };
  const { setup, order, bots, results, bid, deadline } = game;
  const seat = (id: number) => Number.isInteger(id) && id >= 0 && id < setup.seats;
  const offer = (n: number) => Number.isInteger(n) && n >= 0 && n <= 3_000 && n % 100 === 0;
  if (!supported(setup) || !Number.isSafeInteger(deadline) || deadline < 0 ||
    !Array.isArray(order) || order.length !== setup.seats || !order.every(seat) || new Set(order).size !== order.length ||
    !Array.isArray(bots) || bots.length !== setup.seats ||
    !bots.every((row) => Array.isArray(row) && row.length === setup.seats - 1 && row.every((n) => n === -1 || offer(n))) ||
    !Array.isArray(results) || results.length > setup.seats || !results.every((r, i) => seat(r?.winner) && offer(r.discount)
      && (i < setup.seats - 1 || r.discount === 0)
      && (setup.mode === "auction" || (r.winner === order[i] && r.discount === 0))) ||
    new Set(results.map((r) => r.winner)).size !== results.length ||
    (bid !== null && (!offer(bid) || setup.mode === "draw" || results.some((r) => r.winner === 0)))) {
    throw new Error("Invalid practice save");
  }
  return game;
}

export const preview = (discountBps: number, round: number, setup = DEFAULT) =>
  previewBid({ pot: potOf(setup), discountBps, others: setup.seats - 1, holdbackBps: 5_000, last: round === setup.seats - 1 });

/** Catch up on missed deadlines, or finish the current round early. */
export function advance(game: Practice, now: number, skip = false): Practice {
  while (game.results.length < game.setup.seats && (skip || now >= game.deadline)) {
    const round = game.results.length;
    const bids = [game.bid ?? -1, ...game.bots[round]];
    const eligible = game.order.filter((seat) => !game.results.some((r) => r.winner === seat));
    const best = game.setup.mode === "draw" ? -1 : Math.max(...eligible.map((id) => bids[id]));
    const winner = best < 0 ? eligible[0] : [0, ...eligible].find((id) => eligible.includes(id) && bids[id] === best)!;
    const discount = round === game.setup.seats - 1 ? 0 : Math.max(0, best);
    game = { ...game, results: [...game.results, { winner, discount }], bid: null, deadline: (skip ? now : game.deadline) + PERIOD };
    skip = false;
  }
  return game;
}

export function earnings(results: Result[], seat = 0, setup = DEFAULT) {
  let total = 0n;
  let held = 0n;
  for (const [round, result] of results.entries()) {
    const paid = preview(result.discount, round, setup);
    if (result.winner === seat) {
      total += paid.payout;
      const remaining = BigInt(setup.seats - 1 - round);
      if (remaining) {
        const released = BigInt(results.length - round - 1);
        held = results.length === setup.seats ? 0n : paid.held - (paid.held / remaining) * released;
      }
    } else total += paid.share;
  }
  return { total, held, available: total - held };
}

// Market equivalents are display values only. All practice accounting stays in credit atoms.
export function freshRates(data: Units | null, now: number): data is Units {
  return !!data && Number.isSafeInteger(data.asOf) && data.asOf <= now + 30 && now - data.asOf < 300
    && Array.isArray(data.units) && data.units.length === UNITS.length && UNITS.every(({ slot, code }) => {
      const rate = data.units[slot];
      return rate?.slot === slot && rate.code === code && Number.isFinite(rate.usdcPerUnit)
        && rate.usdcPerUnit >= 1e-9 && rate.usdcPerUnit <= 1e12;
    });
}

/** Prices are USDC per unit. One simulated credit represents one USDC. */
export function equivalent(atoms: bigint, rate: UnitPrice, quote = false): string {
  const amount = Number(atoms) / 1e6 / rate.usdcPerUnit;
  const places = rate.code === "BTC" ? 8 : rate.code === "XAU-G" ? 6 : quote ? 4 : 2;
  const value = Math.abs(amount) > 0 && Math.abs(amount) < 10 ** -places
    ? (amount < 0 ? "−" : "") + "<" + (10 ** -places).toFixed(places)
    : amount.toLocaleString("en-US", { minimumFractionDigits: places, maximumFractionDigits: places });
  return value + " " + (rate.code === "XAU-G" ? "g gold" : rate.code);
}
