import { recordPda } from "chit-client";
import { describe, expect, it } from "vitest";

import { issueNonce, sgtMessage } from "../src/auth.ts";
import { Refused } from "../src/push.ts";
import * as sgt from "../src/sgt.ts";
import { addressBytes, NOW, PROGRAM, SECRET, wallet } from "./helpers.ts";

// A Token-2022 mint as `getAccountInfo` returns it with `jsonParsed`,
// written by hand from the documented shape: a Genesis Token is minted by
// the Genesis authority and is a member of the Genesis group.
const genesis = (overrides: Record<string, unknown> = {}) => ({
  decimals: 0,
  supply: "1",
  mintAuthority: sgt.SGT_MINT_AUTHORITY,
  freezeAuthority: null,
  extensions: [
    { extension: "metadataPointer", state: { authority: sgt.SGT_MINT_AUTHORITY, metadataAddress: sgt.SGT_GROUP } },
    { extension: "tokenGroupMember", state: { group: sgt.SGT_GROUP, memberNumber: 1234 } },
    { extension: "nonTransferable" },
  ],
  ...overrides,
});

/** A `Record` account: 96 bytes, the wallet at 32 and its Genesis Token at 64. */
function recordBytes(owner: string, sgtMint: string): Uint8Array {
  const bytes = new Uint8Array(96);
  bytes.set(new TextEncoder().encode("CHITRECD"), 0);
  bytes[8] = 1;
  bytes.set(addressBytes(owner), 32);
  bytes.set(addressBytes(sgtMint), 64);
  return bytes;
}

async function setup() {
  const [owner, other, mintA, mintB] = [await wallet(), await wallet(), await wallet(), await wallet()];
  const mints = new Map<string, Record<string, unknown> | null>([
    [mintA.address, genesis({ mintAuthority: other.address })],
    [mintB.address, genesis()],
  ]);
  const accounts = new Map<string, { data: Uint8Array; owner: string }>();
  const attested: [string, string][] = [];
  const asked: string[] = [];
  const chain: sgt.SgtChain = {
    account: async (address) => accounts.get(address) ?? null,
    heldMints: async () => [...mints.keys()],
    mintInfo: async (mint) => (asked.push(mint), mints.get(mint) ?? null),
    attest: async (w, mint) => (attested.push([w, mint]), "signature-1"),
  };
  const env = { SERVICE_TOKEN: SECRET, CHIT_PROGRAM_ID: PROGRAM };
  const nonce = await issueNonce(SECRET, owner.address, NOW);
  const body = async (signer = owner) => ({ wallet: owner.address, nonce, signature: await signer.sign(sgtMessage(owner.address, nonce)) });
  return { owner, other, mintA, mintB, mints, accounts, attested, asked, chain, env, body };
}

const status = async (attempt: Promise<unknown>) => {
  try {
    await attempt;
    return 200;
  } catch (error) {
    if (error instanceof Refused) return error.status;
    throw error;
  }
};

describe("recognising a Genesis Token", () => {
  it("needs the Genesis mint authority and membership of the Genesis group", () => {
    const check = (info: Record<string, unknown> | null) => sgt.isGenesisToken(info, sgt.SGT_MINT_AUTHORITY, sgt.SGT_GROUP);
    expect(check(genesis())).toBe(true);
    expect(check(genesis({ mintAuthority: "SomeoneElse" }))).toBe(false);
    expect(check(genesis({ mintAuthority: null }))).toBe(false);
    expect(check(genesis({ extensions: [{ extension: "tokenGroupMember", state: { group: "AnotherGroup" } }] }))).toBe(false);
    // The group named only in the metadata pointer is not membership.
    expect(check(genesis({ extensions: [{ extension: "metadataPointer", state: { metadataAddress: sgt.SGT_GROUP } }] }))).toBe(false);
    expect(check(genesis({ extensions: undefined }))).toBe(false);
    expect(check(null)).toBe(false);
  });
});

describe("attesting", () => {
  it("writes the wallet's Genesis Token into its record, once", async () => {
    const s = await setup();
    expect(await sgt.verify(s.env, s.chain, await s.body(), NOW)).toEqual({ sgtMint: s.mintB.address, signature: "signature-1" });
    expect(s.attested).toEqual([[s.owner.address, s.mintB.address]]);

    // The record now holds it: asking again sends nothing.
    s.accounts.set(await recordPda(PROGRAM, s.owner.address), { data: recordBytes(s.owner.address, s.mintB.address), owner: PROGRAM });
    expect(await sgt.verify(s.env, s.chain, await s.body(), NOW)).toEqual({ sgtMint: s.mintB.address, signature: null });
    expect(s.attested.length).toBe(1);
    // A record naming another token is brought up to date.
    s.accounts.set(await recordPda(PROGRAM, s.owner.address), { data: recordBytes(s.owner.address, s.mintA.address), owner: PROGRAM });
    await sgt.verify(s.env, s.chain, await s.body(), NOW);
    expect(s.attested.length).toBe(2);
  });

  it("refuses a wallet that holds no Genesis Token", async () => {
    const s = await setup();
    s.mints.delete(s.mintB.address);
    expect(await status(sgt.verify(s.env, s.chain, await s.body(), NOW))).toBe(403);
    expect(s.attested).toEqual([]);
  });

  it("refuses a request the wallet did not sign, or signed for an old nonce", async () => {
    const s = await setup();
    expect(await status(sgt.verify(s.env, s.chain, await s.body(s.other), NOW))).toBe(401);
    expect(await status(sgt.verify(s.env, s.chain, await s.body(), NOW + 301))).toBe(401);
    expect(await status(sgt.verify(s.env, s.chain, { ...(await s.body()), wallet: s.other.address }, NOW))).toBe(401);
    expect(await status(sgt.verify(s.env, s.chain, { wallet: s.owner.address }, NOW))).toBe(400);
    expect(await status(sgt.verify({}, s.chain, await s.body(), NOW))).toBe(503);
    // Nothing was looked up or sent for any of them.
    expect([s.asked.length, s.attested.length]).toEqual([0, 0]);
  });

  it("uses the addresses the environment names instead of the defaults", async () => {
    const s = await setup();
    const env = { ...s.env, SGT_MINT_AUTHORITY: s.other.address };
    // Under that authority the first mint is the Genesis Token.
    expect((await sgt.verify(env, s.chain, await s.body(), NOW)).sgtMint).toBe(s.mintA.address);
  });

  it("looks through a bounded number of holdings", async () => {
    const s = await setup();
    const many = Array.from({ length: sgt.MAX_MINTS + 30 }, (_, i) => `mint-${i}`);
    s.chain.heldMints = async () => many;
    expect(await status(sgt.verify(s.env, s.chain, await s.body(), NOW))).toBe(403);
    expect(s.asked.length).toBe(sgt.MAX_MINTS);
  });
});
