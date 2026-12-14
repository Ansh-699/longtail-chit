import { address } from "@solana/kit";
import { CONSTANTS, decodeCircle, decodeLive, decodeReceipt, decodeRecord, decodeRef, PHASE, STATUS, type Circle } from "chit-client";
import { describe, expect, it } from "vitest";

import * as model from "../model.ts";
import { fixture, sample } from "./helpers.ts";

// The fixture circle: three seats, 100 dollars a round of 600 s with a
// 400 s window. Round 1 is settled: the organiser (seat 0) bid 12%, won,
// and took 25 out. Round 2 has not opened.
const circle = decodeCircle(sample("circle"));
const live = decodeLive(sample("live"));
const ref = decodeRef(sample("ref"));
const receipt = decodeReceipt(sample("receipt"));
const [organiser, member1] = [address(fixture.inputs.organiser), address(fixture.inputs.member1)];
const opens = Number(circle.startAt) + Number(circle.period);
const edit = (changes: Partial<Circle>): Circle => ({ ...circle, ...changes });

describe("formatting", () => {
  it("parses token amounts without floating-point rounding or wrapping a u64", () => {
    expect(model.parseAmount("18446744073709.551615")).toBe((1n << 64n) - 1n);
    expect(model.parseAmount("2.5")).toBe(2_500_000n);
    for (const bad of ["18446744073709.551616", "1e99", "0.0000001", "3.1.1", "-1", "Infinity"]) expect(model.parseAmount(bad)).toBe(0n);
  });

  it("can price a first join before a session exists, with a fresh Worker price only", () => {
    const prices = { asOf: 1200, units: [{slot: 1, code: "INR", name: "Rupees", usdcPerUnit: 0.012}], attribution: [] };
    expect(model.estimate(prices, 1, 5_000_000_000n, 1250)).toBe(60_000_000n);
    expect(model.estimate(prices, 1, 5_000_000_000n, 1700)).toBeNull();
    expect(model.estimate(prices, 2, 5_000_000_000n, 1250)).toBeNull();
  });

  it("writes token amounts, unit amounts and countdowns", () => {
    expect([100_000_000n, 59_000_000n, 1_234_567_890n, 5_000n, 4_999n, 0n, -2_500_000n].map(model.money)).toEqual(["100.00", "59.00", "1,234.57", "0.01", "0.00", "0.00", "-2.50"]);
    expect([100_000_000n, 5_000_000_000n, 1_500_000n, 1_000n, 0n].map(model.units)).toEqual(["100", "5,000", "1.5", "0.001", "0"]);
    expect([0, -5, 45, 61, 3_600, 3_725, 90_000, 200_000].map(model.countdown)).toEqual(["now", "now", "45s", "1m 1s", "1h 0m", "1h 2m", "1d 1h", "2d 7h"]);
    expect(model.unitOf(1).code).toBe("INR");
    expect(model.unitOf(9).code).toBe("#9");
  });

  it("round-trips the join link and refuses anything else", () => {
    const link = model.joinLink(organiser);
    expect(link).toBe(`chit://join?c=${organiser}`);
    expect(model.parseJoinLink(` ${link}\n`)).toBe(organiser);
    for (const bad of ["", "https://evil.example/join?c=x", `chit://join?c=${organiser}&x=1`, "chit://join?c=short", `chit://pay?c=${organiser}`]) expect(model.parseJoinLink(bad), bad).toBeNull();
  });
});

describe("a circle between rounds", () => {
  it("is waiting for round two", () => {
    expect([circle.status, circle.phase, circle.round, circle.rounds]).toEqual([STATUS.active, PHASE.settled, 2, 3]);
    expect(model.stageOf(circle, opens - 10)).toBe("waiting");
    expect(model.roundTimes(circle).opensAt).toBe(opens);
  });

  it("makes the card of the Circles tab", () => {
    const fresh = { ...ref, slots: ref.slots.map((slot) => ({ ...slot, publishTime: BigInt(opens - 120) })) };
    expect(model.dueNow(circle, live, ref, opens - 90).due).toBeNull();
    const card = model.circleCard(circle, live, fresh, receipt, organiser, opens - 90);
    expect(card.title).toBe("100 USD a round");
    expect([card.stage, card.progress]).toEqual(["waiting", "Round 2 of 3"]);
    expect([card.countdownTo, card.countdown]).toEqual(["Round opens", "1m 30s"]);
    // `Live` still holds round 1, so round 2's contribution is an estimate from the unit's price.
    expect(card.dueText).toBe("About 100.00 USDC");
    // Paid 100, won, took 25 out: enough left for the two rounds to come.
    expect(card.balance?.roundsCovered).toBe(2);
    expect(card.balance?.cover).toBe(1);
    expect(card.needsTopUp).toBe(false);
    // Somebody who is not a member sees the circle without a balance.
    expect(model.circleCard(circle, live, ref, null, address(fixture.inputs.guarantor), opens).balance).toBeNull();
  });

  it("shows seats and the history of settled rounds", () => {
    const chips = model.seatChips(circle, organiser);
    expect(chips.map((c) => [c.state, c.won, c.mine])).toEqual([
      ["won", 1, true],
      ["unpaid", 0, false],
      ["unpaid", 0, false],
    ]);
    expect(model.history(circle, member1)).toEqual([{ round: 1, winner: organiser, mine: false, discountBps: 1_200, forced: false }]);
  });

  it("splits a member's position into what is free, held, arriving and leaving", () => {
    const seat = circle.seat[0];
    const balance = model.balanceOf(circle, seat, receipt, 100_000_000n);
    expect(balance.free).toBe(seat.bal[0]);
    expect(balance.held).toBe(seat.held[0]);
    expect(balance.stake).toBe(50_000_000n);
    // The fixture receipt was read after mainnet paid the 25.
    expect([balance.arriving, balance.leaving]).toEqual([0n, 0n]);
    // A deposit mainnet has and the rollup has not seen; a payout still on its way.
    const pending = model.balanceOf(circle, seat, { ...receipt, deposited: [receipt.deposited[0] + 7_000_000n, 0n], paid: [0n, 0n] }, 100_000_000n);
    expect([pending.arriving, pending.leaving]).toEqual([7_000_000n, 25_000_000n]);
    const refunded = model.balanceOf(edit({status: STATUS.cancelled}), seat, receipt, null);
    expect(refunded.leaving).toBe(receipt.deposited[0] - receipt.paid[0]);
    const finished = model.balanceOf(edit({status: STATUS.closed}), seat, {...receipt, deposited: [seat.credited[0] + 1n, 0n]}, null);
    expect([finished.arriving, finished.leaving]).toEqual([0n, 1n]);
    // Without a price nothing can be said about cover.
    expect(model.balanceOf(circle, seat, receipt, null).roundsCovered).toBe(0);
  });
});

describe("an open round", () => {
  const open = edit({ phase: PHASE.open, roundOpenAt: BigInt(opens), pot: [200_000_000n, 0n], seat: circle.seat.map((s, i) => (i === 0 ? s : { ...s, paidRound: 2 })) });
  const liveNow = { ...live, round: 2, due: 100_000_000n };

  it("moves from bidding to revealing in the last quarter of the window", () => {
    expect(model.stageOf(open, opens + 299)).toBe("open");
    expect(model.stageOf(open, opens + 300)).toBe("reveal");
    // A Tee circle and a lottery have no reveal.
    expect(model.stageOf({ ...open, sealing: CONSTANTS.sealing.tee }, opens + 350)).toBe("open");
    expect(model.stageOf({ ...open, mode: CONSTANTS.mode.lottery }, opens + 350)).toBe("open");
    const card = model.circleCard(open, liveNow, ref, receipt, member1, opens + 100);
    expect([card.countdownTo, card.countdown, card.dueText]).toEqual(["Bidding closes", "3m 20s", "100.00 USDC"]);
  });

  it("previews a bid as the settlement will pay it", () => {
    // Seat 1 has paid; seat 0 has not yet, so the pot will be 300 when it has.
    const panel = model.bidPanel(open, liveNow, 1, 1_000, opens + 10);
    expect([panel.canBid, panel.reason, panel.maxDiscountBps]).toEqual([true, null, 3_000]);
    // 300 at 10%: 270 to the winner, 15 to each of the two others. Seat 1
    // joined as a new member in the fixture: half the payout is held back.
    expect(panel.preview && [panel.preview.payout, panel.preview.share, panel.preview.held, panel.preview.now]).toEqual([270_000_000n, 15_000_000n, 135_000_000n, 135_000_000n]);
    expect(panel.summary).toBe("You receive 135.00 USDC now and 135.00 as you keep paying; the others each get 15.00.");
    // The slider cannot go past the circle's maximum.
    expect(model.bidPanel(open, liveNow, 1, 9_000, opens + 10).preview?.payout).toBe(210_000_000n);
  });

  it("says why a seat cannot bid", () => {
    const at = (c: Circle, seat: number, now = opens + 10) => model.bidPanel(c, liveNow, seat, 500, now).reason;
    expect(at(open, 0)).toBe("You won round 1.");
    expect(at(edit({ ...open, seat: open.seat.map((s) => ({ ...s, paidRound: 1 })) }), 1)).toBe("Pay this round's contribution first.");
    expect(at(open, 1, opens + 300)).toBe("Bidding is over; bids are being revealed.");
    expect(at(circle, 1)).toBe("No round is open.");
    expect(at({ ...open, mode: CONSTANTS.mode.lottery }, 1)).toBe("This circle draws its winners; there is nothing to bid.");
    expect(at(open, 7)).toBe("This seat is not active.");
  });

  it("asks an unpaid member with an empty balance to top up", () => {
    const broke = { ...open, seat: open.seat.map((s, i) => (i === 1 ? { ...s, paidRound: 1, bal: [0n, 0n] as [bigint, bigint] } : s)) };
    expect(model.circleCard(broke, liveNow, ref, null, member1, opens + 5).needsTopUp).toBe(true);
    expect(model.seatChips(broke, member1)[1]).toMatchObject({ state: "unpaid", mine: true });
    expect(model.seatChips(open, member1)[1].state).toBe("paid");
  });
});

describe("what a bid keeps private", () => {
  it("never says that who bid, or how many, is hidden", () => {
    for (const text of Object.values(model.BID_PRIVACY)) {
      // The amount is the secret; that a member sent a bid is not.
      expect(text).toMatch(/Others can see that you/);
      expect(text).not.toMatch(/nobody (knows|can tell|sees) (who|whether|how many)|anonymous/i);
    }
    expect(model.BID_PRIVACY.sealed).toContain("this phone keeps a copy");
  });
});

describe("other stages", () => {
  it("names each one", () => {
    const stage = (changes: Partial<Circle>) => model.stageOf(edit(changes), opens);
    expect(stage({ status: STATUS.forming })).toBe("forming");
    expect(stage({ status: STATUS.drawn })).toBe("drawn");
    expect(stage({ phase: PHASE.done })).toBe("done");
    expect(stage({ status: STATUS.closed })).toBe("closed");
    expect(stage({ status: STATUS.cancelled })).toBe("cancelled");
    const forming = model.circleCard(edit({ status: STATUS.forming, seats: 2, rounds: 0, fillDeadline: BigInt(opens + 7_200) }), null, null, null, null, opens);
    expect([forming.progress, forming.countdownTo, forming.countdown, forming.dueText]).toEqual(["2 of 3 seats", "Fills by", "2h 0m", "Price not available"]);
  });
});

describe("the record", () => {
  const record = decodeRecord(sample("record"));

  it("reads a finished circle as a clean history", () => {
    const summary = model.recordSummary(record);
    expect([summary.verified, summary.canJoin, summary.rounds, summary.onTimeShare]).toEqual([true, true, 3, 1]);
    expect(summary.lines).toEqual(["1 circle finished", "3 rounds paid on time, 0 late, 0 covered by a stake or guarantor", "No defaults"]);
  });

  it("keeps a wallet with a default or without a Genesis Token out of real circles", () => {
    expect(model.recordSummary({ ...record, defaults: 1 }).canJoin).toBe(false);
    expect(model.recordSummary({ ...record, defaults: 2 }).lines[2]).toContain("2 defaults");
    expect(model.recordSummary({ ...record, sgtMint: address("11111111111111111111111111111111") }).canJoin).toBe(false);
    const none = model.recordSummary(null);
    expect([none.canJoin, none.verified, none.onTimeShare]).toEqual([false, false, null]);
  });
});

it("gates draws, refunds, settlement and recovery at program boundaries", () => {
  const forming = edit({status:STATUS.forming, seats:2, seatsMax:5, fillDeadline:BigInt(opens)});
  const actions = (c: Circle,t: number) => model.roundActions(c,live,t,organiser);
  expect(actions(forming,opens)).toMatchObject({draw:false,cancel:false,leave:true,join:false});
  expect(actions(forming,opens+1)).toMatchObject({draw:false,cancel:true});
  expect(actions({...forming,seats:3}, opens+1)).toMatchObject({draw:true,cancel:false});
  expect(actions(circle,opens-1).tick).toBeNull();
  expect(actions(circle,opens).tick).toBe("Open round");
  expect(actions(circle,opens+CONSTANTS.minStall)).toMatchObject({finish:true,stalled:true});
  expect(actions(edit({phase:PHASE.done}),opens)).toMatchObject({finish:true,stalled:false});
  expect(actions(edit({status:STATUS.closed, flags:0}),opens).record).toBe(true);
  expect(actions(edit({status:STATUS.closed, flags:CONSTANTS.circleFlags.practice}),opens).record).toBe(false);
});

it("tells a member who sends each of a circle's own steps, and leaves a stalled circle its button", () => {
  const forming = edit({status:STATUS.forming, seats:3, seatsMax:3, fillDeadline:BigInt(opens)});
  const wait = (c: Circle, t: number, hosted: boolean, l: typeof live | null = live) => model.memberWait({...model.roundActions(c,l,t,member1), drawn: model.stageOf(c,t) === "drawn"}, hosted);
  // A full table: the service draws and starts the one it hosts; anyone else's waits for its organiser.
  expect(wait(forming, opens, true)).toBe("Chit’s devnet service draws the order and starts the circle, usually within a minute.");
  expect(wait(edit({status:STATUS.drawn}), opens, true)).toBe(wait(forming, opens, true));
  expect(wait(forming, opens, false)).toBe("The organiser draws the order and starts the circle.");
  expect(wait(edit({status:STATUS.forming, seats:2, seatsMax:3, fillDeadline:BigInt(opens)}), opens, true)).toBeNull();
  // The rollup steps are the service's and the crank's at any circle.
  for (const hosted of [true, false]) {
    expect(wait(circle, opens, hosted, null)).toBe("Chit’s devnet service opens the round’s accounts, usually within a minute.");
    expect(wait(circle, opens - 1, hosted)).toBeNull();
    expect(wait(circle, opens, hosted)).toBe("The next round opens by itself, usually within 10 seconds. Chit’s devnet service steps in if it is 20 seconds late.");
    expect(wait(edit({phase:PHASE.open, roundOpenAt:BigInt(opens)}), opens + 400, hosted)).toMatch(/^This round settles by itself, usually within 10 seconds\./);
    // Late by a whole period and a day: no line, the page keeps "Close stalled circle" for everyone.
    expect(wait(circle, opens + CONSTANTS.minStall, hosted)).toBeNull();
  }
  expect(wait(edit({phase:PHASE.done}), opens, true)).toBe("Chit’s devnet service finishes the circle and pays every seat on Solana, usually within a minute.");
  expect(wait(edit({phase:PHASE.done}), opens, false)).toBe("Chit’s devnet service finishes the circle. Then collect your payout here.");
  expect(wait(edit({status:STATUS.closed}), opens, true)).toBeNull();
});

it("charges the exact late fee even after topping up, and only reminds ahead of a future action", () => {
  const open = edit({phase:PHASE.open,roundOpenAt:BigInt(opens),lateBps:500,onTime:100n});
  const current={...live,round:2,due:1_000_001n};
  expect(model.roundActions(open,current,opens+100,organiser).payment).toBe(1_000_001n);
  expect(model.roundActions(open,current,opens+101,organiser).payment).toBe(1_050_001n);
  expect(model.roundActions(open,current,opens+400,organiser)).toMatchObject({tick:"Settle round",payment:0n,reveal:false});
  expect(model.reminderFor(circle,opens-1)?.at).toBe(opens);
  expect(model.reminderFor(open,opens+50)?.at).toBe(opens+300);
  expect(model.reminderFor(open,opens+300)?.at).toBe(opens+350);
  expect(model.reminderFor(open,opens+400)).toBeNull();
});

it("collects the committed amount only and accounts for a guarantor refund or shortfall", () => {
  const rolled = edit({seat: circle.seat.map((seat, i) => i ? seat : {...seat, withdrawn: [seat.withdrawn[0] + 40n, 0n]})});
  expect(model.balanceOf(rolled, rolled.seat[0], receipt, null).leaving).toBe(40n);
  expect(model.collectible(circle, receipt)).toBe(0n);
  expect(model.collectible(rolled, receipt)).toBe(40n);
  const wallet = address(fixture.inputs.guarantor);
  const guarantee = {...receipt, wallet, kind: CONSTANTS.receiptKind.guarantor};
  const backed = edit({seat: circle.seat.map((seat,i)=>i?seat:{...seat,guarantor:wallet,guarantee: receipt.paid[0] + 20n})});
  expect(model.collectible(backed, guarantee)).toBe(0n);
  expect(model.collectible({...backed,status:STATUS.closed}, guarantee)).toBe(20n);
  expect(model.collectible({...backed,status:STATUS.cancelled}, guarantee)).toBe(receipt.deposited[0] - receipt.paid[0]);
  expect(model.collectible(edit({seat:circle.seat.map(seat=>({...seat,guarantor:member1}))}), guarantee)).toBe(receipt.deposited[0] - receipt.paid[0]);
});
