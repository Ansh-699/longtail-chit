import { address } from "@solana/kit";
import { CONSTANTS, OPCODES, sessionPda, toHex } from "chit-client";
import { describe, expect, it } from "vitest";

import * as session from "../session.ts";
import { fixture, memoryStore, PROGRAM } from "./helpers.ts";

const owner = address(fixture.inputs.organiser);
const other = address(fixture.inputs.member1);
const NOW = 1_800_000_000;

describe("the session key", () => {
  it("is created once, stored, and comes back the same", async () => {
    const store = memoryStore();
    const { session: made, open } = await session.newSession(store, PROGRAM, owner, NOW);
    expect(made.owner).toBe(owner);
    expect(made.expiresAt).toBe(NOW + CONSTANTS.maxSessionSeconds);
    expect(made.pda).toBe(await sessionPda(PROGRAM, owner, made.key.address));
    // The instruction the wallet signs: open_session for this key, every action bit.
    expect(open.programAddress).toBe(PROGRAM);
    expect(open.data?.[0]).toBe(OPCODES.openSession);
    expect(open.data?.[open.data.length - 1]).toBe(CONSTANTS.action.all);
    expect(open.accounts?.map((a) => a.address).slice(0, 2)).toEqual([owner, made.pda]);

    const loaded = await session.loadSession(store, PROGRAM, owner, NOW + 60);
    expect([loaded?.key.address, loaded?.pda, loaded?.expiresAt]).toEqual([made.key.address, made.pda, made.expiresAt]);
    // Stored under the owner only, as 32 secret bytes.
    expect([...store.map.keys()]).toEqual([`chit.session.${owner}`]);
    expect(JSON.parse(store.map.get(`chit.session.${owner}`)!).secret).toMatch(/^[0-9a-f]{64}$/);
    expect(await session.loadSession(store, PROGRAM, other, NOW)).toBeNull();
  });

  it("uses the randomness it is given, and two keys differ", async () => {
    const store = memoryStore();
    const fixed = await session.newSession(store, PROGRAM, owner, NOW, (bytes) => bytes.fill(7));
    expect(JSON.parse(store.map.get(`chit.session.${owner}`)!).secret).toBe(toHex(new Uint8Array(32).fill(7)));
    const again = await session.newSession(memoryStore(), PROGRAM, owner, NOW, (bytes) => bytes.fill(7));
    expect(again.session.key.address).toBe(fixed.session.key.address);
    const [a, b] = [await session.newSession(memoryStore(), PROGRAM, owner, NOW), await session.newSession(memoryStore(), PROGRAM, owner, NOW)];
    expect(a.session.key.address).not.toBe(b.session.key.address);
  });

  it("is not used once it has expired, and is renewed three days before", async () => {
    const store = memoryStore();
    const { session: made } = await session.newSession(store, PROGRAM, owner, NOW);
    const end = made.expiresAt;
    expect(await session.loadSession(store, PROGRAM, owner, end - 61)).not.toBeNull();
    expect(await session.loadSession(store, PROGRAM, owner, end - 60)).toBeNull();

    // Well inside its life: keep it, nothing to sign.
    const kept = await session.ensureSession(store, PROGRAM, owner, NOW + 1_000);
    expect([kept.session.key.address, kept.open]).toEqual([made.key.address, null]);
    // Inside the renewal margin: a new key and the instruction that opens it.
    const renewed = await session.ensureSession(store, PROGRAM, owner, end - session.RENEW_BEFORE_SECONDS + 10);
    expect(renewed.session.key.address).not.toBe(made.key.address);
    expect(renewed.open?.data?.[0]).toBe(OPCODES.openSession);
  });

  it("treats a damaged store as no session", async () => {
    const store = memoryStore();
    store.map.set(`chit.session.${owner}`, "{not json");
    expect(await session.loadSession(store, PROGRAM, owner, NOW)).toBeNull();
    store.map.set(`chit.session.${owner}`, JSON.stringify({ owner, secret: "zz", expiresAt: NOW + 999_999 }));
    expect(await session.loadSession(store, PROGRAM, owner, NOW)).toBeNull();
    await session.forgetSession(store, owner);
    expect(store.map.size).toBe(0);
  });
});

describe("a member's own bid", () => {
  const circle = address(fixture.pdas.circle);
  const bid = { round: 2, seat: 1, discountBps: 900, salt: "ab".repeat(32) };

  it("is kept, sealed or committed, for the round it belongs to and dropped after", async () => {
    const store = memoryStore();
    const sealed = { ...bid, salt: null };
    await session.saveBid(store, circle, sealed);
    expect(await session.loadBid(store, circle, 2)).toEqual(sealed);
    await session.saveBid(store, circle, bid);
    expect(await session.loadBid(store, circle, 2)).toEqual(bid);
    expect(await session.loadBid(store, address(fixture.inputs.cancelled), 2)).toBeNull();
    // Round 3 has opened: the old salt is useless.
    expect(await session.loadBid(store, circle, 3)).toBeNull();
    expect(store.map.size).toBe(0);
  });
});
