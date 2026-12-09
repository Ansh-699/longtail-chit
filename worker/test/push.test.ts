import { sessionPda } from "rollup-kit-web";
import { beforeEach, describe, expect, it } from "vitest";

import { issueNonce, pushMessage } from "../src/auth.ts";
import * as push from "../src/push.ts";
import { addressBytes, fakeFetch, kv, NOW, PROGRAM, SECRET, wallet } from "./helpers.ts";

/** A `rollup_kit::session::Session` account: 104 bytes. */
function sessionBytes(owner: string, key: string, expiresAt: number): Uint8Array {
  const bytes = new Uint8Array(104);
  bytes.set(new TextEncoder().encode("RKSESSN_"), 0);
  bytes[8] = 1;
  bytes[10] = 7;
  bytes.set(addressBytes(owner), 16);
  bytes.set(addressBytes(key), 48);
  new DataView(bytes.buffer).setBigInt64(80, BigInt(expiresAt), true);
  return bytes;
}

async function setup() {
  const [owner, session, stranger] = [await wallet(), await wallet(), await wallet()];
  const store = kv();
  const env = { PUSH: store, SERVICE_TOKEN: SECRET, CHIT_PROGRAM_ID: PROGRAM };
  const pda = await sessionPda(PROGRAM, owner.address, session.address);
  const accounts = new Map<string, { data: Uint8Array; owner: string }>([[pda, { data: sessionBytes(owner.address, session.address, NOW + 3600), owner: PROGRAM }]]);
  const chain = { account: async (address: string) => accounts.get(address) ?? null };
  const nonce = await issueNonce(SECRET, owner.address, NOW);
  const body = async (device = "device-token-1", signer = session) => ({
    wallet: owner.address,
    sessionKey: session.address,
    device,
    nonce,
    signature: await signer.sign(pushMessage(owner.address, nonce, device)),
  });
  return { owner, session, stranger, store, env, pda, accounts, chain, nonce, body };
}

const refusal = async (attempt: Promise<unknown>) => {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof push.Refused) return error.status;
    throw error;
  }
  return 200;
};

describe("registering a device", () => {
  it("stores the device of a wallet whose live session key signed for it", async () => {
    const s = await setup();
    expect(await push.register(s.env, s.chain, await s.body(), NOW)).toEqual({ ok: true });
    expect(s.store.map.get(`push:${s.owner.address}`)).toBe("device-token-1");
    // A new device replaces the old one.
    await push.register(s.env, s.chain, await s.body("device-token-2"), NOW);
    expect([...s.store.map.values()]).toEqual(["device-token-2"]);
  });

  it("refuses a signature that is not the session key's, or over another device", async () => {
    const s = await setup();
    expect(await refusal(push.register(s.env, s.chain, await s.body("device-token-1", s.stranger), NOW))).toBe(401);
    const swapped = { ...(await s.body("device-token-1")), device: "attacker-device" };
    expect(await refusal(push.register(s.env, s.chain, swapped, NOW))).toBe(401);
    expect(s.store.map.size).toBe(0);
  });

  it("refuses a nonce that is stale or was issued to another wallet", async () => {
    const s = await setup();
    expect(await refusal(push.register(s.env, s.chain, await s.body(), NOW + 301))).toBe(401);
    const other = { ...(await s.body()), nonce: await issueNonce(SECRET, s.stranger.address, NOW) };
    expect(await refusal(push.register(s.env, s.chain, other, NOW))).toBe(401);
  });

  it("refuses a key with no live session of that wallet on chain", async () => {
    const s = await setup();
    const live = s.accounts.get(s.pda)!;
    // No account.
    s.accounts.delete(s.pda);
    expect(await refusal(push.register(s.env, s.chain, await s.body(), NOW))).toBe(403);
    // Expired.
    s.accounts.set(s.pda, { ...live, data: sessionBytes(s.owner.address, s.session.address, NOW) });
    expect(await refusal(push.register(s.env, s.chain, await s.body(), NOW))).toBe(403);
    // The same bytes under another program.
    s.accounts.set(s.pda, { data: live.data, owner: s.stranger.address });
    expect(await refusal(push.register(s.env, s.chain, await s.body(), NOW))).toBe(403);
    // A session of another owner at that address.
    s.accounts.set(s.pda, { ...live, data: sessionBytes(s.stranger.address, s.session.address, NOW + 3600) });
    expect(await refusal(push.register(s.env, s.chain, await s.body(), NOW))).toBe(403);
    // Not a session account at all.
    s.accounts.set(s.pda, { ...live, data: new Uint8Array(104) });
    expect(await refusal(push.register(s.env, s.chain, await s.body(), NOW))).toBe(403);
    expect(s.store.map.size).toBe(0);
    s.accounts.set(s.pda, live);
    expect(await refusal(push.register(s.env, s.chain, await s.body(), NOW))).toBe(200);
  });

  it("refuses an incomplete request and an unconfigured worker", async () => {
    const s = await setup();
    const { device: _, ...incomplete } = await s.body();
    expect(await refusal(push.register(s.env, s.chain, incomplete, NOW))).toBe(400);
    expect(await refusal(push.register(s.env, s.chain, { ...(await s.body()), device: 5 }, NOW))).toBe(400);
    expect(await refusal(push.register({ PUSH: s.store }, s.chain, await s.body(), NOW))).toBe(503);
  });
});

describe("what a member is told", () => {
  it("formats amounts of a six decimal token", () => {
    expect(["100000000", "59000000", "33333333", "5000", "4999", "0", undefined].map(push.money)).toEqual(["100.00", "59.00", "33.33", "0.01", "0.00", "0.00", "0.00"]);
  });

  it("has a message for every event, with the circle to open", () => {
    const say = (event: Partial<push.PushEvent>) => push.notification({ wallet: "W", round: 3, ...event } as push.PushEvent, "CIRCLE");
    expect(say({ kind: "round_opened", due: "59000000" })).toEqual({
      title: "Round 3 is open",
      body: "Your 59.00 USDC contribution is paid. Bidding is open.",
      data: { circle: "CIRCLE", kind: "round_opened", round: "3" },
    });
    expect(say({ kind: "balance_short", due: "59000000" }).body).toContain("59.00 USDC");
    expect(say({ kind: "won", discountBps: 1250 }).body).toBe("The pot is yours at a 12.50% discount.");
    expect(say({ kind: "dividend", amount: "33333333" }).body).toBe("33.33 USDC was added to your balance.");
    expect(say({ kind: "defaulted" }).title).toBe("Your seat has defaulted");
  });
});

describe("sending", () => {
  let account: push.ServiceAccount;
  let publicKey: CryptoKey;

  beforeEach(async () => {
    push.forgetAccess();
    // A throwaway RSA key in the shape of a service account file.
    const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
    account = { project_id: "chit-test", client_email: "push@chit-test.iam.gserviceaccount.com", private_key: `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n` };
    publicKey = pair.publicKey;
  });

  it("signs the token request the way Google verifies it", async () => {
    const jwt = await push.assertion(account, NOW);
    const [header, claims, signature] = jwt.split(".");
    const decode = (part: string) => Buffer.from(part, "base64url");
    expect(JSON.parse(decode(header).toString())).toEqual({ alg: "RS256", typ: "JWT" });
    expect(JSON.parse(decode(claims).toString())).toEqual({
      iss: account.client_email,
      scope: "https://www.googleapis.com/auth/firebase.messaging",
      aud: "https://oauth2.googleapis.com/token",
      iat: NOW,
      exp: NOW + 3600,
    });
    expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, decode(signature), new TextEncoder().encode(`${header}.${claims}`))).toBe(true);
  });

  const google = (fcmStatus = 200) =>
    fakeFetch((url) => (url.includes("oauth2") ? { access_token: "ya29.test", expires_in: 3600 } : new Response("{}", { status: fcmStatus })));

  it("delivers to the wallets that registered and skips the rest", async () => {
    const store = kv();
    store.map.set("push:WALLET_A", "device-a");
    const env = { PUSH: store, FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(account) };
    const fetcher = google();
    const events = [
      { kind: "won", wallet: "WALLET_A", round: 2, discountBps: 900 },
      { kind: "dividend", wallet: "WALLET_B", round: 2, amount: "1000000" },
      { kind: "round_opened", wallet: "WALLET_A", round: 3, due: "100000000" },
    ];
    expect(await push.send(env, fetcher, { circle: "CIRCLE", events }, NOW)).toEqual({ sent: 2, skipped: 1, failed: 0 });
    // One token request serves both messages.
    expect(fetcher.calls.filter((c) => c.url.includes("oauth2")).length).toBe(1);
    const sent = fetcher.calls.filter((c) => c.url.includes("fcm"));
    expect(sent[0].url).toBe("https://fcm.googleapis.com/v1/projects/chit-test/messages:send");
    expect((sent[0].init?.headers as Record<string, string>).authorization).toBe("Bearer ya29.test");
    expect(JSON.parse(sent[0].init?.body as string)).toEqual({
      message: { token: "device-a", notification: { title: "You won round 2", body: "The pot is yours at a 9.00% discount." }, data: { circle: "CIRCLE", kind: "won", round: "2" } },
    });
    // The cached token is reused until it is about to end.
    await push.send(env, fetcher, { circle: "CIRCLE", events: [events[0]] }, NOW + 3000);
    expect(fetcher.calls.filter((c) => c.url.includes("oauth2")).length).toBe(1);
    await push.send(env, fetcher, { circle: "CIRCLE", events: [events[0]] }, NOW + 3590);
    expect(fetcher.calls.filter((c) => c.url.includes("oauth2")).length).toBe(2);
  });

  it("forgets a device Firebase no longer knows", async () => {
    const store = kv();
    store.map.set("push:WALLET_A", "gone");
    store.map.set("push:WALLET_B", "busy");
    const env = { PUSH: store, FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(account) };
    const event = (wallet: string) => ({ kind: "defaulted", wallet, round: 1 });
    expect(await push.send(env, google(404), { circle: "C", events: [event("WALLET_A")] }, NOW)).toEqual({ sent: 0, skipped: 0, failed: 1 });
    expect(store.map.has("push:WALLET_A")).toBe(false);
    // Any other failure keeps the device.
    await push.send(env, google(503), { circle: "C", events: [event("WALLET_B")] }, NOW);
    expect(store.map.get("push:WALLET_B")).toBe("busy");
  });

  it("refuses a malformed batch and an unconfigured worker", async () => {
    const env = { PUSH: kv(), FCM_SERVICE_ACCOUNT_JSON: JSON.stringify(account) };
    const fetcher = google();
    for (const body of [{}, { circle: "C" }, { circle: "C", events: "x" }, { circle: "C", events: [{ kind: "bid", wallet: "W", round: 1 }] }, { circle: "C", events: [{ kind: "won", wallet: 5, round: 1 }] }, { circle: 1, events: [] }])
      expect(await refusal(push.send(env, fetcher, body, NOW)), JSON.stringify(body)).toBe(400);
    expect(await refusal(push.send({ PUSH: kv() }, fetcher, { circle: "C", events: [] }, NOW))).toBe(503);
    expect(fetcher.calls.length).toBe(0);
  });
});
