import { expect, it, vi } from "vitest";
import { equivalent, freshRates, preview, advance, begin, credits, earnings, PERIOD, POT, SEATS, restorePractice, parsePracticeCode, practiceCode, DEFAULT, potOf, PRACTICE_DUES, PRACTICE_SEATS } from "../practice.ts";
import { UNITS } from "../model.ts";

it("displays the exact received credits and net change, including fractional dividends", () => {
  const { total } = earnings([1000, 1200, 1300, 1400, 0].map((discount, winner) => ({ winner, discount })));
  expect([POT, total, total - POT, 62_500n, 1n].map(credits)).toEqual(["50.00", "49.875", "-0.125", "0.0625", "0.000001"]);
});

it("keeps a bid across restart, pays five different winners and returns every atom", () => {
  const game = { ...begin(0), bid: 3_000 };
  const restored = JSON.parse(JSON.stringify(game));
  expect(advance(restored, PERIOD - 1)).toBe(restored);
  const one = advance(restored, PERIOD);
  expect(one.results).toEqual([{ winner: 0, discount: 3_000 }]);
  expect(earnings(one.results)).toEqual({ total: 35_000_000n, held: 17_500_000n, available: 17_500_000n });
  expect(advance(one, PERIOD + 1, true).results).toHaveLength(2);
  const end = advance(one, 5 * PERIOD);
  expect(end.results).toEqual(advance(game, 5 * PERIOD).results);
  expect(new Set(end.results.map((row) => row.winner)).size).toBe(5);
  expect(end.results[4].discount).toBe(0);
  const payouts = SEATS.map((_, i) => earnings(end.results, i));
  expect(payouts.every((p) => p.held === 0n)).toBe(true);
  expect(payouts.reduce((sum, p) => sum + p.available, 0n)).toBe(5n * POT);
});

it("uses the draw for no bids and the earlier bid for a tie", () => {
  const game = begin(0);
  game.order = [4, 3, 2, 1, 0];
  game.bots[0].fill(-1);
  expect(advance(game, 60).results[0]).toEqual({ winner: 4, discount: 0 });
  game.bots[0].fill(1_000);
  expect(advance({ ...game, bid: 1_000 }, 60).results[0].winner).toBe(0);
});

it("shares only settings and conserves credits through every supported setup",()=>{
  for(const seats of PRACTICE_SEATS)for(const credits of PRACTICE_DUES)for(const mode of ["draw","auction"] as const){
    const setup={seats,credits,mode};
    expect(parsePracticeCode(practiceCode(setup))).toEqual(setup);
    const game=begin(100,setup);
    const complete=restorePractice(JSON.stringify(advance(game,100+PERIOD*seats)));
    const total=game.order.reduce((sum,i)=>sum+earnings(complete.results,i,setup).available,0n);
    expect(total).toBe(potOf(setup)*BigInt(seats));
    if(mode==="draw")expect(complete.results.map(r=>r.winner)).toEqual(game.order);
  }
  for(const input of ["CHIT-4-5-DRAW","CHIT-5-0-AUCTION","CHIT-5-10-X","chit://join?c=x"])expect(parsePracticeCode(input)).toBeNull();
});

it("restores a legacy circle and rejects malformed saves",()=>{
  const game=begin(100);
  expect(restorePractice(JSON.stringify({...game,setup:undefined})).setup).toEqual(DEFAULT);
  for(const changes of [{order:[0,0,1,2,3]},{bots:[]},{bid:4000},{deadline:null},{results:[{winner:8,discount:0}]}]){
    expect(()=>restorePractice(JSON.stringify({...game,...changes}))).toThrow();
  }
});

it("uses one fresh five-unit quote for contributions, discounts, shares and receipts", () => {
  const rates = {
    asOf: 1000, attribution: [],
    units: UNITS.map((unit, index) => ({...unit, usdcPerUnit: [1, 1 / 84, 1 / 1500, 100, 60000][index]})),
  };
  expect(freshRates(rates, 1299)).toBe(true);
  for (const at of [969, 1300]) expect(freshRates(rates, at)).toBe(false);
  expect(freshRates({...rates, units: rates.units.slice(1)}, 1000)).toBe(false);
  expect(freshRates({...rates, units: [...rates.units].reverse()}, 1000)).toBe(false);
  for (const price of [0, -1, Infinity, NaN, 1e-16]) {
    const bad = structuredClone(rates);
    bad.units[0].usdcPerUnit = price;
    expect(freshRates(bad, 1000)).toBe(false);
  }
  const [, inr, , gold, btc] = rates.units;
  const bid = preview(1000, 0);
  expect([POT, bid.now, bid.held, bid.share].map(v => equivalent(v, inr))).toEqual(
    ["4,200.00 INR", "1,890.00 INR", "1,890.00 INR", "105.00 INR"]);
  expect(equivalent(-125_000n, inr)).toBe("-10.50 INR");
  expect(equivalent(POT, gold)).toBe("0.500000 g gold");
  expect(equivalent(1_000_000n, btc)).toBe("0.00001667 BTC");
});

it("keeps a restorable shuffle and legal offers when Android random exceeds one", () => {
  const random = vi.spyOn(Math, "random").mockReturnValue(1.5e19);
  try {
    for (const seats of PRACTICE_SEATS) {
      const game = { ...begin(1234, { ...DEFAULT, seats }), bid: 1000 };
      expect(restorePractice(JSON.stringify(game))).toEqual(game);
    }
  } finally {
    random.mockRestore();
  }
});
