import { address, createKeyPairSignerFromPrivateKeyBytes, getAddressEncoder, getBase58Encoder } from "@solana/kit";
import { describe, expect, it } from "vitest";

import * as push from "../push.ts";
import * as tee from "../tee.ts";
import { accountAddress, connect, SIGN_IN, signMessage, walletSigner, type Transact } from "../wallet.ts";
import { pushMessage, sgtMessage, workerClient, WorkerError } from "../worker.ts";
import { fixture, memoryStore } from "./helpers.ts";

const wallet = address(fixture.inputs.organiser);
const key = () => createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(9));

interface Call {
  url: string;
  init?: RequestInit;
}
function fakeFetch(respond: (url: string, init?: RequestInit) => unknown) {
  const calls: Call[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const answer = respond(url, init);
    return answer instanceof Response ? answer : new Response(JSON.stringify(answer));
  };
  return Object.assign(fetcher, { calls });
}

async function verify(signer: string, message: string, signature: string): Promise<boolean> {
  const raw = getAddressEncoder().encode(address(signer));
  const publicKey = await crypto.subtle.importKey("raw", raw as BufferSource, { name: "Ed25519" }, false, ["verify"]);
  return crypto.subtle.verify("Ed25519", publicKey, getBase58Encoder().encode(signature) as BufferSource, new TextEncoder().encode(message));
}

describe("the private rollup login", () => {
  it("signs the challenge with the session key and returns the token", async () => {
    const session = await key();
    const fetcher = fakeFetch((url) => (url.includes("/auth/challenge") ? { challenge: "sign-me-123" } : { token: "tok", expiresAt: 2_000 }));
    expect(await tee.teeLogin(fetcher, "https://tee.example/", session)).toEqual({ token: "tok", expiresAt: 2_000 });
    expect(fetcher.calls[0].url).toBe(`https://tee.example/auth/challenge?pubkey=${session.address}`);
    const sent = JSON.parse(fetcher.calls[1].init?.body as string);
    expect([fetcher.calls[1].url, sent.pubkey, sent.challenge]).toEqual(["https://tee.example/auth/login", session.address, "sign-me-123"]);
    expect(await verify(session.address, "sign-me-123", sent.signature)).toBe(true);
  });

  it("fails in words when the endpoint refuses or sends nothing", async () => {
    const session = await key();
    await expect(tee.teeLogin(fakeFetch(() => new Response("", { status: 503 })), "https://t", session)).rejects.toThrow("refused the challenge request (503)");
    await expect(tee.teeLogin(fakeFetch(() => ({})), "https://t", session)).rejects.toThrow("no challenge");
    await expect(tee.teeLogin(fakeFetch((url) => (url.includes("challenge") ? { challenge: "c" } : new Response("", { status: 401 }))), "https://t", session)).rejects.toThrow("refused the login (401)");
    await expect(tee.teeLogin(fakeFetch((url) => (url.includes("challenge") ? { challenge: "c" } : {})), "https://t", session)).rejects.toThrow("no token");
  });

  it("builds the endpoint and knows when a token is about to end", () => {
    expect(tee.teeRpcUrl("https://tee.example", "abc")).toBe("https://tee.example?token=abc");
    expect(tee.teeRpcUrl("https://tee.example/?x=1", "abc")).toBe("https://tee.example/?x=1&token=abc");
    expect(tee.tokenFresh({ token: "t", expiresAt: 1_000 }, 879)).toBe(true);
    expect(tee.tokenFresh({ token: "t", expiresAt: 1_000 }, 880)).toBe(false);
    expect(tee.tokenFresh({ token: "t", expiresAt: null }, 9e9)).toBe(true);
    expect(tee.tokenFresh(null, 0)).toBe(false);
  });
});

describe("the worker client", () => {
  it("reads prices and token checks, attribution included", async () => {
    const units = { asOf: 5, units: [{ slot: 1, code: "INR", name: "Indian rupee", usdcPerUnit: 0.0108 }], attribution: [{ text: "Data by CoinGecko API", url: "https://www.coingecko.com/en/api" }] };
    const fetcher = fakeFetch((url) => (url.endsWith("/v1/units") ? units : { mint: "m", sellable: false, reasons: ["no pool data"], attribution: [{ text: "Data by CoinGecko API", url: "https://www.coingecko.com/en/api" }] }));
    const client = workerClient("https://api.example/", fetcher);
    expect(await client.units()).toEqual(units);
    expect((await client.token(wallet)).sellable).toBe(false);
    expect(fetcher.calls.map((c) => c.url)).toEqual(["https://api.example/v1/units", `https://api.example/v1/token/${wallet}`]);
  });

  it("has the wallet sign exactly what the worker verifies for a Genesis Token", async () => {
    const signer = await key();
    const fetcher = fakeFetch((url) => (url.includes("/v1/nonce") ? { nonce: "n-1" } : { sgtMint: "MINT", signature: "sig" }));
    const client = workerClient("https://api.example", fetcher);
    const asked: string[] = [];
    const result = await client.verifySeeker(signer.address, async (text) => {
      asked.push(text);
      return new Uint8Array(await crypto.subtle.sign("Ed25519", signer.keyPair.privateKey, new TextEncoder().encode(text)));
    });
    expect(result).toEqual({ sgtMint: "MINT", signature: "sig" });
    expect(asked).toEqual([sgtMessage(signer.address, "n-1")]);
    const sent = JSON.parse(fetcher.calls[1].init?.body as string);
    expect([sent.wallet, sent.nonce]).toEqual([signer.address, "n-1"]);
    expect(await verify(signer.address, sgtMessage(signer.address, "n-1"), sent.signature)).toBe(true);
  });

  it("registers a device with the session key's signature over wallet, nonce and device", async () => {
    const session = await key();
    const fetcher = fakeFetch((url) => (url.includes("/v1/nonce") ? { nonce: "n-2" } : { ok: true }));
    await workerClient("https://api.example", fetcher).registerDevice(wallet, session, "fcm-token");
    expect(fetcher.calls[0].url).toBe(`https://api.example/v1/nonce?wallet=${wallet}`);
    const sent = JSON.parse(fetcher.calls[1].init?.body as string);
    expect([sent.wallet, sent.sessionKey, sent.device, sent.nonce]).toEqual([wallet, session.address, "fcm-token", "n-2"]);
    expect(await verify(session.address, pushMessage(wallet, "n-2", "fcm-token"), sent.signature)).toBe(true);
    // The same text bound to another device does not verify.
    expect(await verify(session.address, pushMessage(wallet, "n-2", "other"), sent.signature)).toBe(false);
  });

  it("passes the worker's refusal on with its status", async () => {
    const client = workerClient("https://api.example", fakeFetch(() => new Response(JSON.stringify({ error: "no Seeker Genesis Token in this wallet" }), { status: 403 })));
    const error = await client.units().catch((e) => e);
    expect(error).toBeInstanceOf(WorkerError);
    expect([error.status, error.message]).toEqual([403, "no Seeker Genesis Token in this wallet"]);
    const plain = await workerClient("https://api.example", fakeFetch(() => new Response("oops", { status: 502 }))).units().catch((e) => e);
    expect(plain.message).toBe("The server answered 502.");
  });
});

describe("push on the phone", () => {
  it("registers once per device and session key, and not at all without permission", async () => {
    const session = await key();
    const store = memoryStore();
    const registered: string[] = [];
    const worker = { registerDevice: async (_w: string, _s: unknown, device: string) => (registered.push(device), { ok: true as const }) } as unknown as Parameters<typeof push.enablePush>[1];
    let allowed = false;
    const notifications = { requestPermission: async () => allowed, deviceToken: async () => "fcm-1" };
    expect(await push.enablePush(notifications, worker, store, wallet, session)).toBe(false);
    expect(registered).toEqual([]);
    allowed = true;
    expect(await push.enablePush(notifications, worker, store, wallet, session)).toBe(true);
    await push.enablePush(notifications, worker, store, wallet, session);
    expect(registered).toEqual(["fcm-1"]);
    // A new session key (monthly) registers again: the worker checks the key on chain.
    const next = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(3));
    await push.enablePush(notifications, worker, store, wallet, next);
    expect(registered).toEqual(["fcm-1", "fcm-1"]);
  });

  it("opens the circle a message is about, and nothing a message could inject", () => {
    expect(push.routeFor({ circle: wallet, kind: "won" })).toBe(`/circle/${wallet}`);
    for (const data of [null, undefined, {}, { circle: 5 }, { circle: "../settings" }, { circle: `${wallet}/../../x` }]) expect(push.routeFor(data as never)).toBeNull();
  });
});

describe("the phone wallet", () => {
  const bytes = new Uint8Array(getAddressEncoder().encode(wallet));
  const base64 = Buffer.from(bytes).toString("base64");

  function fakeWallet() {
    const seen: Record<string, unknown>[] = [];
    const transact = (async (callback: (w: any) => Promise<unknown>) =>
      callback({
        authorize: async (input: Record<string, unknown>) => {
          seen.push(input);
          return { auth_token: "auth-2", accounts: [{ address: base64 }], sign_in_result: input.sign_in_payload ? { address: base64, signed_message: "bXNn", signature: "c2ln" } : undefined };
        },
        signTransactions: async ({ payloads }: { payloads: string[] }) => ({ signed_payloads: payloads }),
        signMessages: async ({ payloads }: { payloads: string[] }) => ({ signed_payloads: [Buffer.concat([Buffer.from(payloads[0], "base64"), Buffer.alloc(64, 5)]).toString("base64")] }),
      })) as unknown as Transact;
    return { transact, seen };
  }

  it("connects and signs in with one authorisation", async () => {
    const { transact, seen } = fakeWallet();
    const connected = await connect(transact, "solana:devnet", "auth-1", SIGN_IN);
    expect(connected).toEqual({ address: wallet, authToken: "auth-2", signIn: { message: "bXNn", signature: "c2ln" } });
    expect(seen[0]).toMatchObject({ chain: "solana:devnet", auth_token: "auth-1", sign_in_payload: { statement: "Sign in to Chit" } });
    expect(accountAddress(base64)).toBe(wallet);
    // Without a payload the wallet only connects.
    const plain = await connect(transact, "solana:mainnet");
    expect(plain.signIn).toBeNull();
    expect("sign_in_payload" in seen[1]).toBe(false);
  });

  it("signs a transaction and a message through the same wallet", async () => {
    const { transact, seen } = fakeWallet();
    const connected = await connect(transact, "solana:devnet");
    const tokens: string[] = [];
    const signer = walletSigner(transact, connected, (token) => tokens.push(token));
    expect(signer.address).toBe(wallet);
    expect(await signer.signTransaction(new Uint8Array([1, 2, 3]), "solana:devnet")).toEqual(new Uint8Array([1, 2, 3]));
    expect(tokens).toEqual(["auth-2"]);
    // The signature is the last 64 bytes of what the wallet returns.
    expect(await signMessage(transact, connected, "solana:devnet", "hello")).toEqual(new Uint8Array(64).fill(5));
    expect(seen.length).toBe(3);
  });
});
