// What the devnet build adds to the app's logic: a second RPC endpoint, the
// wallet's own endpoint for a transaction it sends, one more try for a
// transaction the wallet could not submit, the log of what was sent, the
// labels a screen shows and the rule that reveals a bid by itself.
import { address, createKeyPairSignerFromPrivateKeyBytes, getBase58Encoder, getTransactionEncoder, partiallySignTransaction, type Rpc, type RpcTransport, type SolanaRpcApi, type Transaction } from "@solana/kit";
import { CONSTANTS } from "chit-client";
import { noSigner, transferInstruction } from "rollup-kit-web";
import { describe, expect, it } from "vitest";

import * as chain from "../chain.ts";
import { appendLog, layerName, loadLog, LOG_MAX, sentLabel, WALLET_LOG, type Sent } from "../log.ts";
import { finishedSummary, memberName, needsTestFunds, organiserName, REVEAL_EVERY, REVEAL_TRIES, shouldReveal, sol, tableLine, TEST_TABLE_NOTE, paymentUnit } from "../model.ts";
import { unavailable, withFallback } from "../transport.ts";
import { fixture, memoryStore, PROGRAM } from "./helpers.ts";

const { inputs } = fixture;
const [me, bot, host] = [address(inputs.organiser), address(inputs.member1), address(inputs.validator)];
const config: chain.ChainConfig = { program: PROGRAM, validator: address(inputs.validator), usdcMint: address(inputs.usdcMint), practiceMint: address(inputs.practiceMint), cluster: "solana:devnet" };

describe("the second RPC endpoint", () => {
  const request = { payload: { method: "getSlot" } } as Parameters<RpcTransport>[0];
  const http = (statusCode: number) => Object.assign(new Error(`HTTP ${statusCode}`), { context: { statusCode } });
  const answers = (value: unknown) => (async () => value) as RpcTransport;
  const fails = (error: unknown) =>
    (async () => {
      throw error;
    }) as RpcTransport;

  it("is asked when the first cannot be reached, refuses for load, or breaks", async () => {
    for (const failure of [new TypeError("Network request failed"), http(429), http(500), http(503)]) {
      expect(unavailable(failure)).toBe(true);
      expect(await withFallback(fails(failure), answers("second"))(request)).toBe("second");
    }
    // Some endpoints say 429 inside a 200 answer.
    expect(await withFallback(answers({ error: { code: 429, message: "Too many requests" } }), answers("second"))(request)).toBe("second");
  });

  it("is not asked when the first answered, or refused for a reason another endpoint would share", async () => {
    let asked = 0;
    const second = (async () => (asked++, "second")) as RpcTransport;
    expect(await withFallback(answers({ result: 7 }), second)(request)).toEqual({ result: 7 });
    // A JSON-RPC error that is the cluster's answer (a failed simulation, say) stays the answer.
    expect(await withFallback(answers({ error: { code: -32002 } }), second)(request)).toEqual({ error: { code: -32002 } });
    for (const failure of [http(400), http(403), new Error("aborted")]) {
      expect(unavailable(failure)).toBe(false);
      await expect(withFallback(fails(failure), second)(request)).rejects.toBe(failure);
    }
    expect(asked).toBe(0);
  });
});

describe("a transaction the phone wallet sends", () => {
  const confirmed = { confirmationStatus: "confirmed", err: null };
  /** An endpoint that hands out `hash` at `slot` and counts what it is asked. */
  function endpoint(hash: string, slot: bigint) {
    const calls = { blockhash: [] as unknown[], polls: 0 };
    const reply = (value: unknown) => ({ send: async () => value });
    const rpc = {
      getLatestBlockhash: (options?: unknown) => (calls.blockhash.push(options), reply({ context: { slot }, value: { blockhash: hash, lastValidBlockHeight: 100n } })),
      getSignatureStatuses: () => (calls.polls++, reply({ value: [confirmed] })),
      getTransaction: () => reply(null),
    };
    return { rpc: rpc as unknown as Rpc<SolanaRpcApi>, calls };
  }
  const HASH = { app: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi", wallet: "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR" };
  const step = (from: string, to: string): chain.Step => ({ layer: "l1", label: "Join the circle", instructions: [transferInstruction(address(from), address(to), 1)] });

  async function phoneWallet(refusals: unknown[] = []) {
    const phone = await createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(32).fill(5));
    const asked: { hash: string; slot: bigint }[] = [];
    const wallet = {
      address: phone.address,
      signAndSend: async (transaction: Transaction, minContextSlot: bigint) => {
        // Which endpoint's blockhash the transaction was built on.
        const wire = new Uint8Array(getTransactionEncoder().encode(transaction));
        asked.push({ hash: [HASH.app, HASH.wallet].find((hash) => contains(wire, hash)) ?? "?", slot: minContextSlot });
        if (asked.length <= refusals.length) throw refusals[asked.length - 1];
        return (await partiallySignTransaction([phone.keyPair], transaction)).signatures[phone.address]!;
      },
    };
    return { phone, wallet, asked };
  }
  /** Whether the wire bytes carry the base58 blockhash `hash`. */
  function contains(wire: Uint8Array, hash: string) {
    const bytes = getBase58Encoder().encode(hash);
    return wire.some((_, at) => bytes.every((byte, i) => wire[at + i] === byte));
  }

  it("takes its blockhash and its minimum slot from the wallet's endpoint at confirmed, and waits on the app's own", async () => {
    const [app, walletSide] = [endpoint(HASH.app, 10n), endpoint(HASH.wallet, 99n)];
    const { phone, wallet, asked } = await phoneWallet();
    const [done] = await chain.run({ l1: app.rpc, rollup: app.rpc, wallet: walletSide.rpc }, config, { wallet, session: noSigner }, [step(phone.address, bot)]);
    expect(asked).toEqual([{ hash: HASH.wallet, slot: 99n }]);
    expect(walletSide.calls.blockhash).toEqual([{ commitment: "confirmed" }]);
    // The app's endpoint was never asked for a blockhash, and it alone was polled for the confirmation.
    expect([app.calls.blockhash.length, app.calls.polls, walletSide.calls.polls]).toEqual([0, 1, 0]);
    expect(done.signature.length).toBeGreaterThan(80);
  });

  it("uses the one endpoint it has when the wallet's is not named", async () => {
    const app = endpoint(HASH.app, 10n);
    const { phone, wallet, asked } = await phoneWallet();
    await chain.run({ l1: app.rpc, rollup: app.rpc }, config, { wallet, session: noSigner }, [step(phone.address, bot)]);
    expect(asked).toEqual([{ hash: HASH.app, slot: 10n }]);
  });

  it("is offered once more, with a new blockhash, when the wallet could not submit it", async () => {
    for (const code of [-4, -2]) {
      const [app, walletSide] = [endpoint(HASH.app, 10n), endpoint(HASH.wallet, 99n)];
      const refusal = Object.assign(new Error("not submitted"), { code });
      expect(chain.notSubmitted(refusal)).toBe(true);
      const { phone, wallet, asked } = await phoneWallet([refusal]);
      const done = await chain.run({ l1: app.rpc, rollup: app.rpc, wallet: walletSide.rpc }, config, { wallet, session: noSigner }, [step(phone.address, bot)]);
      expect([done.length, asked.length, walletSide.calls.blockhash.length]).toEqual([1, 2, 2]);
    }
  });

  it("is not offered a third time, and not again at all when the member declined", async () => {
    const [app, walletSide] = [endpoint(HASH.app, 10n), endpoint(HASH.wallet, 99n)];
    const refusal = Object.assign(new Error("not submitted"), { code: -4 });
    const twice = await phoneWallet([refusal, refusal]);
    await expect(chain.run({ l1: app.rpc, rollup: app.rpc, wallet: walletSide.rpc }, config, { wallet: twice.wallet, session: noSigner }, [step(twice.phone.address, bot)])).rejects.toBe(refusal);
    expect(twice.asked.length).toBe(2);
    // -3 is "not signed": the member said no.
    const declined = Object.assign(new Error("declined"), { code: -3 });
    expect(chain.notSubmitted(declined)).toBe(false);
    expect(chain.notSubmitted(new Error("anything else"))).toBe(false);
    const once = await phoneWallet([declined]);
    await expect(chain.run({ l1: app.rpc, rollup: app.rpc, wallet: walletSide.rpc }, config, { wallet: once.wallet, session: noSigner }, [step(once.phone.address, bot)])).rejects.toBe(declined);
    expect(once.asked.length).toBe(1);
  });
});

describe("the log of what this phone sent", () => {
  const sent = (n: number, layer: Sent["layer"] = "l1"): Sent => ({ label: `Step ${n}`, layer, signature: `sig${n}`, at: 1_000 + n });

  it("keeps a circle's transactions newest first, apart from another circle's and the wallet's own", async () => {
    const store = memoryStore();
    await appendLog(store, me, bot, [sent(1), sent(2, "rollup")]);
    expect(await appendLog(store, me, bot, [sent(3)])).toEqual([sent(3), sent(2, "rollup"), sent(1)]);
    await appendLog(store, me, WALLET_LOG, [sent(9)]);
    expect(await loadLog(store, me, bot)).toEqual([sent(3), sent(2, "rollup"), sent(1)]);
    expect(await loadLog(store, me, WALLET_LOG)).toEqual([sent(9)]);
    expect(await loadLog(store, bot, bot)).toEqual([]);
    expect([...store.map.keys()].sort()).toEqual([`chit.log.${me}.${bot}`, `chit.log.${me}.wallet`]);
  });

  it("keeps the newest forty, and reads anything unreadable as empty", async () => {
    const store = memoryStore();
    await appendLog(store, me, bot, Array.from({ length: LOG_MAX + 5 }, (_, n) => sent(n)));
    const kept = await loadLog(store, me, bot);
    expect([kept.length, kept[0].signature, kept.at(-1)?.signature]).toEqual([LOG_MAX, `sig${LOG_MAX + 4}`, "sig5"]);
    await store.setItem(`chit.log.${me}.${bot}`, "{not json");
    expect(await loadLog(store, me, bot)).toEqual([]);
    await store.setItem(`chit.log.${me}.${bot}`, JSON.stringify([sent(1), { label: "no signature" }, null]));
    expect(await loadLog(store, me, bot)).toEqual([sent(1)]);
  });

  it("names each layer, and announces a transaction as the emulator journey reads it", () => {
    expect([layerName("l1"), layerName("rollup"), layerName("l1", "solana:mainnet")]).toEqual(["Solana devnet", "MagicBlock rollup", "Solana"]);
    const label = sentLabel({ label: "Commit the bid", layer: "rollup", signature: "5ig", at: 1 });
    expect(label).toBe("Transaction Commit the bid on MagicBlock rollup 5ig");
    // scripts/android-e2e.py `signatures()` parses exactly this.
    expect(/^Transaction (.+) on (Solana devnet|MagicBlock rollup) (\S+)$/.exec(label)?.slice(1)).toEqual(["Commit the bid", "MagicBlock rollup", "5ig"]);
  });
});

describe("what a screen calls things", () => {
  it("calls devnet tokens test tokens, a bot a bot, and the service's table hosted", () => {
    expect(paymentUnit({ flags: CONSTANTS.circleFlags.practice })).toBe("test tokens");
    expect(paymentUnit({ flags: 0 })).toBe("USDC");
    expect(memberName(me, me, [bot])).toBe("You");
    expect(memberName(bot, me, [bot])).toBe(`Bot · ${bot.slice(0, 4)}…${bot.slice(-4)}`);
    // Only an address the service lists is a bot.
    expect(memberName(bot, me, [])).toBe(`${bot.slice(0, 4)}…${bot.slice(-4)}`);
    expect(organiserName(host, host)).toBe("Hosted by Chit's devnet service");
    expect(organiserName(bot, host)).toBe(`Organiser ${bot.slice(0, 4)}…${bot.slice(-4)}`);
    expect(organiserName(bot, "")).toMatch(/^Organiser /);
    expect(TEST_TABLE_NOTE).toBe("No Seeker check and no repayment record");
  });

  it("describes the hosted table from its own terms", () => {
    expect(tableLine(chain.TABLE)).toBe("3 seats · 2-minute rounds · 2 bots");
    expect(tableLine({ seatsMax: 5, period: 60n })).toBe("5 seats · 1-minute rounds · 4 bots");
    expect(tableLine({ seatsMax: 3, period: 90 })).toBe("3 seats · 90-second rounds · 2 bots");
  });

  it("offers the faucet under 0.0034 SOL or under 60 test tokens", () => {
    expect(needsTestFunds({ lamports: 0n, tokens: 0n })).toBe(true);
    expect(needsTestFunds({ lamports: 3_399_999n, tokens: 100_000_000n })).toBe(true);
    expect(needsTestFunds({ lamports: 5_000_000n, tokens: 59_999_999n })).toBe(true);
    expect(needsTestFunds({ lamports: 3_400_000n, tokens: 60_000_000n })).toBe(false);
  });

  it("writes SOL to the lamport and a finished circle from its receipt", () => {
    expect([sol(0n), sol(5_000_000n), sol(1_000_000_000n), sol(1_234_567_890n)]).toEqual(["0", "0.005", "1", "1.23456789"]);
    expect(finishedSummary({ deposited: [38_008_349n, 0n], paid: [39_500_000n, 0n] }, "test tokens")).toBe("You paid 38.008349 and received 39.5 test tokens");
  });
});

describe("revealing a bid without being asked", () => {
  const bid = { round: 2, salt: "ab", revealed: false };
  const due = { reveal: true, bid, round: 2, busy: false, tries: 0, lastTryAt: 0, now: 1_000 };

  it("happens inside the reveal window, for this round's confirmed bid", () => {
    expect(shouldReveal(due)).toBe(true);
  });

  it("does not happen outside the window, without a salted bid of this round, or once it is revealed", () => {
    expect(shouldReveal({ ...due, reveal: false })).toBe(false);
    expect(shouldReveal({ ...due, bid: null })).toBe(false);
    // A plain bid in a sealed book has nothing to reveal.
    expect(shouldReveal({ ...due, bid: { ...bid, salt: null } })).toBe(false);
    expect(shouldReveal({ ...due, bid: { ...bid, round: 1 } })).toBe(false);
    expect(shouldReveal({ ...due, bid: { ...bid, revealed: true } })).toBe(false);
  });

  it("waits its turn, two seconds between tries, and gives up after four", () => {
    expect(shouldReveal({ ...due, busy: true })).toBe(false);
    expect(shouldReveal({ ...due, tries: 1, lastTryAt: due.now - REVEAL_EVERY + 1 })).toBe(false);
    expect(shouldReveal({ ...due, tries: 1, lastTryAt: due.now - REVEAL_EVERY })).toBe(true);
    expect(shouldReveal({ ...due, tries: REVEAL_TRIES - 1, lastTryAt: 0 })).toBe(true);
    expect(shouldReveal({ ...due, tries: REVEAL_TRIES, lastTryAt: 0 })).toBe(false);
    expect([REVEAL_TRIES, REVEAL_EVERY]).toEqual([4, 2]);
  });
});
