import { readFileSync } from "node:fs";
import {
  address,
  blockhash,
  compileTransaction,
  createKeyPairSignerFromPrivateKeyBytes,
  createTransactionMessage,
  getAddressEncoder,
  getBase58Decoder,
  getBase58Encoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  partiallySignTransaction,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  verifySignature,
  type Rpc,
  type SolanaRpcApi,
  type Transaction,
} from "@solana/kit";
import { explain } from "chit-client";
import { transferInstruction, TxFailure } from "rollup-kit-web";
import { describe, expect, it } from "vitest";

import * as push from "../push.ts";
import * as tee from "../tee.ts";
import { METHOD_NOT_FOUND, sendWithWallet, signatureOf, SIWS, walletSigner, type PhoneWallet } from "../wallet.ts";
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

/** Mainnet for a send: a blockhash read at `slot`, then one of `statuses` a poll (the last repeats); what the app sent itself. */
function sendRpc(statuses: unknown[], slot = 77n) {
  const calls = { polls: 0, sent: [] as string[] };
  const reply = (value: unknown) => ({ send: async () => value });
  const rpc = {
    getLatestBlockhash: () => reply({ context: { slot }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100n } }),
    getSignatureStatuses: () => reply({ value: [statuses[Math.min(calls.polls++, statuses.length - 1)] ?? null] }),
    getTransaction: () => reply(null),
    sendTransaction: (wire: string) => (calls.sent.push(wire), reply("5ent8yTheApp")),
  };
  return { rpc: rpc as unknown as Rpc<SolanaRpcApi>, calls };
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
  it("signs a mainnet transaction through wallet-ui's signTransactions, wire bytes in and out", async () => {
    const phone = await key();
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(phone.address, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash("11111111111111111111111111111111"), lastValidBlockHeight: 0n }, m),
    );
    const unsigned = new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
    const seen: Transaction[] = [];
    const signer = walletSigner(phone.address, async (transaction) => {
      seen.push(transaction);
      return partiallySignTransaction([phone.keyPair], transaction);
    });
    expect(signer.address).toBe(phone.address);
    const signed = getTransactionDecoder().decode(await signer.signTransaction(unsigned, "solana:devnet"));
    // The wallet was handed the transaction the app built, and its signature is over that message.
    expect(seen.map((t) => t.messageBytes)).toEqual([signed.messageBytes]);
    expect(await verifySignature(await getPublicKeyFromAddress(phone.address), signed.signatures[phone.address]!, signed.messageBytes)).toBe(true);
  });

  it("hands a mainnet transaction to the wallet to sign and send, then waits for the cluster", async () => {
    const phone = await key();
    const { rpc, calls } = sendRpc([null, { confirmationStatus: "processed", err: null }, { confirmationStatus: "confirmed", err: null }]);
    const asked: [Transaction, bigint][] = [];
    const wallet: PhoneWallet = {
      address: phone.address,
      signAndSend: async (transaction, minContextSlot) => {
        asked.push([transaction, minContextSlot]);
        return (await partiallySignTransaction([phone.keyPair], transaction)).signatures[phone.address]!;
      },
      signOnly: walletSigner(phone.address, async () => {
        throw new Error("a wallet with sign-and-send is never asked to sign only");
      }),
    };
    const done = await sendWithWallet(rpc, wallet, [transferInstruction(phone.address, wallet.address, 1)], { pollMs: 1 });
    // One transaction, paid by the phone, no earlier than the slot its blockhash was read at.
    expect(asked.map(([transaction, slot]) => [Object.keys(transaction.signatures), slot])).toEqual([[[phone.address], 77n]]);
    // The wallet sent it: the app waited on the wallet's signature until confirmed and sent nothing itself.
    const [transaction] = asked[0];
    const signature = (await partiallySignTransaction([phone.keyPair], transaction)).signatures[phone.address]!;
    expect(done.signature).toBe(getBase58Decoder().decode(signature));
    expect([calls.polls, calls.sent.length]).toEqual([3, 0]);
  });

  it("signs only for a wallet that has no sign-and-send, and for no other refusal", async () => {
    const phone = await key();
    const notFound = Object.assign(new Error("Method not found"), { code: METHOD_NOT_FOUND });
    const declined = Object.assign(new Error("declined"), { code: -3 }); // ERROR_NOT_SIGNED
    let signedOnly = 0;
    const signOnly = walletSigner(phone.address, async (transaction) => {
      signedOnly++;
      return partiallySignTransaction([phone.keyPair], transaction);
    });
    const refusing = (error: Error, only = signOnly): PhoneWallet => ({
      address: phone.address,
      signOnly: only,
      signAndSend: async () => {
        throw error;
      },
    });
    // Without the method the wallet signs, and the app sends the bytes and waits.
    const { rpc, calls } = sendRpc([{ confirmationStatus: "confirmed", err: null }]);
    expect((await sendWithWallet(rpc, refusing(notFound), [], { pollMs: 1 })).signature).toBe("5ent8yTheApp");
    expect([signedOnly, calls.sent.length]).toEqual([1, 1]);
    // A member who declines, or a wallet that cannot sign only either: nothing more is asked.
    await expect(sendWithWallet(sendRpc([]).rpc, refusing(declined), [])).rejects.toBe(declined);
    await expect(sendWithWallet(sendRpc([]).rpc, { ...refusing(notFound), signOnly: undefined }, [])).rejects.toBe(notFound);
    expect(signedOnly).toBe(1);
  });

  it("explains a transaction the wallet sent that the program refused", async () => {
    const phone = await key();
    const err = { InstructionError: [0, { Custom: 0x7006 }] };
    const { rpc } = sendRpc([null, { confirmationStatus: "confirmed", err }]);
    const wallet: PhoneWallet = { address: phone.address, signAndSend: async (transaction) => (await partiallySignTransaction([phone.keyPair], transaction)).signatures[phone.address]! };
    const failure = await sendWithWallet(rpc, wallet, [], { explain, pollMs: 1 }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TxFailure);
    expect((failure as TxFailure).message).toBe("The circle has already started.");
    expect((failure as TxFailure).signature).toMatch(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
  });

  it("takes the signature from what the wallet returns for a message", () => {
    const signature = new Uint8Array(64).fill(5);
    expect(signatureOf(new Uint8Array([...new TextEncoder().encode("hello"), ...signature]))).toEqual(signature);
    expect(signatureOf(signature)).toEqual(signature);
  });

  it("names the app's own scheme in Privy's sign-in message", () => {
    const { expo } = JSON.parse(readFileSync(new URL("../../app.json", import.meta.url), "utf8"));
    expect([SIWS.domain, SIWS.uri]).toEqual([expo.scheme, `${expo.scheme}://privy-login`]);
  });
});
