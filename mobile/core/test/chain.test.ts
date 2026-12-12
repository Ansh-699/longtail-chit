import { address, createKeyPairSignerFromPrivateKeyBytes, getBase64Encoder, getTransactionDecoder, partiallySignTransaction, type Instruction, type Transaction } from "@solana/kit";
import * as chit from "chit-client";
import { DELEGATION_PROGRAM_ID, keyPairSigner, transferInstruction, type Actor } from "rollup-kit-web";
import { describe, expect, it } from "vitest";

import * as chain from "../chain.ts";
import { circleCard } from "../model.ts";
import { ensureSession, newSession, SESSION_SECONDS } from "../session.ts";
import { fakeRpc, fixture, memoryStore, PROGRAM, sample, sendRpc, type FakeAccount } from "./helpers.ts";

const { inputs, pdas } = fixture;
const config: chain.ChainConfig = { program: PROGRAM, validator: address(inputs.validator), usdcMint: address(inputs.usdcMint), practiceMint: address(inputs.practiceMint), cluster: "solana:devnet" };
const local = { ...config, validator: null };
const [organiser, member1, circle] = [address(inputs.organiser), address(inputs.member1), address(pdas.circle)];
const owner: Actor = { signer: organiser, owner: organiser };
const session: Actor = { signer: address(inputs.sessionKey), owner: organiser, session: address(pdas.session) };

const plain = (ix: Instruction) => ({ program: ix.programAddress, data: chit.toHex(ix.data ?? []), accounts: (ix.accounts ?? []).map((a) => `${a.address}:${a.role}`) });
const recorded = (name: string) => fixture.instructions.find((i: { name: string }) => i.name === name);
const dataOf = (ix: Instruction) => chit.toHex(ix.data ?? []);

/** Both layers serving the fixture's accounts, the circle delegated. */
async function world(delegated = true) {
  const l1 = new Map<string, FakeAccount>([
    [circle, { data: sample("circle"), owner: delegated ? DELEGATION_PROGRAM_ID : PROGRAM }],
    [pdas.receipt, { data: sample("receipt"), owner: PROGRAM }],
    [pdas.record, { data: sample("record"), owner: PROGRAM }],
  ]);
  // The rollup is one round ahead of what mainnet has.
  const ahead = sample("circle");
  ahead[chit.LAYOUTS.Circle.fields.round] = 3;
  const rollup = new Map<string, FakeAccount>([
    [circle, { data: ahead, owner: PROGRAM }],
    [pdas.sponsor, { data: sample("sponsor"), owner: PROGRAM }],
    [pdas.live, { data: sample("live"), owner: PROGRAM }],
    [pdas.ref, { data: sample("ref"), owner: PROGRAM }],
  ]);
  const [a, b] = [fakeRpc(l1), fakeRpc(rollup)];
  return { rpcs: { l1: a.rpc, rollup: b.rpc }, l1, rollup, calls: { l1: a.calls, rollup: b.calls } };
}

describe("reading a circle", () => {
  it("takes the running copy from the rollup and the committed one from mainnet", async () => {
    const w = await world();
    const view = (await chain.readCircle(w.rpcs, config, circle, organiser))!;
    expect([view.delegated, view.circle.round, view.committed.round]).toEqual([true, 3, 2]);
    expect(view.receipt?.wallet).toBe(organiser);
    expect([view.live?.round, view.ref?.slots.length]).toEqual([1, 16]);
    // One call to mainnet; the rollup's `Live` and `Ref` are read at the nonces its circle and sponsor keep.
    expect([w.calls.l1.length, w.calls.rollup.length]).toEqual([1, 2]);
    expect(w.calls.rollup).toEqual([
      [circle, pdas.sponsor],
      [pdas.live, pdas.ref],
    ]);
    expect(w.calls.l1[0]).toEqual([circle, pdas.receipt]);
    // The screens work on what was read.
    expect(circleCard(view.circle, view.live, view.ref, view.receipt, organiser, 0).progress).toBe("Round 3 of 3");
  });

  it("reads a circle that is not delegated from mainnet alone", async () => {
    const w = await world(false);
    const view = (await chain.readCircle(w.rpcs, config, circle, null))!;
    expect([view.delegated, view.circle.round, view.receipt]).toEqual([false, 2, null]);
  });

  it("returns nothing for an address that is not a circle", async () => {
    const w = await world();
    expect(await chain.readCircle(w.rpcs, config, address(pdas.receipt), null)).toBeNull();
    expect(await chain.readCircle(w.rpcs, config, address(inputs.cancelled), null)).toBeNull();
    expect((await chain.readRecord(w.rpcs, config, organiser))?.circlesDone).toBe(1);
    expect(await chain.readRecord(w.rpcs, config, member1)).toBeNull();
  });
});

describe("what the app sends", () => {
  it("joins with one mainnet transaction: stake, first deposit, session key", async () => {
    const open = await chit.openSession(PROGRAM, { owner: organiser, key: session.signer, expiresAt: inputs.sessionExpiresAt });
    const steps = await chain.joinSteps(config, { wallet: organiser, circle, mint: config.usdcMint, deposit: 500_000_000n, openSession: open });
    expect(steps.length).toBe(1);
    expect(steps[0].layer).toBe("l1");
    // The same three instructions the program accepted in the fixture run.
    expect(steps[0].instructions.map(dataOf)).toEqual([recorded("join").data, recorded("deposit").data, recorded("openSession").data]);
    // Without a deposit or a new session it is the join alone.
    const bare = await chain.joinSteps(config, { wallet: organiser, circle, mint: config.usdcMint, deposit: 0n, openSession: null });
    expect(bare[0].instructions.length).toBe(1);
  });

  it("creates a circle and takes its first seat in one transaction", async () => {
    const { circle: made, steps } = await chain.createSteps(config, { organiser, terms: { ...inputs.terms, altIndex: chit.CONSTANTS.noAlt }, mint: config.usdcMint, openSession: null });
    expect(made).toBe(circle);
    expect(steps[0].instructions.map((ix) => ix.data?.[0])).toEqual([chit.OPCODES.createCircle, chit.OPCODES.join]);
    expect(steps[0].layer).toBe("l1");
  });

  it("creates, takes a seat, funds all five practice rounds and authorizes one session in a single signature", async () => {
    const open = await chit.openSession(PROGRAM, { owner: organiser, key: session.signer, expiresAt: inputs.sessionExpiresAt });
    const { steps } = await chain.createSteps(config, { organiser, terms: chain.practiceTerms(1_800_000_000, 1n), mint: config.practiceMint, deposit: 100_000_000n, openSession: open });
    expect(steps.length).toBe(1);
    expect(steps[0].instructions.map((ix) => ix.data?.[0])).toEqual([chit.OPCODES.createCircle, chit.OPCODES.join, chit.OPCODES.deposit, chit.OPCODES.openSession]);
  });

  it("tops up on mainnet and credits in the rollup", async () => {
    const view = (await chain.readCircle((await world()).rpcs, config, circle, organiser))!;
    const steps = await chain.topUpSteps(config, view, { wallet: organiser, mint: config.usdcMint, k: 0, amount: 500_000_000n, openSession: null });
    expect(steps.map((s) => [s.layer, s.instructions.map((ix) => ix.data?.[0])])).toEqual([
      ["l1", [chit.OPCODES.deposit]],
      ["rollup", [chit.OPCODES.credit]],
    ]);
    expect(dataOf(steps[0].instructions[0])).toBe(recorded("deposit").data);
    // A circle that is still forming has no rollup ledger to credit.
    const forming = { ...view, circle: { ...view.circle, status: chit.STATUS.forming } };
    expect((await chain.topUpSteps(config, forming, { wallet: organiser, mint: config.usdcMint, k: 0, amount: 1n, openSession: null })).length).toBe(1);
  });

  it("commits a bid, keeps its salt, and reveals the same bid", async () => {
    const view = (await chain.readCircle((await world()).rpcs, config, circle, organiser))!;
    const salt = chit.fromHex(inputs.bid.salt);
    const { steps, pending } = await chain.bidSteps(config, view, session, inputs.bid.seat, inputs.bid.discountBps, salt);
    // In the rollup the bid goes into the rollup's ephemeral book, as the program recorded it.
    expect(plain(steps[0].instructions[0])).toEqual(plain(await chit.placeBid(PROGRAM, { actor: session, circle, sealNonce: chit.fromHex(inputs.sealNonce), seat: 0, commit: chit.fromHex(inputs.bid.commit) }, config.validator)));
    expect(steps[0].instructions[0].accounts?.[2]?.address).toBe(pdas.bids);
    expect(dataOf(steps[0].instructions[0])).toBe(recorded("placeBid").data);
    expect(pending).toEqual({ round: 3, seat: 0, discountBps: 1_200, salt: inputs.bid.salt });
    const reveal = await chain.revealSteps(config, view, session, pending!);
    expect(dataOf(reveal[0].instructions[0])).toBe(recorded("revealBid").data);
    expect(reveal[0].instructions[0].accounts?.map((a) => a.address)).toEqual(recorded("revealBid").accounts.map(([key]: [string]) => key));
    expect([steps[0].layer, reveal[0].layer]).toEqual(["rollup", "rollup"]);
  });

  it("sends a plain bid to a sealed book, with the permission account in the rollup, and keeps a copy", async () => {
    const view = (await chain.readCircle((await world()).rpcs, config, circle, organiser))!;
    const tee = { ...view, circle: { ...view.circle, sealing: chit.SEALING.tee } };
    const { steps, pending } = await chain.bidSteps(config, tee, owner, 1, 700, new Uint8Array(32));
    // The sealed book serves no wallet, so the phone's copy is the only one the member can see.
    expect(pending).toEqual({ round: view.circle.round, seat: 1, discountBps: 700, salt: null });
    await expect(chain.revealSteps(config, tee, owner, pending)).rejects.toThrow("nothing to reveal");
    expect(steps[0].instructions[0].accounts?.at(-1)?.address).toBe(await chit.permissionPda(address(pdas.bids)));
    // Local mode: the same bid without it.
    const flat = await chain.bidSteps(local, { ...tee, delegated: false }, owner, 1, 700, new Uint8Array(32));
    expect(flat.steps[0].instructions[0].accounts?.length).toBe(5);
  });

  it("asks the rollup for a withdrawal and can collect it on mainnet itself", async () => {
    const view = (await chain.readCircle((await world()).rpcs, config, circle, organiser))!;
    const steps = await chain.withdrawSteps(config, view, session, config.usdcMint, 0, 25_000_000n);
    expect(dataOf(steps[0].instructions[0])).toBe(recorded("requestWithdrawal").data);
    expect(steps[0].instructions[0].accounts?.length).toBe(recorded("requestWithdrawal").accounts.length);
    const pay = await chain.payStep(config, circle, organiser, config.usdcMint, 0);
    expect([pay.layer, dataOf(pay.instructions[0])]).toEqual(["l1", recorded("pay").data]);
    const due = await chain.payDueSteps(config, view, session, 0, 100_000_000n);
    expect(dataOf(due[0].instructions[0])).toBe(recorded("payDue").data);
  });

  it("knows what a circle needs before its first round", async () => {
    const view = (await chain.readCircle((await world()).rpcs, config, circle, organiser))!;
    const seed = new Uint8Array(32).fill(9);
    const at = (status: number, live = view.live) => chain.startSteps(config, { ...view, live, committed: { ...view.committed, status } }, organiser, seed);
    expect((await at(chit.STATUS.forming))[0].instructions.map((ix) => ix.data?.[0])).toEqual([chit.OPCODES.start]);
    const activate = (await at(chit.STATUS.drawn))[0];
    // A compute limit of 400,000, then activate with both delegation tails.
    expect(chit.toHex(activate.instructions[0].data ?? [])).toBe("02801a0600");
    expect(activate.instructions[1].accounts?.length).toBe(recorded("activate").accounts.length);
    expect((await at(chit.STATUS.active, null))[0].instructions[0].data?.[0]).toBe(chit.OPCODES.seal);
    expect(await at(chit.STATUS.active)).toEqual([]);
    expect(await at(chit.STATUS.closed)).toEqual([]);
  });
});

describe("sending the steps", () => {
  it("has the phone wallet sign and send mainnet steps, and the session key sign rollup ones", async () => {
    const [phone, key] = await Promise.all([1, 2].map((n) => createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(n))));
    const confirmed = { confirmationStatus: "confirmed", err: null };
    const [l1, rollup] = [sendRpc([confirmed]), sendRpc([confirmed])];
    const asked: Transaction[] = [];
    const wallet = {
      address: phone.address,
      signAndSend: async (transaction: Transaction) => (asked.push(transaction), (await partiallySignTransaction([phone.keyPair], transaction)).signatures[phone.address]!),
    };
    const steps: chain.Step[] = [
      { layer: "l1", label: "Join", instructions: [transferInstruction(phone.address, key.address, 1)] },
      { layer: "rollup", label: "Bid", instructions: [transferInstruction(key.address, phone.address, 1)] },
    ];
    const signers = { wallet, session: keyPairSigner(key) };
    await chain.run({ l1: l1.rpc, rollup: rollup.rpc }, config, signers, steps);
    // The wallet sent the mainnet step itself; the session key's rollup step went out through the rollup.
    expect([asked.length, l1.calls.sent.length, rollup.calls.sent.length]).toEqual([1, 0, 1]);
    // Local mode has no rollup: both steps are mainnet transactions for the wallet.
    await chain.run({ l1: l1.rpc, rollup: rollup.rpc }, local, signers, steps);
    expect([asked.length, l1.calls.sent.length, rollup.calls.sent.length]).toEqual([3, 0, 1]);
  });
});

describe("a rollup step and its signer", () => {
  /** Who must sign the one transaction `rpc` was sent, and whether each did. */
  const signedBy = (wire: string) => Object.entries(getTransactionDecoder().decode(getBase64Encoder().encode(wire)).signatures).map(([who, signature]) => [who, signature !== null]);

  it("opens a circle's rollup accounts with the session key's signature alone", async () => {
    const [phone, key] = await Promise.all([1, 2].map((n) => createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(n))));
    const view = (await chain.readCircle((await world()).rpcs, config, circle, organiser))!;
    const unsealed = { ...view, live: null, committed: { ...view.committed, status: chit.STATUS.active } };
    const steps = await chain.startSteps(config, unsealed, phone.address, new Uint8Array(32), key.address);
    expect(steps.map((step) => [step.layer, step.instructions[0].data?.[0]])).toEqual([["rollup", chit.OPCODES.seal]]);
    const rollup = sendRpc([{ confirmationStatus: "confirmed", err: null }]);
    const wallet = { address: phone.address, signAndSend: async () => Promise.reject(new Error("the wallet signs nothing in the rollup")) };
    await chain.run({ l1: sendRpc([]).rpc, rollup: rollup.rpc }, config, { wallet, session: keyPairSigner(key) }, steps);
    // The rollup has every signature the transaction needs: the session key's, which pays nothing there.
    expect(signedBy(rollup.calls.sent[0])).toEqual([[key.address, true]]);
  });

  it("renews a session that ran out before a rollup step, so the step has its signature", async () => {
    const phone = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(1));
    const view = (await chain.readCircle((await world()).rpcs, config, circle, organiser))!;
    const store = memoryStore();
    const now = 1_800_000_000;
    const old = await newSession(store, PROGRAM, phone.address, now - SESSION_SECONDS - 1);
    // Expired: the actor falls back to the wallet, whose signature `run` never adds to a rollup step.
    const stale = await chain.withdrawSteps(config, view, chain.rollupActor(phone.address, old.session, now), config.usdcMint, 0, 1n);
    expect(stale[0].instructions[0].accounts?.[0]).toMatchObject({ address: phone.address });
    // So the step is built with a session that works, opened in a mainnet step first.
    const ensured = await ensureSession(store, PROGRAM, phone.address, now);
    expect(ensured.open).not.toBeNull();
    const steps = await chain.withSession(phone.address, ensured, now, (who) => chain.withdrawSteps(config, view, who, config.usdcMint, 0, 1n));
    expect(steps.map((step) => step.label)).toEqual(["Renew the session key", "Withdraw"]);
    const [l1, rollup] = [sendRpc([{ confirmationStatus: "confirmed", err: null }]), sendRpc([{ confirmationStatus: "confirmed", err: null }])];
    const asked: Transaction[] = [];
    const wallet = { address: phone.address, signAndSend: async (transaction: Transaction) => (asked.push(transaction), (await partiallySignTransaction([phone.keyPair], transaction)).signatures[phone.address]!) };
    await chain.run({ l1: l1.rpc, rollup: rollup.rpc }, config, { wallet, session: keyPairSigner(ensured.session.key) }, steps);
    expect(asked.length).toBe(1);
    expect(signedBy(rollup.calls.sent[0])).toEqual([[ensured.session.key.address, true]]);
    // A session still good for days is used as it is.
    const kept = await ensureSession(store, PROGRAM, phone.address, now);
    expect(kept.open).toBeNull();
    expect((await chain.withSession(phone.address, kept, now, (who) => chain.withdrawSteps(config, view, who, config.usdcMint, 0, 1n))).length).toBe(1);
  });
});

describe("terms", () => {
  const now = 1_800_000_000;
  const good = chain.practiceTerms(now, 7n);

  it("offers a practice circle the program accepts", () => {
    expect(chain.termsProblem(good, now)).toBeNull();
    expect([good.seatsMax, good.period, good.window]).toEqual([5, 60, 40]);
  });

  it("says what is wrong with terms the program would refuse", () => {
    const problem = (changes: Partial<chit.Terms>) => chain.termsProblem({ ...good, ...changes }, now);
    expect(problem({ seatsMax: 2 })).toContain("3 to 32 seats");
    expect(problem({ seatsMax: 33 })).toContain("3 to 32 seats");
    expect(problem({ contributionUnits: 0 })).toContain("more than zero");
    expect(problem({ period: 59 })).toContain("period");
    expect(problem({ window: 61 })).toContain("inside the period");
    expect(problem({ window: 19 })).toContain("inside the period");
    expect(problem({ onTime: 41 })).toContain("on-time");
    expect(problem({ onTime: 0 })).toContain("on-time");
    expect(problem({ fillDeadline: now })).toContain("has passed");
    expect(problem({ maxDiscountBps: 4_001 })).toContain("40%");
    expect(problem({ lateBps: 2_001 })).toContain("20%");
    expect(problem({ holdbackNewBps: 10_001 })).toContain("100%");
  });
});

it("routes recovery instructions to the correct layer and refuses a non-member record", async () => {
  const view = (await chain.readCircle((await world()).rpcs, config, circle, organiser))!;
  for (const name of ["cancel", "leave", "credit", "tick", "finish", "record", "closeReceipt"] as const) {
    const step = await chain.circleStep(config, view, organiser, name);
    expect(step.layer).toBe(["credit", "tick", "finish"].includes(name) ? "rollup" : "l1");
    expect(step.instructions[0].data?.[0]).toBe(chit.OPCODES[name]);
    expect(step.instructions[0].accounts?.some((a) => a.address === circle)).toBe(true);
  }
  await expect(chain.circleStep(config, view, address(inputs.guarantor), "record")).rejects.toThrow("No seat");
});

it("filters wallet receipts and session grants by signer, owner and canonical PDA", async () => {
  const data = new Uint8Array(104);
  data.set(new TextEncoder().encode("RKSESSN_"));
  const { getAddressEncoder } = await import("@solana/kit");
  data.set(getAddressEncoder().encode(organiser), 16);
  data.set(getAddressEncoder().encode(session.signer), 48);
  const rpc = (bytes: Uint8Array, key: string) => ({
    getProgramAccounts: () => ({send: async () => [[key, PROGRAM], [key, member1], [circle, PROGRAM]].map(([pubkey, owner]) =>
      ({pubkey, account: {owner, data: [Buffer.from(bytes).toString("base64"), "base64"]}}))}),
  } as unknown as chain.Rpcs["l1"]);
  const grants = rpc(data, pdas.session);
  expect((await chain.walletGrants(grants, PROGRAM, organiser)).map(g=>g.key)).toEqual([session.signer]);
  expect(await chain.walletGrants(grants, PROGRAM, member1)).toEqual([]);
  const receipts = rpc(sample("receipt"), pdas.receipt);
  expect(await chain.walletReceipts(receipts, PROGRAM, organiser)).toEqual([circle]);
  expect(await chain.walletReceipts(receipts, PROGRAM, member1)).toEqual([]);
});

it("only the organiser can reclaim an undelegated, finished circle's rent", async () => {
  const view = (await chain.readCircle((await world(false)).rpcs, config, circle, organiser))!;
  await expect(chain.circleStep(config, view, organiser, "closeCircle")).rejects.toThrow("organiser");
  const finished = {...view,circle:{...view.circle,status:chit.STATUS.closed}};
  await expect(chain.circleStep(config, finished, member1, "closeCircle")).rejects.toThrow("organiser");
  await expect(chain.circleStep(config, {...finished, delegated:true}, organiser, "closeCircle")).rejects.toThrow("organiser");
  const step = await chain.circleStep(config, finished, organiser, "closeCircle");
  expect(step.layer).toBe("l1");
  expect(step.instructions[0].data?.[0]).toBe(chit.OPCODES.closeCircle);
});

describe("first-time guarantees", () => {
  const wallet = address(inputs.guarantor);
  const target = { seat: 1, member: member1, amount: BigInt(inputs.guarantee.amount) };
  async function invite() {
    const w = await world(false);
    const original = (await chain.readCircle(w.rpcs, config, circle, wallet))!;
    const forming = {
      ...original.committed, status: chit.STATUS.forming, guaranteed: 0n,
      seat: original.committed.seat.map(s => ({ ...s, guarantor: address("11111111111111111111111111111111"), guarantee: 0n })),
    };
    return { ...original, circle: forming, committed: forming };
  }

  it("binds the seat and selected member in a single wallet instruction matching the accepted SBF fixture", async () => {
    const view = await invite();
    expect(chain.guaranteeTargets(config, view, wallet)).toHaveLength(3);
    const step = await chain.firstGuaranteeStep(config, view, wallet, target);
    expect(step.layer).toBe("l1");
    expect(step.instructions).toHaveLength(1);
    expect(dataOf(step.instructions[0])).toBe(recorded("firstGuarantee").data);
    expect(step.instructions[0].accounts?.[0].address).toBe(wallet);
  });

  it("refuses occupied, moved, vacant, nonforming, delegated and unknown-mint seats or an existing receipt", async () => {
    const view = await invite();
    const c = view.committed;
    expect(chain.guaranteeTargets(config, view, organiser)).toEqual([]);
    for (const invalid of [
      { ...view, receipt: chit.decodeReceipt(sample("receipt")) },
      { ...view, delegated: true },
      { ...view, committed: { ...c, status: chit.STATUS.drawn } },
      { ...view, committed: { ...c, mint: config.practiceMint } },
      ...[{ guarantor: wallet }, { guarantor: organiser }, { member: organiser }, { status: chit.SEAT_STATUS.vacant }].map(patch =>
        ({ ...view, committed: { ...c, seat: c.seat.map((s,i) => i === 1 ? { ...s, ...patch } : s) } })),
    ]) await expect(chain.firstGuaranteeStep(config, invalid, wallet, target)).rejects.toThrow("member");
    await expect(chain.firstGuaranteeStep(config, view, wallet, { ...target, seat: 32 })).rejects.toThrow("member");
  });

  it("rejects zero, negative and overflowing grants without rounding the smallest allowed amount", async () => {
    const view = await invite();
    view.committed.guaranteed = chit.U64_MAX - 1n;
    for (const amount of [0n, -1n, 2n, chit.U64_MAX + 1n])
      await expect(chain.firstGuaranteeStep(config, view, wallet, { ...target, amount })).rejects.toThrow("token limit");
    const step = await chain.firstGuaranteeStep(config, view, wallet, { ...target, amount: 1n });
    expect(dataOf(step.instructions[0]).slice(4,20)).toBe("0100000000000000");
  });
});
