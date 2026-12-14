// The table's terms, the prepaid deposit, a wallet's funds and "Return
// test funds": what a member with no SOL needs around a hosted table.
import { readFileSync } from "node:fs";
import { address, appendTransactionMessageInstructions, blockhash, compileTransaction, createTransactionMessage, getAddressDecoder, getAddressEncoder, getTransactionEncoder, pipe, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, type Address, type Instruction } from "@solana/kit";
import * as chit from "chit-client";
import { DELEGATION_PROGRAM_ID, TOKEN_PROGRAM_ID } from "rollup-kit-web";
import { describe, expect, it } from "vitest";

import * as chain from "../chain.ts";
import { fakeRpc, fixture, PROGRAM, sample, type FakeAccount } from "./helpers.ts";

const { inputs, pdas } = fixture;
const config: chain.ChainConfig = { program: PROGRAM, validator: address(inputs.validator), usdcMint: address(inputs.usdcMint), practiceMint: address(inputs.practiceMint), cluster: "solana:devnet" };
const [wallet, other, circle] = [address(inputs.organiser), address(inputs.member1), address(pdas.circle)];
const faucet = address(inputs.admin);
const SYSTEM = "11111111111111111111111111111111";
const { fields: C } = chit.LAYOUTS.Circle;
const { fields: S } = chit.LAYOUTS.Seat;
const { fields: R } = chit.LAYOUTS.Receipt;

const dataOf = (ix: Instruction) => chit.toHex(ix.data ?? []);
const recorded = (name: string) => fixture.instructions.find((i: { name: string }) => i.name === name);
const key = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const u64 = (bytes: Uint8Array, at: number, value: bigint) => new DataView(bytes.buffer, bytes.byteOffset).setBigUint64(at, value, true);

describe("the table", () => {
  const now = 1_800_000_000;

  it("has the terms the service hosts, field by field", () => {
    const terms = chain.practiceTerms(now, BigInt(now), 30 * 86_400);
    // `table_terms(now, fill_seconds)` of services/chitd/src/host.rs.
    expect(terms).toEqual({
      id: 1_800_000_000n,
      unit: 0,
      seatsMax: 3,
      mode: chit.MODE.auction,
      sealing: chit.SEALING.commitReveal,
      altIndex: 255,
      contributionUnits: 10_000_000n,
      stake: 5_000_000n,
      period: 120,
      window: 120,
      onTime: 60,
      fillDeadline: now + 2_592_000,
      maxDiscountBps: 3_000,
      lateBps: 500,
      holdbackBps: 2_000,
      holdbackNewBps: 5_000,
    });
    expect([chit.MODE.auction, chit.SEALING.commitReveal]).toEqual([0, 1]);
    // A bid is revealed in the last quarter of the window: 30 s.
    expect(Math.floor(Number(terms.window) / 4)).toBe(30);
    // A table a member hosts waits ten minutes for the bots.
    expect(chain.practiceTerms(now, 7n)).toEqual({ ...terms, id: 7n, fillDeadline: now + 600 });
    expect(chain.termsProblem(terms, now)).toBeNull();
  });

  it("is the constant the service is built from", () => {
    // The Rust source itself: `pub const TABLE: Terms = Terms { .. };`.
    const source = readFileSync(new URL("../../../services/chitd/src/host.rs", import.meta.url), "utf8");
    const block = /pub const TABLE: Terms = Terms \{([^}]*)\};/.exec(source)?.[1] ?? "";
    const named: Record<string, number> = { MODE_AUCTION: chit.MODE.auction, SEALING_COMMIT_REVEAL: chit.SEALING.commitReveal, NO_ALT: chit.CONSTANTS.noAlt };
    const theirs = Object.fromEntries(
      [...block.matchAll(/(\w+):\s*([\w]+),/g)].map(([, name, value]) => [name.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase()), value in named ? named[value] : Number(value.replaceAll("_", ""))]),
    );
    const ours = Object.fromEntries(Object.entries(chain.practiceTerms(0, 0n, 0)).map(([name, value]) => [name, Number(value)]));
    expect(Object.keys(theirs).sort()).toEqual(Object.keys(ours).sort());
    expect(theirs).toEqual(ours);
  });

  const table = (changes: Partial<chit.Circle> = {}): chit.Circle => ({
    ...chit.decodeCircle(sample("circle")),
    ...chain.TABLE,
    flags: chit.CONSTANTS.circleFlags.practice,
    period: 120n,
    window: 120n,
    onTime: 60n,
    status: chit.STATUS.forming,
    seats: 0,
    mint: config.practiceMint,
    fillDeadline: BigInt(now + 600),
    ...changes,
  });
  const view = (committed: chit.Circle, delegated = false): chain.CircleView => ({ address: circle, circle: committed, committed, delegated, live: null, ref: null, refNonce: new Uint8Array(8), receipt: null });

  it("is recognised as the bots recognise it", () => {
    expect(chain.isTable(table())).toBe(true);
    // The fixture's circle is a USDC one on other terms.
    expect(chain.isTable(chit.decodeCircle(sample("circle")))).toBe(false);
    for (const changes of [{ flags: 0 }, { unit: 1 }, { seatsMax: 5 }, { contributionUnits: 10_000_001n }, { stake: 0n }, { period: 60n }, { window: 40n }, { mode: chit.MODE.lottery }, { altIndex: 0 }]) {
      expect(chain.isTable(table(changes))).toBe(false);
    }
    // What a member cannot be charged by is not part of it.
    expect(chain.isTable(table({ onTime: 20n, lateBps: 0, maxDiscountBps: 100 }))).toBe(true);
  });

  it("is open only while it forms on Solana, organised by the service, with a seat free", () => {
    const host = wallet;
    const problem = (changes: Partial<chit.Circle> = {}, delegated = false) => chain.openTableProblem(config, view(table(changes), delegated), host, now);
    expect(problem()).toBeNull();
    expect(problem({ seats: 2 })).toBeNull();
    expect(chain.openTableProblem(config, null, host, now)).toContain("No circle");
    expect(chain.openTableProblem(config, view(table()), other, now)).toContain("does not organise");
    expect(problem({ seatsMax: 5 })).toContain("terms");
    expect(problem({ mint: config.usdcMint })).toContain("terms");
    expect(problem({ status: chit.STATUS.drawn })).toContain("started");
    expect(problem({}, true)).toContain("started");
    expect(problem({ seats: 3 })).toContain("full");
    expect(problem({ fillDeadline: BigInt(now - 1) })).toContain("no longer");
  });
});

describe("the deposit at join", () => {
  const practice = { flags: chit.CONSTANTS.circleFlags.practice, seatsMax: 3 };

  it("prepays every round of a test-token circle and a tenth more", () => {
    // Three rounds of 10 tokens: 33. With the 5 staked, the member is asked for 38.
    expect(chain.joinDeposit(practice, 10_000_000n)).toBe(33_000_000n);
    expect(chain.joinDeposit({ ...practice, seatsMax: 5 }, 10_000_000n)).toBe(55_000_000n);
    expect(chain.prepaidDeposit(10_000_000n, 3)).toBe(33_000_000n);
    // Whole atoms, rounded down.
    expect(chain.joinDeposit(practice, 1n)).toBe(3n);
    expect(chain.joinDeposit(practice, 7n)).toBe(23n);
    // The flag among others still counts.
    expect(chain.joinDeposit({ flags: 12, seatsMax: 3 }, 10n)).toBe(33n);
  });

  it("is the first round for any other circle", () => {
    expect(chain.joinDeposit({ flags: 0, seatsMax: 3 }, 10_000_000n)).toBe(10_000_000n);
    expect(chain.joinDeposit({ flags: chit.CONSTANTS.circleFlags.unwound, seatsMax: 12 }, 9n)).toBe(9n);
  });

  it("goes out with the join, in one transaction", async () => {
    const deposit = chain.joinDeposit(practice, 10_000_000n);
    const [step] = await chain.joinSteps(config, { wallet, circle, mint: config.practiceMint, deposit, openSession: null });
    expect(step.instructions.map((ix) => ix.data?.[0])).toEqual([chit.OPCODES.join, chit.OPCODES.deposit]);
    expect(dataOf(step.instructions[1])).toBe(`0a00${chit.toHex(chit.u64le(33_000_000n))}`);
  });
});

/** A token account as the SPL Token program lays it out: mint, owner, amount, and the state byte. */
function tokenBytes(mint: Address, owner: Address, amount: bigint, state = 1) {
  const data = new Uint8Array(165);
  data.set(getAddressEncoder().encode(mint), 0);
  data.set(getAddressEncoder().encode(owner), 32);
  u64(data, 64, amount);
  data[108] = state;
  return data;
}

describe("a wallet's funds", () => {
  it("are its lamports and its test tokens, read once", async () => {
    const ata = await chit.ataPda(wallet, config.practiceMint);
    const { rpc, calls } = fakeRpc(
      new Map<string, FakeAccount>([
        [wallet, { data: new Uint8Array(0), owner: SYSTEM, lamports: 5_000_000n }],
        [ata, { data: tokenBytes(config.practiceMint, wallet, 100_000_000n), owner: TOKEN_PROGRAM_ID, lamports: 2_039_280n }],
      ]),
    );
    expect(await chain.walletFunds(rpc, config, wallet)).toEqual({ lamports: 5_000_000n, tokens: 100_000_000n });
    expect(calls).toEqual([[wallet, ata]]);
    // A wallet nobody funded has no account at all.
    expect(await chain.walletFunds(rpc, config, other)).toEqual({ lamports: 0n, tokens: 0n });
  });

  it("count no account that is not the wallet's own test-token account", async () => {
    const ata = await chit.ataPda(wallet, config.practiceMint);
    const at = async (account: FakeAccount) => (await chain.walletFunds(fakeRpc(new Map([[ata, account]])).rpc, config, wallet)).tokens;
    expect(await at({ data: tokenBytes(config.usdcMint, wallet, 7n), owner: TOKEN_PROGRAM_ID })).toBe(0n);
    expect(await at({ data: tokenBytes(config.practiceMint, other, 7n), owner: TOKEN_PROGRAM_ID })).toBe(0n);
    expect(await at({ data: tokenBytes(config.practiceMint, wallet, 7n), owner: PROGRAM })).toBe(0n);
    expect(await at({ data: tokenBytes(config.practiceMint, wallet, 7n, 0), owner: TOKEN_PROGRAM_ID })).toBe(0n);
    expect(await at({ data: new Uint8Array(82), owner: TOKEN_PROGRAM_ID })).toBe(0n);
    expect(await at({ data: tokenBytes(config.practiceMint, wallet, 7n), owner: TOKEN_PROGRAM_ID })).toBe(7n);
  });
});

describe("what a receipt is owed", () => {
  // The fixture: an active circle; seat 0 is the organiser's, who took 25 out and was paid it.
  const running = chit.decodeCircle(sample("circle"));
  const receipt = chit.decodeReceipt(sample("receipt"));
  const closed = { ...running, status: chit.STATUS.closed };

  it("is what the program's `owed` gives a member", () => {
    expect([receipt.deposited[0], receipt.paid[0], running.seat[0].withdrawn[0], running.seat[0].credited[0]]).toEqual([550_000_000n, 25_000_000n, 25_000_000n, 550_000_000n]);
    expect(chain.receiptOwed(running, receipt, 0)).toBe(25_000_000n);
    expect(chain.receiptOwed(running, receipt, 1)).toBe(0n);
    // Closed: what was released, and any deposit the rollup never saw.
    expect(chain.receiptOwed(closed, receipt, 0)).toBe(25_000_000n);
    expect(chain.receiptOwed(closed, { ...receipt, deposited: [560_000_000n, 3n] }, 0)).toBe(35_000_000n);
    expect(chain.receiptOwed(closed, { ...receipt, deposited: [560_000_000n, 3n] }, 1)).toBe(3n);
    // Still running: an uncredited deposit is not owed back yet.
    expect(chain.receiptOwed(running, { ...receipt, deposited: [560_000_000n, 0n] }, 0)).toBe(25_000_000n);
    // Cancelled: everything deposited.
    expect(chain.receiptOwed({ ...running, status: chit.STATUS.cancelled }, receipt, 0)).toBe(550_000_000n);
    // Someone else's seat, or a seat nobody holds: nothing.
    expect(chain.receiptOwed(closed, { ...receipt, wallet: other }, 0)).toBe(0n);
    expect(chain.receiptOwed(closed, { ...receipt, seat: 31 }, 0)).toBe(0n);
    expect(chain.receiptOwed(closed, { ...receipt, seat: 32 }, 0)).toBe(0n);
  });

  it("is what the program's `owed` gives a guarantor", () => {
    // Seat 1 is guaranteed 40 by the fixture's guarantor.
    const guarantor = { ...receipt, kind: chit.CONSTANTS.receiptKind.guarantor, seat: 1, wallet: address(inputs.guarantor), deposited: [40_000_000n, 0n] as chit.Pair, paid: [0n, 0n] as chit.Pair };
    expect(running.seat[1].guarantee).toBe(40_000_000n);
    expect(chain.receiptOwed(running, guarantor, 0)).toBe(0n);
    expect(chain.receiptOwed(closed, guarantor, 0)).toBe(40_000_000n);
    expect(chain.receiptOwed(closed, guarantor, 1)).toBe(0n);
    // Its member left: the whole deposit, whatever the circle does.
    expect(chain.receiptOwed(running, { ...guarantor, seat: 2 }, 0)).toBe(40_000_000n);
    expect(chain.receiptOwed(running, { ...guarantor, seat: 31 }, 0)).toBe(40_000_000n);
  });

  it("says when `close_receipt` would take it", () => {
    expect(chain.receiptState(null, receipt)).toBe("settled");
    expect(chain.receiptState(running, receipt)).toBe("running");
    expect(chain.receiptState({ ...running, status: chit.STATUS.forming }, receipt)).toBe("running");
    expect(chain.receiptState(closed, receipt)).toBe("settled");
    expect(chain.receiptState(closed, { ...receipt, paid: [24_999_999n, 0n] })).toBe("unpaid");
    expect(chain.receiptState(closed, { ...receipt, deposited: [550_000_000n, 1n] })).toBe("unpaid");
    expect(chain.receiptState({ ...running, status: chit.STATUS.cancelled }, receipt)).toBe("unpaid");
    expect(chain.receiptState({ ...running, status: chit.STATUS.cancelled }, { ...receipt, paid: receipt.deposited })).toBe("settled");
    // A guarantor whose member left is not held by the running circle, only by what it is owed.
    const orphan = { ...receipt, kind: chit.CONSTANTS.receiptKind.guarantor, seat: 2, wallet: address(inputs.guarantor), deposited: [40_000_000n, 0n] as chit.Pair, paid: [0n, 0n] as chit.Pair };
    expect(chain.receiptState(running, orphan)).toBe("unpaid");
    expect(chain.receiptState(running, { ...orphan, paid: orphan.deposited })).toBe("settled");
  });
});

describe("return test funds", () => {
  const RENT = { receipt: 618_000n, session: 597_400n, token: 1_051_200n };
  const sessionKey = address(inputs.sessionKey);

  /** The circle the fixture wrote, as Solana would hold it at `status`, the organiser's seat having released `withdrawn`. */
  function circleBytes(status: number, withdrawn = 25_000_000n) {
    const data = sample("circle");
    data[C.status] = status;
    u64(data, C.seat + S.withdrawn, withdrawn);
    return data;
  }
  function grantBytes() {
    const data = new Uint8Array(104);
    data.set(new TextEncoder().encode("RKSESSN_"));
    data.set(getAddressEncoder().encode(wallet), 16);
    data.set(getAddressEncoder().encode(sessionKey), 48);
    return data;
  }
  /** A member back from a finished circle: 3,779,600 lamports, 105 test tokens, a receipt and a session grant. */
  async function world(changes: (accounts: Map<string, FakeAccount>, keys: { own: Address; theirs: Address }) => void = () => {}) {
    const [own, theirs] = await Promise.all([chit.ataPda(wallet, config.practiceMint), chit.ataPda(faucet, config.practiceMint)]);
    const accounts = new Map<string, FakeAccount>([
      [wallet, { data: new Uint8Array(0), owner: SYSTEM, lamports: 3_779_600n }],
      [own, { data: tokenBytes(config.practiceMint, wallet, 105_000_000n), owner: TOKEN_PROGRAM_ID, lamports: RENT.token }],
      [theirs, { data: tokenBytes(config.practiceMint, faucet, 9_000_000_000n), owner: TOKEN_PROGRAM_ID, lamports: RENT.token }],
      [circle, { data: circleBytes(chit.STATUS.closed), owner: PROGRAM, lamports: 42_000_000n }],
      [pdas.receipt, { data: sample("receipt"), owner: PROGRAM, lamports: RENT.receipt }],
      [pdas.session, { data: grantBytes(), owner: PROGRAM, lamports: RENT.session }],
    ]);
    changes(accounts, { own, theirs });
    const { rpc, calls } = fakeRpc(accounts);
    return { rpc, calls, own, theirs, accounts };
  }
  const ask = (rpc: chain.Rpcs["l1"], circles: Address[] = [circle]) => chain.returnFundsStep(rpc, config, { wallet, faucet, circles });

  it("closes the receipt and the session, returns every token and every lamport, in that order", async () => {
    const { rpc, calls, own, theirs } = await world();
    const plan = await ask(rpc);
    if (!plan.step) throw new Error(plan.reason);
    expect([plan.step.layer, plan.step.label, plan.reason]).toEqual(["l1", "Return test funds", null]);
    // Everything the wallet holds, the three rents that come back, less the one signature's fee.
    expect(plan.lamports).toBe(3_779_600n + 618_000n + 597_400n + 1_051_200n - 5_000n);
    expect(plan.lamports).toBe(6_041_200n);
    expect([plan.tokens, plan.receipts, plan.sessions]).toEqual([105_000_000n, [circle], [sessionKey]]);
    const ix = plan.step.instructions;
    expect(ix.map((i) => [i.programAddress, i.data?.[0]])).toEqual([
      [PROGRAM, chit.OPCODES.closeReceipt],
      [PROGRAM, chit.OPCODES.closeSession],
      [TOKEN_PROGRAM_ID, 3],
      [TOKEN_PROGRAM_ID, 9],
      [SYSTEM, 2],
    ]);
    // The program's own two, as it accepted them in the fixture run (which closed another member's receipt).
    expect(dataOf(ix[0])).toBe(recorded("closeReceipt").data);
    expect(ix[0].accounts?.map((a) => a.address)).toEqual([wallet, circle, pdas.receipt]);
    expect(dataOf(ix[1])).toBe(recorded("closeSession").data);
    expect(ix[1].accounts?.map((a) => a.address)).toEqual(recorded("closeSession").accounts.map(([account]: [string]) => account));
    expect(ix[1].accounts?.map((a) => a.address)).toEqual([wallet, pdas.session]);
    // Transfer: every atom, from the wallet's account to the faucet's, signed by the wallet.
    expect(dataOf(ix[2])).toBe(`03${chit.toHex(chit.u64le(105_000_000n))}`);
    expect(ix[2].accounts?.map((a) => a.address)).toEqual([own, theirs, wallet]);
    // CloseAccount: the rent comes back to the wallet, which the last instruction empties.
    expect(dataOf(ix[3])).toBe("09");
    expect(ix[3].accounts?.map((a) => a.address)).toEqual([own, wallet, wallet]);
    expect(dataOf(ix[4])).toBe(`02000000${chit.toHex(chit.u64le(6_041_200n))}`);
    expect(ix[4].accounts?.map((a) => a.address)).toEqual([wallet, faucet]);
    // The wallet alone signs.
    const signers = new Set(ix.flatMap((i) => (i.accounts ?? []).filter((a) => a.role >= 2).map((a) => a.address)));
    expect([...signers]).toEqual([wallet]);
    // Every balance came from one read.
    expect(calls).toEqual([[wallet, own, theirs, circle, pdas.receipt, pdas.session]]);
  });

  it("takes each rent from the account that holds it", async () => {
    // Mainnet's figures instead of devnet's: nothing is assumed.
    const { rpc } = await world((accounts, { own }) => {
      accounts.get(pdas.receipt)!.lamports = 1_670_400n;
      accounts.get(pdas.session)!.lamports = 1_614_720n;
      accounts.get(own)!.lamports = 2_039_280n;
    });
    const plan = await ask(rpc);
    expect(plan.step && plan.lamports).toBe(3_779_600n + 1_670_400n + 1_614_720n + 2_039_280n - 5_000n);
    // Another fee, when the caller knows of one.
    const dearer = await chain.returnFundsStep(rpc, config, { wallet, faucet, circles: [circle], fee: 10_000n });
    expect(dearer.step && dearer.lamports).toBe(3_779_600n + 1_670_400n + 1_614_720n + 2_039_280n - 10_000n);
  });

  it("refuses, and builds nothing, while a circle of the wallet's is not over", async () => {
    for (const status of [chit.STATUS.forming, chit.STATUS.drawn, chit.STATUS.active]) {
      const { rpc } = await world((accounts) => (accounts.get(circle)!.data = circleBytes(status)));
      const plan = await ask(rpc);
      expect(plan.step).toBeNull();
      expect(plan.reason).toContain("has not finished");
    }
    // Delegated: Solana's copy is the last commit, and it says active.
    const { rpc } = await world((accounts) => accounts.set(circle, { data: circleBytes(chit.STATUS.active), owner: DELEGATION_PROGRAM_ID }));
    expect((await ask(rpc)).reason).toContain("has not finished");
  });

  it("refuses while a finished circle still owes the wallet: `pay` could only pay the account this closes", async () => {
    // Closed, 30 released, 25 paid.
    const owed = await world((accounts) => (accounts.get(circle)!.data = circleBytes(chit.STATUS.closed, 30_000_000n)));
    const plan = await ask(owed.rpc);
    expect([plan.step, plan.reason]).toEqual([null, "A finished circle has not paid you yet. Return test funds once its payout has arrived."]);
    // Cancelled and not refunded.
    const cancelled = await world((accounts) => (accounts.get(circle)!.data = circleBytes(chit.STATUS.cancelled)));
    expect((await ask(cancelled.rpc)).reason).toContain("has not paid you yet");
    // A circle the phone forgot is found on Solana and counts all the same.
    expect((await ask(owed.rpc, [])).reason).toContain("has not paid you yet");
    // An account at the circle's address that cannot be read is not taken for "gone".
    const garbled = await world((accounts) => (accounts.get(circle)!.data = new Uint8Array(6000)));
    expect((await ask(garbled.rpc)).reason).toContain("could not be read");
  });

  it("closes a receipt whose circle the organiser already closed, and finds one the phone forgot", async () => {
    const gone = await world((accounts) => accounts.delete(circle));
    const plan = await ask(gone.rpc, []);
    expect(plan.step && plan.receipts).toEqual([circle]);
    expect(plan.step && plan.lamports).toBe(6_041_200n);
    // Lamports someone sent to the old address make it no circle.
    const dust = await world((accounts) => accounts.set(circle, { data: new Uint8Array(0), owner: SYSTEM, lamports: 1n }));
    expect((await ask(dust.rpc)).step).not.toBeNull();
  });

  it("skips what is not there: no receipt, no grant, no tokens, no token account", async () => {
    // A remembered circle the wallet has no receipt in, and no grant.
    const bare = await world((accounts) => {
      accounts.delete(pdas.receipt);
      accounts.delete(pdas.session);
    });
    const plan = await ask(bare.rpc);
    if (!plan.step) throw new Error(plan.reason);
    expect(plan.step.instructions.map((i) => i.data?.[0])).toEqual([3, 9, 2]);
    expect([plan.receipts, plan.sessions, plan.lamports]).toEqual([[], [], 3_779_600n + 1_051_200n - 5_000n]);
    // An empty token account is closed without a transfer, and the faucet's is not needed.
    const empty = await world((accounts, { own, theirs }) => {
      accounts.get(own)!.data = tokenBytes(config.practiceMint, wallet, 0n);
      accounts.delete(theirs);
    });
    const emptied = await ask(empty.rpc);
    expect(emptied.step?.instructions.map((i) => i.data?.[0])).toEqual([chit.OPCODES.closeReceipt, chit.OPCODES.closeSession, 9, 2]);
    expect(emptied.step && emptied.tokens).toBe(0n);
    // No token account: SOL only.
    const none = await world((accounts, { own }) => accounts.delete(own));
    const sol = await ask(none.rpc);
    expect(sol.step?.instructions.map((i) => i.data?.[0])).toEqual([chit.OPCODES.closeReceipt, chit.OPCODES.closeSession, 2]);
    expect(sol.step && [sol.tokens, sol.lamports]).toEqual([0n, 3_779_600n + 618_000n + 597_400n - 5_000n]);
  });

  it("refuses what could not land", async () => {
    const reason = async (changes: Parameters<typeof world>[0]) => (await ask((await world(changes)).rpc)).reason;
    expect(await reason((accounts, { theirs }) => accounts.delete(theirs))).toContain("faucet has no token account");
    expect(await reason((accounts, { own }) => (accounts.get(own)!.data = tokenBytes(config.practiceMint, wallet, 5n, 2)))).toContain("frozen");
    // The fee is taken before any rent comes back.
    expect(await reason((accounts) => (accounts.get(wallet)!.lamports = 4_999n))).toContain("too little SOL");
    expect(await reason((accounts) => accounts.delete(wallet))).toContain("too little SOL");
    const { rpc } = await world();
    expect((await chain.returnFundsStep(rpc, config, { wallet, faucet: wallet, circles: [] })).reason).toContain("where the funds go back");
    // Exactly the fee: the accounts close, the tokens go back, and the rents are what is left to send.
    const exact = await ask((await world((accounts) => (accounts.get(wallet)!.lamports = 5_000n))).rpc);
    expect(exact.step && exact.lamports).toBe(618_000n + 597_400n + 1_051_200n);
  });

  it("sends the SOL elsewhere when asked: a table the member hosted returns it to whoever funded it", async () => {
    const { rpc, theirs } = await world();
    const plan = await chain.returnFundsStep(rpc, config, { wallet, faucet, circles: [circle], sweepTo: other });
    if (!plan.step) throw new Error(plan.reason);
    expect(plan.step.instructions[2].accounts?.[1].address).toBe(theirs);
    expect(plan.step.instructions[4].accounts?.map((a) => a.address)).toEqual([wallet, other]);
  });

  it("fits one transaction at its limit, and refuses beyond it", async () => {
    // Ten receipts of circles that are gone, plus the fixture's and its grant.
    const extra = Array.from({ length: 10 }, (_, n) => key(100 + n));
    const receipts = await Promise.all(extra.map((gone) => chit.receiptPda(PROGRAM, gone, wallet)));
    const many = (count: number) =>
      world((accounts) => {
        accounts.delete(pdas.session);
        accounts.delete(pdas.receipt);
        for (const [n, gone] of extra.slice(0, count).entries()) {
          const data = sample("receipt");
          data.set(getAddressEncoder().encode(gone), R.circle);
          accounts.set(receipts[n], { data, owner: PROGRAM, lamports: RENT.receipt });
        }
      });
    const most = await chain.returnFundsStep((await many(10)).rpc, config, { wallet, faucet, circles: extra, sweepTo: other });
    if (!most.step) throw new Error(most.reason);
    expect(most.receipts).toHaveLength(10);
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(wallet, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash(SYSTEM), lastValidBlockHeight: 1n }, m),
      (m) => appendTransactionMessageInstructions(most.step.instructions, m),
    );
    expect(getTransactionEncoder().encode(compileTransaction(message)).length).toBeLessThanOrEqual(1232);
    // One more close than fits: with the grant back, eleven.
    const over = await many(10);
    over.accounts.set(pdas.session, { data: grantBytes(), owner: PROGRAM, lamports: RENT.session });
    const refused = await chain.returnFundsStep(fakeRpc(over.accounts).rpc, config, { wallet, faucet, circles: extra });
    expect([refused.step, refused.reason]).toEqual([null, expect.stringContaining("Too many")]);
  });
});

describe("explorer links", () => {
  const signature = "5ig";
  it("point at devnet for Solana and at the rollup's own RPC for the rollup", () => {
    expect(chain.explorerUrl("l1", signature, "solana:devnet", "https://devnet-as.magicblock.app")).toBe("https://explorer.solana.com/tx/5ig?cluster=devnet");
    expect(chain.explorerUrl("rollup", signature, "solana:devnet", "https://devnet-as.magicblock.app")).toBe("https://explorer.solana.com/tx/5ig?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app");
    expect(chain.explorerUrl("l1", signature, "solana:mainnet", "https://as.magicblock.app")).toBe("https://explorer.solana.com/tx/5ig");
  });

  it("never carry a private rollup's login token", () => {
    expect(chain.explorerUrl("rollup", signature, "solana:devnet", "https://devnet-tee.magicblock.app/?token=secret")).toBe("https://explorer.solana.com/tx/5ig?cluster=custom&customUrl=https%3A%2F%2Fdevnet-tee.magicblock.app");
  });
});
