/**
 * The faucet against a fake cluster (JSON-RPC over the injected fetch: it
 * decodes each transaction, checks the faucet's signature and moves the
 * balances), the real `FaucetLedger` class over `node:sqlite`, and a clock
 * the test turns by hand.
 */
import { getBase58Decoder, getBase64Encoder, getCompiledTransactionMessageDecoder, getTransactionDecoder, type Address } from "@solana/kit";
import { DatabaseSync } from "node:sqlite";
import { ATA_PROGRAM_ID, ataPda, SYSTEM_PROGRAM_ID, TOKEN_PROGRAM_ID } from "rollup-kit-web";
import { beforeEach, describe, expect, it } from "vitest";

import { amounts, clientKey, CONFIRM_MS, CONFIRM_POLLS, DEVNET_GENESIS, EMPTY, forget, NOT_OPEN, PUBLIC_DEVNET_RPC } from "../src/faucet.ts";
import { handle, type Deps, type Env } from "../src/index.ts";
import { FaucetLedger, type LedgerNamespace, type LedgerState } from "../src/ledger.ts";
import { addressBytes, faucetKey, kv, NOW, PROGRAM, SECRET, wallet } from "./helpers.ts";

const MINT = "5sYiBVVjatb6gm8MukVScD91yQPWVRwo4Tjp2rSJCWwa" as Address;
const RPC = "https://rpc.example/?api-key=not-a-real-key";
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const IP = "203.0.113.7";
const FEE = 5_000n;
/** What the fake cluster asks for a token account. The faucet never reads it. */
const RENT = 754_475n;

interface Drip {
  signature: string;
  /** The faucet's signature is good for these bytes. */
  signed: boolean;
  options: Record<string, unknown>;
  /** The instructions, in order: "account", "tokens", "sol". */
  steps: string[];
  lamports: bigint;
  tokens: bigint;
  decimals: number;
}

function cluster(faucet: Address) {
  const lamports = new Map<string, bigint>();
  /** Token accounts of the practice mint, by address. */
  const tokens = new Map<string, bigint>();
  const failed = new Set<string>();
  const state = {
    genesis: DEVNET_GENESIS,
    /** How `sendTransaction` goes wrong, if it does. */
    fail: null as null | "preflight" | "transport" | "landed",
    /** Looks at a signature before the cluster reports it confirmed. */
    pending: 0,
    reads: true,
    sent: [] as Drip[],
    calls: [] as string[],
    /** What the configured RPC answers everything with: an HTTP status (429: its key is used up), or null when it works. */
    primary: null as null | number,
    /** The cluster the public RPC says it is, and what it was asked. */
    publicGenesis: DEVNET_GENESIS,
    asked: { configured: [] as string[], public: [] as string[] },
  };
  const move = (map: Map<string, bigint>, key: string, by: bigint) => map.set(key, (map.get(key) ?? 0n) + by);

  async function sendTransaction(wire: string, options: Record<string, unknown>): Promise<Drip | null> {
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(wire));
    const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (message.version !== 0) return null;
    const keys = message.staticAccounts as string[];
    const signature = tx.signatures[faucet];
    const key = await crypto.subtle.importKey("raw", addressBytes(faucet) as BufferSource, { name: "Ed25519" }, false, ["verify"]);
    const drip: Drip = {
      signature: signature ? getBase58Decoder().decode(signature) : "",
      signed: keys[0] === faucet && !!signature && (await crypto.subtle.verify("Ed25519", key, signature as BufferSource, tx.messageBytes as BufferSource)),
      options,
      steps: [],
      lamports: 0n,
      tokens: 0n,
      decimals: -1,
    };
    const after = { lamports: new Map(lamports), tokens: new Map(tokens) };
    move(after.lamports, faucet, -FEE);
    for (const step of message.instructions) {
      const program = keys[step.programAddressIndex];
      const at = (i: number) => keys[step.accountIndices![i]];
      const data = Uint8Array.from(step.data ?? []);
      const view = new DataView(data.buffer);
      if (program === ATA_PROGRAM_ID && data.length === 1 && data[0] === 1) {
        drip.steps.push("account");
        if (!after.tokens.has(at(1))) {
          after.tokens.set(at(1), 0n);
          move(after.lamports, at(0), -RENT);
        }
      } else if (program === TOKEN_PROGRAM_ID && data[0] === 12 && at(1) === MINT) {
        drip.steps.push("tokens");
        drip.tokens = view.getBigUint64(1, true);
        drip.decimals = data[9];
        if (!after.tokens.has(at(2)) || (after.tokens.get(at(0)) ?? 0n) < drip.tokens) return null;
        move(after.tokens, at(0), -drip.tokens);
        move(after.tokens, at(2), drip.tokens);
      } else if (program === SYSTEM_PROGRAM_ID && view.getUint32(0, true) === 2) {
        drip.steps.push("sol");
        drip.lamports = view.getBigUint64(4, true);
        move(after.lamports, at(0), -drip.lamports);
        move(after.lamports, at(1), drip.lamports);
      } else {
        drip.steps.push("unknown");
      }
    }
    if ((after.lamports.get(faucet) ?? 0n) < 0n || state.fail === "preflight") return null;
    state.sent.push(drip);
    if (state.fail === "landed") {
      failed.add(drip.signature);
      move(lamports, faucet, -FEE);
      return drip;
    }
    for (const [key, value] of after.lamports) lamports.set(key, value);
    for (const [key, value] of after.tokens) tokens.set(key, value);
    return drip;
  }

  const fetcher = async (url: string, init?: RequestInit): Promise<Response> => {
    // The two addresses are one cluster's nodes: the configured RPC and the public one.
    expect([RPC, PUBLIC_DEVNET_RPC]).toContain(url);
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: any[] };
    state.calls.push(method);
    state.asked[url === RPC ? "configured" : "public"].push(method);
    const result = (value: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: value }));
    if (url === RPC && state.primary !== null) return new Response("refused", { status: state.primary });
    if (!state.reads) return new Response("down", { status: 503 });
    if (method === "getGenesisHash") return result(url === RPC ? state.genesis : state.publicGenesis);
    if (method === "getLatestBlockhash") return result({ context: { slot: 1 }, value: { blockhash: DEVNET_GENESIS, lastValidBlockHeight: 1_000 } });
    if (method === "getMultipleAccounts") {
      const value = (params[0] as string[]).map((key) => {
        if (tokens.has(key)) {
          const data = new Uint8Array(165);
          new DataView(data.buffer).setBigUint64(64, tokens.get(key)!, true);
          return { lamports: Number(RENT), owner: TOKEN_PROGRAM_ID, data: [btoa(String.fromCharCode(...data)), "base64"], executable: false, space: 165 };
        }
        return lamports.has(key) ? { lamports: Number(lamports.get(key)), owner: SYSTEM_PROGRAM_ID, data: ["", "base64"], executable: false, space: 0 } : null;
      });
      return result({ context: { slot: 1 }, value });
    }
    if (method === "sendTransaction") {
      const drip = await sendTransaction(params[0], params[1]);
      if (!drip) return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32002, message: "Transaction simulation failed" } }));
      return state.fail === "transport" ? new Response("gateway timeout", { status: 504 }) : result(drip.signature);
    }
    if (method === "getSignatureStatuses") {
      const signature = params[0][0] as string;
      if (failed.has(signature)) return result({ value: [{ err: { InstructionError: [0, "Custom"] }, confirmationStatus: "confirmed" }] });
      return result({ value: [state.pending-- > 0 ? null : { err: null, confirmationStatus: "confirmed" }] });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } }));
  };

  return {
    state,
    fetch: fetcher,
    lamports: (key: string) => lamports.get(key) ?? 0n,
    /** Atoms in `owner`'s token account, or null when it has none. */
    tokens: async (owner: string) => tokens.get(await ataPda(owner as Address, MINT)) ?? null,
    /** Sets what `owner` holds. `atoms` null: no token account. */
    async hold(owner: string, sol: bigint, atoms: bigint | null) {
      lamports.set(owner, sol);
      const account = await ataPda(owner as Address, MINT);
      if (atoms === null) tokens.delete(account);
      else tokens.set(account, atoms);
    },
  };
}

/** The Durable Object's runtime: its SQL storage over `node:sqlite`, and the namespace that finds it. */
function ledger(clock: { now: number }, env: Env) {
  const db = new DatabaseSync(":memory:");
  const state: LedgerState = {
    storage: {
      sql: {
        exec: (query, ...bindings) => {
          const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
          return { toArray: () => rows };
        },
      },
      transactionSync: (closure) => {
        db.exec("BEGIN");
        try {
          const value = closure();
          db.exec("COMMIT");
          return value;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
    },
  };
  const object = new FaucetLedger(state, env);
  object.now = () => clock.now;
  const names: unknown[] = [];
  const book = { down: false, names, rows: () => db.prepare("SELECT wallet, client, service, sol, settled FROM drips ORDER BY id").all() as Record<string, unknown>[] };
  const namespace: LedgerNamespace = {
    idFromName: (name) => (names.push(name), name),
    get: () => ({
      fetch: async (input, init) => {
        if (book.down) throw new Error("the object is overloaded");
        return object.fetch(new Request(input, init));
      },
    }),
  };
  return { book, namespace };
}

async function world(vars: Partial<Env> = {}) {
  const key = await faucetKey();
  const clock = { now: NOW, slept: 0 };
  const net = cluster(key.address);
  await net.hold(key.address, 200_000_000n, 10_000_000_000n);
  const limited = new Map<string, number>();
  const env: Env = {
    PUSH: kv(),
    SERVICE_TOKEN: SECRET,
    CHIT_PROGRAM_ID: PROGRAM,
    HELIUS_RPC_URL: RPC,
    FAUCET_KEYPAIR_JSON: key.json,
    PRACTICE_MINT: MINT,
    FAUCET_LIMIT: { limit: async ({ key: who }) => ({ success: limited.set(who, (limited.get(who) ?? 0) + 1).get(who)! <= 5 }) },
    ...vars,
  };
  const { book, namespace } = ledger(clock, env);
  if (!("FAUCET_LEDGER" in vars)) env.FAUCET_LEDGER = namespace;
  const deps: Deps = {
    fetch: net.fetch,
    now: () => clock.now,
    chain: { account: async () => null, heldMints: async () => [], mintInfo: async () => null, attest: async () => "signature" },
    sleep: async (ms) => void (clock.slept += ms),
  };
  const ask = async (request: Request) => {
    const response = await handle(request, env, deps);
    return { status: response.status, body: (await response.json()) as Record<string, any>, cache: response.headers.get("cache-control") };
  };
  /** `POST /v1/faucet`. A new minute for the rate limit each time unless `minute` is false. */
  const post = (to: unknown, options: { ip?: string; token?: string; raw?: string; minute?: boolean } = {}) => {
    if (options.minute !== false) limited.clear();
    const headers: Record<string, string> = { "cf-connecting-ip": options.ip ?? IP, ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) };
    return ask(new Request("https://chit.example/v1/faucet", { method: "POST", headers, body: options.raw ?? JSON.stringify({ wallet: to }) }));
  };
  const get = (path = "/v1/faucet") => ask(new Request(`https://chit.example${path}`));
  const fresh = async () => (await wallet()).address;
  return { faucet: key.address, clock, net, env, book, post, get, fresh };
}

beforeEach(() => forget());

describe("what the faucet sends", () => {
  it("gives an empty wallet 0.005 SOL and 100 tokens in one transaction it signs and pays for", async () => {
    const { faucet, net, post, fresh, book } = await world();
    const member = await fresh();
    const { status, body } = await post(member);
    expect(status).toBe(200);
    const [drip] = net.state.sent;
    expect(body).toEqual({ signature: drip.signature, lamports: 5_000_000, tokens: 100_000_000, explorer: `https://explorer.solana.com/tx/${drip.signature}?cluster=devnet`, confirmed: true });
    expect(drip.signed).toBe(true);
    expect(drip.steps).toEqual(["account", "tokens", "sol"]);
    expect([drip.lamports, drip.tokens, drip.decimals]).toEqual([5_000_000n, 100_000_000n, 6]);
    expect(drip.options).toMatchObject({ encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed" });
    expect([net.lamports(member), await net.tokens(member)]).toEqual([5_000_000n, 100_000_000n]);
    // The faucet paid the fee and whatever the cluster asked for the new account.
    expect([net.lamports(faucet), await net.tokens(faucet)]).toEqual([200_000_000n - 5_000_000n - RENT - FEE, 9_900_000_000n]);
    expect(net.state.sent.length).toBe(1);
    expect(net.state.calls).not.toContain("getMinimumBalanceForRentExemption");
    // One instance, found by name each time: once to reserve, once to settle.
    expect(book.names).toEqual(["chit", "chit"]);
    expect(book.rows()).toEqual([{ wallet: member, client: IP, service: 0, sol: 1, settled: 1 }]);
  });

  it("tops up only what a partly funded wallet is short of", async () => {
    const { net, post, fresh, book } = await world();
    const [shortOfSol, shortOfTokens, noAccount] = [await fresh(), await fresh(), await fresh()];
    await net.hold(shortOfSol, 1_000_000n, 70_000_000n);
    await net.hold(shortOfTokens, 3_400_000n, 59_999_999n);
    await net.hold(noAccount, 4_000_000n, null);

    expect((await post(shortOfSol, { ip: "198.51.100.1" })).body).toMatchObject({ lamports: 4_000_000, tokens: 0 });
    expect(net.state.sent[0].steps).toEqual(["sol"]);
    expect([net.lamports(shortOfSol), await net.tokens(shortOfSol)]).toEqual([5_000_000n, 70_000_000n]);

    expect((await post(shortOfTokens, { ip: "198.51.100.2" })).body).toMatchObject({ lamports: 0, tokens: 40_000_001 });
    expect(net.state.sent[1].steps).toEqual(["account", "tokens"]);
    expect([net.lamports(shortOfTokens), await net.tokens(shortOfTokens)]).toEqual([3_400_000n, 100_000_000n]);

    expect((await post(noAccount, { ip: "198.51.100.3" })).body).toMatchObject({ lamports: 0, tokens: 100_000_000 });
    // Tokens only is not a SOL drip, unless the faucet pays for a new token account.
    expect(book.rows().map((row) => row.sol)).toEqual([1, 0, 1]);

    expect(amounts(3_399_999n, 60_000_000n)).toEqual({ lamports: 1_600_001n, tokens: 0n });
    expect(amounts(0n, 0n)).toEqual({ lamports: 5_000_000n, tokens: 100_000_000n });
  });

  it("sends a funded wallet nothing and books nothing", async () => {
    const { net, post, fresh, book } = await world();
    const member = await fresh();
    await net.hold(member, 3_400_000n, 60_000_000n);
    const { status, body } = await post(member);
    expect([status, body.signature]).toEqual([200, null]);
    expect(body.reason).toBe("This wallet already has enough devnet SOL and test tokens.");
    expect(net.state.sent.length).toBe(0);
    expect(book.rows()).toEqual([]);
    // A wallet the faucet has just funded needs nothing more.
    const other = await fresh();
    expect((await post(other)).status).toBe(200);
    expect((await post(other)).body.signature).toBe(null);
    expect(net.state.sent.length).toBe(1);
  });

  it("refuses what is not a wallet address before asking the chain", async () => {
    const { faucet, net, post, book } = await world();
    for (const bad of ["not-an-address", "", 7, null, "0x52908400098527886E0F7030069857D2E4169EE7", `${MINT}1`, faucet]) {
      const { status, body } = await post(bad);
      expect([status, body]).toEqual([400, { error: "That is not a Solana wallet address." }]);
    }
    expect((await post(null, { raw: "{" })).status).toBe(400);
    expect((await post(null, { raw: JSON.stringify({ wallet: MINT, pad: "x".repeat(2_000) }) })).status).toBe(400);
    expect(net.state.calls).toEqual([]);
    expect(book.rows()).toEqual([]);
  });
});

describe("the faucet's limits", () => {
  it("gives one wallet three drips a UTC day", async () => {
    const { clock, net, post, fresh } = await world();
    const member = await fresh();
    for (let i = 0; i < 3; i++) {
      expect((await post(member)).status).toBe(200);
      await net.hold(member, 0n, 0n);
    }
    expect(await post(member)).toMatchObject({ status: 429, body: { error: "This wallet has already had 3 top-ups today." } });
    expect((await post(member, { ip: "198.51.100.9" })).status).toBe(429);
    expect(net.state.sent.length).toBe(3);
    clock.now += 86_400;
    expect((await post(member)).status).toBe(200);
  });

  it("gives one client six drips a UTC day", async () => {
    const { net, post, fresh } = await world();
    for (let i = 0; i < 6; i++) expect((await post(await fresh())).status).toBe(200);
    expect(await post(await fresh())).toMatchObject({ status: 429, body: { error: "This network has already had 6 top-ups today." } });
    expect((await post(await fresh(), { ip: "203.0.113.8" })).status).toBe(200);
    expect(net.state.sent.length).toBe(7);
  });

  it("counts an IPv6 client by its /64", async () => {
    expect(clientKey("2001:db8:aa:bb:1:2:3:4")).toBe("2001:db8:aa:bb::/64");
    expect(clientKey("2001:0DB8:00aa:00bb::1")).toBe("2001:db8:aa:bb::/64");
    expect(clientKey("2001:db8:aa:bc::1")).toBe("2001:db8:aa:bc::/64");
    expect(clientKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(clientKey("::1")).toBe("0:0:0:0::/64");
    expect(clientKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(clientKey("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(clientKey("::ffff:cb00:7107")).toBe("203.0.113.7");
    expect(clientKey(" 203.0.113.7 ")).toBe("203.0.113.7");
    for (const odd of [null, "", "203.0.113.256", "1.2.3", "2001:db8::1::2", "2001:db8:1:2:3:4:5:6:7", "g::1", "localhost"]) expect(clientKey(odd)).toBe("unknown");

    const { post, fresh, book } = await world();
    for (let i = 0; i < 6; i++) expect((await post(await fresh(), { ip: `2001:db8:aa:bb:${i}::${i + 1}` })).status).toBe(200);
    expect((await post(await fresh(), { ip: "2001:db8:aa:bb:ffff:ffff:ffff:ffff" })).status).toBe(429);
    expect((await post(await fresh(), { ip: "2001:db8:aa:bc::1" })).status).toBe(200);
    expect(new Set(book.rows().map((row) => row.client))).toEqual(new Set(["2001:db8:aa:bb::/64", "2001:db8:aa:bc::/64"]));
  });

  it("stops giving SOL after FAUCET_DAILY_MEMBERS drips a UTC day, and still tops up tokens", async () => {
    const { clock, net, post, fresh, get } = await world({ FAUCET_DAILY_MEMBERS: "2" });
    expect((await post(await fresh(), { ip: "198.51.100.1" })).status).toBe(200);
    expect((await post(await fresh(), { ip: "198.51.100.2" })).status).toBe(200);
    const late = await fresh();
    expect(await post(late, { ip: "198.51.100.3" })).toMatchObject({ status: 429, body: { error: "The faucet has given out all of its devnet SOL for today." } });
    // A new token account's rent is SOL too.
    const noAccount = await fresh();
    await net.hold(noAccount, 4_000_000n, null);
    expect((await post(noAccount, { ip: "198.51.100.4" })).status).toBe(429);
    const shortOfTokens = await fresh();
    await net.hold(shortOfTokens, 4_000_000n, 1_000_000n);
    expect((await post(shortOfTokens, { ip: "198.51.100.5" })).body).toMatchObject({ lamports: 0, tokens: 99_000_000 });
    expect((await get()).body).toMatchObject({ dripsToday: 2, dailyCap: 2 });
    expect(net.state.sent.length).toBe(3);
    clock.now += 86_400;
    expect((await post(late, { ip: "198.51.100.3" })).status).toBe(200);
  });

  it("defaults to ten members a day", async () => {
    const { post, fresh, get } = await world({ FAUCET_DAILY_MEMBERS: "many" });
    for (let i = 0; i < 10; i++) expect((await post(await fresh(), { ip: `198.51.100.${i}` })).status).toBe(200);
    expect((await post(await fresh(), { ip: "198.51.100.99" })).status).toBe(429);
    expect((await get()).body).toMatchObject({ dripsToday: 10, dailyCap: 10 });
  });

  it("counts the service's drips against FAUCET_DAILY_CI only, whatever address they come from", async () => {
    const { net, post, fresh, get, book } = await world({ FAUCET_DAILY_MEMBERS: "1", FAUCET_DAILY_CI: "8" });
    for (let i = 0; i < 8; i++) expect((await post(await fresh(), { token: SECRET })).status).toBe(200);
    expect(await post(await fresh(), { token: SECRET })).toMatchObject({ status: 429, body: { error: "The faucet has reached its limit for automated runs today." } });
    expect((await get()).body).toMatchObject({ dripsToday: 0, dailyCap: 1 });
    // Members are counted apart, and the service's drips are not held against its address.
    expect((await post(await fresh())).status).toBe(200);
    expect((await post(await fresh())).status).toBe(429);
    expect(net.state.sent.length).toBe(9);
    expect(book.rows().filter((row) => row.service === 1).length).toBe(8);
  });

  it("treats a wrong service token, or any token while none is set, as a member", async () => {
    const { post, fresh } = await world({ FAUCET_DAILY_MEMBERS: "1" });
    expect((await post(await fresh(), { token: `${SECRET}x` })).status).toBe(200);
    expect((await post(await fresh(), { token: `${SECRET}x` })).status).toBe(429);
    const unset = await world({ FAUCET_DAILY_MEMBERS: "1", SERVICE_TOKEN: undefined });
    expect((await unset.post(await unset.fresh(), { token: "undefined" })).status).toBe(200);
    expect((await unset.post(await unset.fresh(), { token: "undefined" })).status).toBe(429);
    expect(unset.book.rows().map((row) => row.service)).toEqual([0]);
  });

  it("refuses the sixth request a minute from one client, before reading anything", async () => {
    const { net, post, fresh } = await world();
    const member = await fresh();
    await net.hold(member, 5_000_000n, 100_000_000n);
    for (let i = 0; i < 5; i++) expect((await post(member, { minute: false })).status).toBe(200);
    const calls = net.state.calls.length;
    expect(await post(member, { minute: false })).toMatchObject({ status: 429, body: { error: "Too many requests from this network in the last minute." } });
    expect((await post("not-an-address", { minute: false })).status).toBe(429);
    expect(net.state.calls.length).toBe(calls);
    expect((await post(member, { minute: false, ip: "203.0.113.8" })).status).toBe(200);
  });

  it("reserves once when two requests for one wallet arrive together", async () => {
    const { net, post, fresh, book } = await world();
    const member = await fresh();
    const answers = await Promise.all([post(member), post(member, { ip: "198.51.100.1" })]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 429]);
    expect(answers.find((answer) => answer.status === 429)!.body).toEqual({ error: "A request for this wallet is already in progress." });
    expect(net.state.sent.length).toBe(1);
    expect(book.rows().length).toBe(1);
    expect(net.lamports(member)).toBe(5_000_000n);
  });
});

describe("when the faucet cannot send", () => {
  it("releases the reservation when the cluster refuses the transaction", async () => {
    const { faucet, net, post, fresh, book } = await world();
    const member = await fresh();
    net.state.fail = "preflight";
    for (let i = 0; i < 4; i++) {
      expect(await post(member)).toMatchObject({ status: 502, body: { error: "The faucet's transaction was refused, so nothing was sent." } });
      expect(book.rows()).toEqual([]);
    }
    expect([net.state.sent.length, net.lamports(faucet), net.lamports(member)]).toEqual([0, 200_000_000n, 0n]);
    // Nothing was counted: the wallet still has its three drips.
    net.state.fail = null;
    for (let i = 0; i < 3; i++) {
      expect((await post(member)).status).toBe(200);
      await net.hold(member, 0n, 0n);
    }
    expect((await post(member)).status).toBe(429);
  });

  it("keeps a drip counted when its transaction failed after it was sent", async () => {
    const { net, post, fresh, book } = await world();
    const member = await fresh();
    net.state.fail = "landed";
    const { status, body } = await post(member);
    expect([status, body.error, body.signature]).toEqual([502, "The faucet's transaction failed on devnet.", net.state.sent[0].signature]);
    expect(book.rows()).toMatchObject([{ wallet: member, settled: 1 }]);
  });

  it("keeps the wallet waiting while it does not know whether a transaction went through", async () => {
    const { clock, net, post, fresh, book } = await world();
    const [lost, slow] = [await fresh(), await fresh()];
    net.state.fail = "transport";
    const first = await post(lost);
    expect([first.status, first.body.error, first.body.signature]).toEqual([502, "The faucet could not tell whether its transaction went through.", net.state.sent[0].signature]);
    // The transaction may have gone through, so it is not offered to the public RPC, which could refuse it.
    expect(net.state.asked.public).toEqual([]);
    net.state.fail = null;
    net.state.pending = 1_000;
    const second = await post(slow, { ip: "198.51.100.1" });
    expect([second.status, second.body.confirmed, second.body.lamports]).toEqual([200, false, 5_000_000]);
    expect(clock.slept).toBe(CONFIRM_POLLS * CONFIRM_MS);
    expect(book.rows().map((row) => row.settled)).toEqual([0, 0]);

    net.state.pending = 0;
    await net.hold(lost, 0n, null);
    expect((await post(lost)).body).toEqual({ error: "A request for this wallet is already in progress." });
    clock.now += 121;
    // The open reservation still counts as one of the wallet's three.
    for (let i = 0; i < 2; i++) {
      expect((await post(lost)).status).toBe(200);
      await net.hold(lost, 0n, null);
    }
    expect((await post(lost)).body).toEqual({ error: "This wallet has already had 3 top-ups today." });
  });

  it("answers 503 when the faucet is empty", async () => {
    const { faucet, net, post, fresh, book } = await world();
    const member = await fresh();
    await net.hold(faucet, 9_999_999n, 10_000_000_000n);
    expect(await post(member)).toMatchObject({ status: 503, body: { error: EMPTY } });
    await net.hold(faucet, 10_000_000n, 99_999_999n);
    expect(await post(member)).toMatchObject({ status: 503, body: { error: "The faucet is empty." } });
    await net.hold(faucet, 10_000_000n, null);
    expect((await post(member)).status).toBe(503);
    expect([net.state.sent.length, book.rows().length]).toEqual([0, 0]);
    await net.hold(faucet, 10_000_000n, 100_000_000n);
    expect((await post(member)).status).toBe(200);
  });

  it("refuses when the Durable Object cannot answer", async () => {
    const { net, post, fresh, get, book } = await world();
    book.down = true;
    expect(await post(await fresh())).toMatchObject({ status: 503, body: { error: "The faucet cannot check its limits right now." } });
    expect(await post(await fresh(), { token: SECRET })).toMatchObject({ status: 503 });
    expect((await get()).status).toBe(503);
    expect(net.state.sent.length).toBe(0);

    const limiter = await world({ FAUCET_LIMIT: { limit: async () => Promise.reject(new Error("no limiter")) } });
    expect((await limiter.post(await limiter.fresh())).status).toBe(503);
    expect(limiter.net.state.calls).toEqual([]);
  });

  it("sends only on devnet, and asks for the genesis hash once", async () => {
    const mainnet = await world();
    mainnet.net.state.genesis = MAINNET_GENESIS;
    for (let i = 0; i < 2; i++) expect(await mainnet.post(await mainnet.fresh())).toMatchObject({ status: 503, body: { error: "The faucet only works on Solana devnet." } });
    expect(mainnet.net.state.calls).toEqual(["getGenesisHash"]);
    // A configured RPC on another cluster is a mistake in the settings: the public RPC does not stand in for it.
    expect(mainnet.net.state.asked.public).toEqual([]);
    expect(await mainnet.get()).toMatchObject({ status: 503, body: { error: "The faucet only works on Solana devnet." } });
    expect(mainnet.book.rows()).toEqual([]);

    forget();
    const devnet = await world();
    for (let i = 0; i < 2; i++) expect((await devnet.post(await devnet.fresh())).status).toBe(200);
    expect(devnet.net.state.calls.filter((method) => method === "getGenesisHash").length).toBe(1);
  });

  it("answers 503 when the RPC is down, and books nothing", async () => {
    const { net, post, fresh, get, book } = await world();
    net.state.reads = false;
    expect(await post(await fresh())).toMatchObject({ status: 503, body: { error: "The faucet cannot reach Solana devnet right now." } });
    expect((await get()).status).toBe(503);
    expect(book.rows()).toEqual([]);
    // Both nodes were tried each time, and neither answered.
    expect(net.state.asked).toEqual({ configured: ["getGenesisHash", "getGenesisHash"], public: ["getGenesisHash", "getGenesisHash"] });
  });

  it("asks the public devnet RPC when the configured one's key is used up, and sends the whole drip there", async () => {
    const { faucet, net, post, get, fresh, book } = await world();
    const member = await fresh();
    net.state.primary = 429;
    const { status, body } = await post(member);
    expect([status, body.lamports, body.tokens, body.confirmed]).toEqual([200, 5_000_000, 100_000_000, true]);
    expect([net.lamports(member), await net.tokens(member)]).toEqual([5_000_000n, 100_000_000n]);
    // The configured RPC was asked once and turned it away; the public one was checked for devnet, then did everything.
    expect(net.state.asked).toEqual({ configured: ["getGenesisHash"], public: ["getGenesisHash", "getMultipleAccounts", "getLatestBlockhash", "sendTransaction", "getSignatureStatuses"] });
    expect(book.rows()).toMatchObject([{ wallet: member, settled: 1 }]);
    // The status route reads through it too.
    expect(await get()).toMatchObject({ status: 200, body: { address: faucet, dripsToday: 1 } });

    // A key refused outright (401, 403) is the same case.
    for (const refusal of [401, 403]) {
      forget();
      const again = await world();
      again.net.state.primary = refusal;
      expect((await again.post(await again.fresh())).status).toBe(200);
      expect(again.net.state.asked.public).toContain("sendTransaction");
    }
  });

  it("uses a public RPC for nothing until it has said it is devnet", async () => {
    const { net, post, get, fresh, book } = await world();
    net.state.primary = 429;
    net.state.publicGenesis = MAINNET_GENESIS;
    for (let i = 0; i < 2; i++) expect(await post(await fresh())).toMatchObject({ status: 503, body: { error: "The faucet only works on Solana devnet." } });
    expect((await get()).status).toBe(503);
    // It was asked which cluster it is, once, and nothing else.
    expect(net.state.asked.public).toEqual(["getGenesisHash"]);
    expect([net.state.sent, book.rows()]).toEqual([[], []]);
  });

  it("keeps a refusal from the cluster as the answer: a transaction that fails the preflight is not sent elsewhere", async () => {
    const { net, post, fresh, book } = await world();
    net.state.fail = "preflight";
    expect((await post(await fresh())).status).toBe(502);
    expect(net.state.asked.public).toEqual([]);
    expect(book.rows()).toEqual([]);
  });
});

describe("the faucet's status and its switch", () => {
  it("reports its address, balances and today's count, for 15 seconds at a time", async () => {
    const { faucet, clock, net, get, post, fresh } = await world();
    const first = await get();
    expect(first).toEqual({ status: 200, cache: "public, max-age=15", body: { address: faucet, lamports: 200_000_000, tokens: 10_000_000_000, dripsToday: 0, dailyCap: 10 } });
    const calls = net.state.calls.length;
    await net.hold(faucet, 150_000_000n, 9_000_000_000n);
    clock.now += 14;
    expect((await get()).body).toEqual(first.body);
    expect(net.state.calls.length).toBe(calls);
    clock.now += 1;
    expect((await get()).body).toMatchObject({ lamports: 150_000_000, tokens: 9_000_000_000 });
    // A drip shows at once.
    expect((await post(await fresh())).status).toBe(200);
    expect((await get()).body).toMatchObject({ lamports: Number(150_000_000n - 5_000_000n - RENT - FEE), tokens: 8_900_000_000, dripsToday: 1 });
  });

  it("is not open until its key, its RPC and its ledger are all there, and the other routes do not mind", async () => {
    for (const missing of [{ FAUCET_KEYPAIR_JSON: undefined }, { HELIUS_RPC_URL: undefined }, { FAUCET_LEDGER: undefined }, { FAUCET_KEYPAIR_JSON: "[1,2,3]" }, { PRACTICE_MINT: "" }] as Partial<Env>[]) {
      const { net, post, get, fresh } = await world(missing);
      const member = await fresh();
      expect(await post(member)).toMatchObject({ status: 503, body: { error: NOT_OPEN } });
      expect(await get()).toMatchObject({ status: 503, body: { error: "The faucet is not open yet." }, cache: "no-store" });
      expect(net.state.calls).toEqual([]);
      expect((await get("/healthz")).body).toEqual({ ok: true });
      expect((await get(`/v1/nonce?wallet=${member}`)).status).toBe(200);
    }
    const bare = await world({ FAUCET_KEYPAIR_JSON: undefined, HELIUS_RPC_URL: undefined, FAUCET_LEDGER: undefined, FAUCET_LIMIT: undefined, PRACTICE_MINT: undefined });
    expect((await bare.post(await bare.fresh())).status).toBe(503);
    expect((await bare.get("/healthz")).status).toBe(200);
  });
});
