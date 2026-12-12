import { readFileSync } from "node:fs";
import { AccountRole, address, type AccountMeta, type Address, type Instruction } from "@solana/kit";
import { tryDecode, ZERO_ADDRESS, type Actor } from "rollup-kit-web";
import { describe, expect, it } from "vitest";

import * as chit from "../src/index.ts";

// Written by `programs/chit/tests/abi_fixtures.rs` from LiteSVM runs in
// which every recorded instruction succeeded.
const fixture = JSON.parse(readFileSync(new URL("../fixtures/chit.json", import.meta.url), "utf8"));
const bytes = (hex: string) => chit.fromHex(hex);

const program = address(fixture.programId);
const inputs = fixture.inputs;
const pdas = fixture.pdas as Record<string, Address>;
const validator = address(inputs.validator);
const [usdc, alt] = [address(inputs.usdcMint), address(inputs.altMint)];
const [organiser, member1, member2] = [address(inputs.organiser), address(inputs.member1), address(inputs.member2)];
const circle = pdas.circle;
/** The nonce the program sealed the circle at, which every address of its bids and `Live` ends with. */
const sealNonce = chit.fromHex(inputs.sealNonce);
/** The nonces of `Ref` (kept by the sponsor) and of the circle's crank (kept by the circle). */
const [refNonce, crankNonce] = [chit.fromHex(inputs.refNonce), chit.fromHex(inputs.crankNonce)];

/** Bigints as decimal strings and bytes as hex, the way the fixture holds them. */
function plainValues(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return chit.toHex(value);
  if (Array.isArray(value)) return value.map(plainValues);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plainValues(v)]));
  return value;
}

/** An instruction in the fixture's form: hex data and `[address, signer, writable]` accounts. */
function plain(ix: Instruction) {
  const signer = (m: AccountMeta) => m.role === AccountRole.READONLY_SIGNER || m.role === AccountRole.WRITABLE_SIGNER;
  const writable = (m: AccountMeta) => m.role === AccountRole.WRITABLE || m.role === AccountRole.WRITABLE_SIGNER;
  return { data: chit.toHex(ix.data ?? []), accounts: (ix.accounts ?? []).map((m) => [m.address, signer(m), writable(m)]) };
}
const recorded = (name: string) => {
  const found = fixture.instructions.find((i: { name: string }) => i.name === name);
  if (!found) throw new Error(`no ${name} in the fixture`);
  return { data: found.data, accounts: found.accounts };
};

describe("constants and layouts", () => {
  it("has the program's opcodes, limits and enums", () => {
    expect(chit.OPCODES).toEqual(fixture.opcodes);
    expect(chit.CONSTANTS).toEqual(fixture.constants);
    expect(chit.PRICE_SCALE).toBe(10n ** 12n);
  });

  it("has the size and field offsets the Rust compiler reports", () => {
    expect(chit.LAYOUTS).toEqual(fixture.layouts);
  });

  it("knows every program error by its code", () => {
    const ours = Object.fromEntries(Object.entries(chit.CHIT_ERRORS).map(([code, { name }]) => [name, Number(code)]));
    expect(ours).toEqual(fixture.errors);
    for (const [name, code] of Object.entries(fixture.errors as Record<string, number>)) {
      expect(chit.chitError({ InstructionError: [0, { Custom: code }] })?.name).toBe(name);
      expect(chit.explain(`Program log: custom program error: 0x${code.toString(16)}`)).toBe(chit.CHIT_ERRORS[code].message);
    }
    // The kit's own errors pass through, and anything else is not explained.
    expect(chit.chitError({ InstructionError: [0, { Custom: 0x6b04 }] })?.name).toBe("Unauthorized");
    expect(chit.explain({ InstructionError: [0, { Custom: 1 }] })).toBeNull();
    expect(chit.explain("blockhash not found")).toBeNull();
  });
});

describe("addresses", () => {
  it("derives every PDA the program derives", async () => {
    const book = await chit.bookPda(program, circle);
    const bids = await chit.bidsPda(program, circle, sealNonce);
    const ours = {
      config: await chit.configPda(program),
      sponsor: await chit.sponsorPda(program),
      ref: await chit.refPda(program, refNonce),
      record: await chit.recordPda(program, organiser),
      circle: await chit.circlePda(program, organiser, inputs.terms.id),
      book,
      bids,
      live: await chit.livePda(program, circle, sealNonce),
      receipt: await chit.receiptPda(program, circle, organiser),
      vault: await chit.vaultPda(program, circle, usdc),
      altVault: await chit.vaultPda(program, circle, alt),
      session: await chit.sessionPda(program, organiser, address(inputs.sessionKey)),
      crank: await chit.crankPda(circle, crankNonce),
      permission: await chit.permissionPda(bids),
      programIdentity: await chit.programIdentityPda(program),
      vrfCallbackSigner: await chit.vrfCallbackSignerPda(program),
      vrfProgram: chit.VRF_PROGRAM_ID,
      vrfQueue: chit.VRF_QUEUE_ID,
      slotHashes: chit.SLOT_HASHES_ID,
      hydraProgram: chit.HYDRA_PROGRAM_ID,
      permissionProgram: chit.PERMISSION_PROGRAM_ID,
    };
    expect(ours).toEqual(pdas);
  });

  it("writes a circle id as eight little-endian bytes", () => {
    expect(chit.toHex(chit.u64le(1))).toBe("0100000000000000");
    expect(chit.toHex(chit.u64le("18446744073709551615"))).toBe("ffffffffffffffff");
    expect(() => chit.fromHex("0g")).toThrow("not hex");
  });
});

describe("accounts", () => {
  const samples = fixture.samples;
  const decoders = {
    config: chit.decodeConfig,
    record: chit.decodeRecord,
    receipt: chit.decodeReceipt,
    circle: chit.decodeCircle,
    book: chit.decodeBook,
    ref: chit.decodeRef,
    live: chit.decodeLive,
    sponsor: chit.decodeSponsor,
  } as const;

  it("decodes every live account to the values the program holds", () => {
    expect(Object.keys(samples).sort()).toEqual(Object.keys(decoders).sort());
    for (const [name, decode] of Object.entries(decoders)) {
      expect(plainValues(decode(bytes(samples[name].hex))), name).toEqual(samples[name].values);
    }
  });

  it("reads the round the sample circle is in", () => {
    const state = chit.decodeCircle(bytes(samples.circle.hex));
    // Round 1 is settled: the organiser bid 12% and won, then took 25 out.
    expect([state.status, state.phase, state.round, state.rounds]).toEqual([chit.STATUS.active, chit.PHASE.settled, 2, 3]);
    expect([state.lastWinner, state.lastDiscountBps, state.discounts[0]]).toEqual([0, 1200, 1200]);
    expect(chit.seatOf(state, organiser)).toBe(0);
    expect(chit.seatOf(state, member2)).toBe(2);
    expect(chit.seatOf(state, address(inputs.guarantor))).toBe(-1);
    const winner = state.seat[0];
    expect([winner.won, winner.withdrawn[0]]).toEqual([1, 25_000_000n]);
    expect(state.seat[1].guarantor).toBe(inputs.guarantor);
    // The committed bid, before it was revealed.
    const book = chit.decodeBook(bytes(samples.book.hex));
    expect([book.round, book.count, chit.toHex(book.entries[0].commit)]).toEqual([1, 1, inputs.bid.commit]);
  });

  it("refuses an account of another type or a short one", () => {
    for (const [name, decode] of Object.entries(decoders)) {
      const other = name === "config" ? "live" : "config";
      expect(tryDecode(bytes(samples[other].hex), decode as (b: Uint8Array) => unknown), name).toBeNull();
      // Short of every layout, the 24-byte sponsor's included.
      expect(tryDecode(bytes(samples[name].hex).subarray(0, 16), decode as (b: Uint8Array) => unknown), name).toBeNull();
    }
  });
});

describe("round maths", () => {
  const v = fixture.vectors;
  const opt = (value: bigint | null) => (value === null ? null : value.toString());

  it("matches the program's functions on its vectors", () => {
    for (const c of v.dues) expect(opt(chit.dueAmount(BigInt(c.contributionUnits), BigInt(c.unitValue))), JSON.stringify(c)).toBe(c.due);
    for (const c of v.alts) {
      expect(opt(chit.altAmount(BigInt(c.amount), BigInt(c.altPx))), JSON.stringify(c)).toBe(c.altAmount);
      expect(chit.altWorth(BigInt(c.amount), BigInt(c.altPx)).toString(), JSON.stringify(c)).toBe(c.worth);
    }
    for (const c of v.lateFees) expect(chit.lateFee(BigInt(c.due), c.lateBps).toString()).toBe(c.fee);
    for (const c of v.splits) {
      expect(plainValues(chit.split(BigInt(c.pot), c.discountBps, c.others)), JSON.stringify(c)).toEqual({ payout: c.payout, share: c.share, carry: c.carry });
    }
    for (const c of v.tickSeconds) expect(chit.tickSeconds(c.window)).toBe(c.seconds);
    expect(v.dues.length + v.alts.length + v.lateFees.length + v.splits.length + v.tickSeconds.length).toBeGreaterThan(20);
  });

  it("previews a bid the way the settlement pays it", () => {
    // Pot 400 at 25% among three others, 20% held back (`round.rs` tests).
    const bid = chit.previewBid({ pot: 400_000_000n, discountBps: 2_500, others: 3, holdbackBps: 2_000, last: false });
    expect(plainValues(bid)).toEqual({ payout: "300000000", share: "33333333", carry: "1", held: "60000000", now: "240000000" });
    // The last round has no discount and nothing held.
    const last = chit.previewBid({ pot: 400_000_000n, discountBps: 2_500, others: 3, holdbackBps: 2_000, last: true });
    expect(plainValues(last)).toEqual({ payout: "400000000", share: "0", carry: "0", held: "0", now: "400000000" });
  });

  it("commits to a bid with the program's hash", async () => {
    for (const c of v.commitments) {
      expect(chit.toHex(await chit.commitment(c.discountBps, bytes(c.salt), c.seat))).toBe(c.commit);
    }
    await expect(chit.commitment(1, new Uint8Array(31), 0)).rejects.toThrow("32 bytes");
    await expect(chit.commitment(70_000, new Uint8Array(32), 0)).rejects.toThrow("out of range");
  });
});

describe("instructions, byte for byte", () => {
  const admin = address(inputs.admin);
  const roles = {
    reporter: address(inputs.reporter),
    attester: address(inputs.attester),
    usdcMint: usdc,
    practiceMint: address(inputs.practiceMint),
    altMints: [alt, ZERO_ADDRESS] as [Address, Address],
  };
  const session: Actor = { signer: address(inputs.sessionKey), owner: organiser, session: pdas.session };
  const seed = bytes(inputs.startSeed);
  const local = inputs.local;
  const localMember: Actor = { signer: address(local.member), owner: address(local.member) };
  const localBidder: Actor = { signer: address(local.bidder), owner: address(local.bidder) };
  const tee = inputs.tee;
  const [teeNonce, localNonce, localRef] = [bytes(tee.sealNonce), bytes(local.sealNonce), bytes(local.refNonce)];

  const built: Record<string, () => Promise<Instruction>> = {
    initConfig: () => chit.initConfig(program, { admin, validator, ...roles }),
    initConfigLocal: () => chit.initConfig(program, { admin: address(local.admin), ...roles }),
    setConfig: () => chit.setConfig(program, { admin, ...roles, pause: inputs.pause }),
    attest: () => chit.attest(program, { attester: roles.attester, wallet: organiser, sgtMint: address(inputs.sgtMint) }),
    createCircle: () => chit.createCircle(program, { organiser, terms: inputs.terms, mint: usdc, altMint: alt }),
    join: () => chit.join(program, { wallet: organiser, circle, mint: usdc }),
    firstGuarantee: () => chit.guarantee(program, { guarantor: address(inputs.guarantor), circle, mint: usdc, ...inputs.guarantee, firstFor: member1 }),
    guarantee: () => chit.guarantee(program, { guarantor: address(inputs.guarantor), circle, mint: usdc, ...inputs.guarantee }),
    leave: () => chit.leave(program, { wallet: member2, circle, mint: usdc, altMint: alt }),
    start: () => chit.start(program, { payer: admin, circle, seed }, validator),
    startLocal: () => chit.start(program, { payer: address(local.admin), circle: address(local.circle), seed }),
    activate: () => chit.activate(program, { payer: admin, circle }, validator),
    activateLocal: () => chit.activate(program, { payer: address(local.admin), circle: address(local.circle) }, ZERO_ADDRESS),
    deposit: () => chit.deposit(program, { wallet: organiser, circle, mint: usdc, ...inputs.deposit }),
    openSession: () => chit.openSession(program, { owner: organiser, key: session.signer, expiresAt: inputs.sessionExpiresAt }),
    closeSession: () => chit.closeSession(program, { owner: organiser, key: session.signer }),
    initRef: () => chit.initRef(program, { reporter: roles.reporter, nonce: refNonce }),
    postRef: () => chit.postRef(program, { reporter: roles.reporter, refNonce, ...inputs.postRef }),
    seal: () => chit.seal(program, { payer: admin, circle, sealing: chit.SEALING.commitReveal, nonce: sealNonce }, validator),
    sealTee: () => chit.seal(program, { payer: admin, circle: address(tee.circle), sealing: chit.SEALING.tee, nonce: teeNonce }, validator),
    sealLocal: () => chit.seal(program, { payer: address(local.admin), circle: address(local.circle), sealing: chit.SEALING.commitReveal, nonce: localNonce }),
    schedule: () => chit.schedule(program, { circle, sealNonce, refNonce, nonce: crankNonce }),
    credit: () => chit.credit(program, { circle, wallet: member1 }),
    tick: () => chit.tick(program, { circle, sealNonce, refNonce }, validator),
    tickLocal: () => chit.tick(program, { circle: address(local.circle), sealNonce: localNonce, refNonce: localRef }),
    payDue: () => chit.payDue(program, { actor: session, circle, sealNonce, refNonce, ...inputs.payDue }),
    placeBid: () => chit.placeBid(program, { actor: session, circle, sealNonce, seat: inputs.bid.seat, commit: bytes(inputs.bid.commit) }, validator),
    placeBidLocal: () => chit.placeBid(program, { actor: localBidder, circle: address(local.circle), sealNonce: localNonce, seat: local.bid.seat, commit: bytes(local.bid.commit) }),
    placeBidPlain: () => chit.placeBidPlain(program, { actor: { signer: address(tee.member), owner: address(tee.member) }, circle: address(tee.circle), sealNonce: teeNonce, seat: tee.seat, discountBps: tee.discountBps }, validator),
    revealBid: () => chit.revealBid(program, { actor: session, circle, sealNonce, seat: inputs.bid.seat, discountBps: inputs.bid.discountBps, salt: bytes(inputs.bid.salt) }, validator),
    revealBidLocal: () => chit.revealBid(program, { actor: localBidder, circle: address(local.circle), sealNonce: localNonce, seat: local.bid.seat, discountBps: local.bid.discountBps, salt: bytes(local.bid.salt) }),
    requestWithdrawal: () => chit.requestWithdrawal(program, { actor: session, circle, mint: usdc, ...inputs.withdrawal }, validator),
    requestWithdrawalLocal: () => chit.requestWithdrawal(program, { actor: localMember, circle: address(local.circle), mint: usdc, ...local.withdrawal }),
    finish: () => chit.finish(program, { circle, sealNonce, crankNonce }, validator),
    finishLocal: () => chit.finish(program, { circle: address(local.circle), sealNonce: localNonce }, null),
    pay: () => chit.pay(program, { circle, wallet: organiser, mint: usdc, k: 0 }),
    record: () => chit.record(program, { circle, seat: 0, member: organiser }),
    closeReceipt: () => chit.closeReceipt(program, { wallet: member1, circle }),
    closeCircle: () => chit.closeCircle(program, { organiser, circle, mint: usdc, altMint: alt, sealNonce }),
    cancel: () => chit.cancel(program, { circle: address(inputs.cancelled) }),
  };

  it("has a builder for every instruction the fixture recorded", () => {
    const names = fixture.instructions.map((i: { name: string }) => i.name).sort();
    expect(Object.keys(built).sort()).toEqual(names);
    // Every opcode but the VRF callback, which only the VRF program sends.
    const seen = new Set(fixture.instructions.map((i: { data: string }) => Number.parseInt(i.data.slice(0, 2), 16)));
    const expected = Object.values(chit.OPCODES).filter((op) => op !== chit.OPCODES.onDraw);
    expect([...seen].sort((a, b) => Number(a) - Number(b))).toEqual(expected);
  });

  for (const name of Object.keys(built)) {
    it(name, async () => {
      expect(plain(await built[name]())).toEqual(recorded(name));
    });
  }

  it("the bid the session placed is the commitment of its discount and salt", async () => {
    const { seat, discountBps, salt, commit } = inputs.bid;
    expect(chit.toHex(await chit.commitment(discountBps, bytes(salt), seat))).toBe(commit);
  });

  it("refuses inputs of the wrong length", async () => {
    await expect(chit.start(program, { payer: admin, circle, seed: new Uint8Array(31) })).rejects.toThrow("32 bytes");
    await expect(chit.placeBid(program, { actor: session, circle, sealNonce, seat: 0, commit: new Uint8Array(33) })).rejects.toThrow("32 bytes");
    await expect(chit.revealBid(program, { actor: session, circle, sealNonce, seat: 0, discountBps: 1, salt: new Uint8Array(1) })).rejects.toThrow("32 bytes");
    await expect(chit.seal(program, { payer: admin, circle, sealing: chit.SEALING.tee, nonce: new Uint8Array(7) }, validator)).rejects.toThrow("8 bytes");
  });

  it("uses no other token accounts for a circle without one", async () => {
    const left = plain(await chit.leave(program, { wallet: member2, circle, mint: usdc }));
    expect(left.accounts.slice(5, 7)).toEqual([
      [ZERO_ADDRESS, false, false],
      [ZERO_ADDRESS, false, false],
    ]);
    const noAlt = { ...inputs.terms, altIndex: chit.CONSTANTS.noAlt };
    const created = plain(await chit.createCircle(program, { organiser, terms: noAlt, mint: usdc }));
    expect(created.accounts.slice(6, 8)).toEqual(left.accounts.slice(5, 7));
    const closed = plain(await chit.closeCircle(program, { organiser, circle, mint: usdc }));
    expect(closed.accounts[4]).toEqual([ZERO_ADDRESS, false, false]);
  });
});
