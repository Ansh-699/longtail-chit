// scripts/verify-journey.mjs, run as CI runs it, against JSON-RPC served on
// this machine. First the answers Solana devnet and the rollup gave for a
// real hosted table (fixtures/journey-devnet.json, recorded 14 December
// 2026). Then a journey of the same shape (faucet, join, a bid committed and
// revealed in the rollup, one payout, return) written by hand, so that each
// case can break one thing the script must notice.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { fixture } from "./helpers.ts";

const script = fileURLToPath(new URL("../../../scripts/verify-journey.mjs", import.meta.url));
const { extra } = JSON.parse(readFileSync(new URL("../../app.json", import.meta.url), "utf8")).expo;
const [PROGRAM, MINT, FAUCET] = [extra.programId, extra.practiceMint, extra.faucetAddress] as string[];
const [WALLET, TABLE, HOST, SESSION] = [fixture.inputs.organiser, fixture.pdas.circle, fixture.inputs.member1, fixture.inputs.sessionKey] as string[];
const [WALLET_TOKENS, FAUCET_TOKENS, VAULT] = [fixture.pdas.receipt, fixture.pdas.record, fixture.pdas.sponsor] as string[];
const SYSTEM = "11111111111111111111111111111111";

interface Tx {
  transaction: { message: { accountKeys: string[]; header: { numRequiredSignatures: number } } };
  meta: { err: unknown; fee: number; preBalances: number[]; postBalances: number[]; preTokenBalances: unknown[]; postTokenBalances: unknown[] };
}
type Lamports = Record<string, [number, number]>;
type Tokens = Record<string, [owner: string, before: number | null, after: number | null]>;

/** A transaction as `getTransaction` answers it: its accounts with their lamports before and after, and token accounts with their atoms. */
function tx(lamports: Lamports, tokens: Tokens = {}, fee = 5_000): Tx {
  const accountKeys = Object.keys(lamports);
  const held = (at: 1 | 2) =>
    Object.entries(tokens).flatMap(([account, row]) => (row[at] === null ? [] : [{ accountIndex: accountKeys.indexOf(account), mint: MINT, owner: row[0], uiTokenAmount: { amount: String(row[at]), decimals: 6 } }]));
  return {
    transaction: { message: { accountKeys, header: { numRequiredSignatures: 1 } } },
    meta: { err: null, fee, preBalances: accountKeys.map((key) => lamports[key][0]), postBalances: accountKeys.map((key) => lamports[key][1]), preTokenBalances: held(1), postTokenBalances: held(2) },
  };
}

const [TOKEN_RENT, RECEIPT_RENT, SESSION_RENT] = [2_039_280, 1_670_000, 1_200_000];
const [GIVEN, PAID_IN, RECEIVED] = [100_000_000, 38_008_349, 39_500_000];
const JOINED = 5_000_000 - RECEIPT_RENT - SESSION_RENT - 5_000;
/** The wallet's lamports before it returns them: the rents come back in the same transaction, the fee goes. */
const SWEPT = JOINED + RECEIPT_RENT + SESSION_RENT + TOKEN_RENT - 5_000;

/** The journey as the app lists it, and the chain that agrees with it. */
function world() {
  const l1: Record<string, Tx> = {
    drip: tx({ [FAUCET]: [900_000_000, 900_000_000 - 5_000_000 - TOKEN_RENT - 5_000], [WALLET]: [0, 5_000_000], [WALLET_TOKENS]: [0, TOKEN_RENT], [FAUCET_TOKENS]: [TOKEN_RENT, TOKEN_RENT], [SYSTEM]: [1, 1] }, { [FAUCET_TOKENS]: [FAUCET, 1_000_000_000_000, 1_000_000_000_000 - GIVEN], [WALLET_TOKENS]: [WALLET, null, GIVEN] }),
    join: tx({ [WALLET]: [5_000_000, JOINED], [TABLE]: [9, 9], [WALLET_TOKENS]: [TOKEN_RENT, TOKEN_RENT], [VAULT]: [TOKEN_RENT, TOKEN_RENT], [PROGRAM]: [1, 1] }, { [WALLET_TOKENS]: [WALLET, GIVEN, GIVEN - PAID_IN], [VAULT]: [TABLE, 0, PAID_IN] }),
    // chitd pays: the service key signs, the circle's vault pays the wallet's own token account.
    pay: tx({ [HOST]: [70_000_000, 69_995_000], [TABLE]: [9, 9], [WALLET_TOKENS]: [TOKEN_RENT, TOKEN_RENT], [VAULT]: [TOKEN_RENT, TOKEN_RENT], [PROGRAM]: [1, 1] }, { [WALLET_TOKENS]: [WALLET, GIVEN - PAID_IN, GIVEN - PAID_IN + RECEIVED], [VAULT]: [TABLE, 114_000_000, 114_000_000 - RECEIVED] }),
    back: tx(
      { [WALLET]: [JOINED, 0], [FAUCET]: [892_955_720, 892_955_720 + SWEPT], [WALLET_TOKENS]: [TOKEN_RENT, 0], [FAUCET_TOKENS]: [TOKEN_RENT, TOKEN_RENT], [PROGRAM]: [1, 1] },
      { [WALLET_TOKENS]: [WALLET, GIVEN - PAID_IN + RECEIVED, null], [FAUCET_TOKENS]: [FAUCET, 999_999_900_000_000, 999_999_900_000_000 + GIVEN - PAID_IN + RECEIVED] },
    ),
  };
  const rollup: Record<string, Tx> = {
    commit: tx({ [SESSION]: [0, 0], [TABLE]: [9, 9], [PROGRAM]: [1, 1] }, {}, 0),
    reveal: tx({ [SESSION]: [0, 0], [TABLE]: [9, 9], [PROGRAM]: [1, 1] }, {}, 0),
  };
  const journey = {
    package: "in.ansht.chit.devnet",
    wallet: WALLET,
    table: TABLE,
    bots: [],
    summary: "You paid 38.008349 and received 39.5 test tokens",
    signatures: [
      { label: "Reveal the bid", layer: "rollup", signature: "reveal" },
      { label: "Commit the bid", layer: "rollup", signature: "commit" },
      { label: "Join the circle", layer: "l1", signature: "join" },
      { label: "Return test funds", layer: "l1", signature: "back" },
      { label: "Faucet: devnet SOL and test tokens", layer: "l1", signature: "drip" },
    ],
  };
  return { l1, rollup, journey, balance: 0, tokenAccount: null as unknown };
}
type World = ReturnType<typeof world>;

/** What a layer answers a method asked about `key` (a signature or an account); `undefined` for a method it does not have. */
type Answer = (layer: "l1" | "rollup", method: string, key: string) => unknown;
/** The hand-written chain as JSON-RPC. */
const serve =
  (chain: World): Answer =>
  (at, method, key) => {
    const layer = chain[at];
    const named = () => Object.entries(layer).filter(([, row]) => row.transaction.message.accountKeys.includes(key)).map(([signature]) => ({ signature }));
    return method === "getTransaction" ? (layer[key] ?? null) : method === "getSignaturesForAddress" ? named() : method === "getBalance" ? { value: chain.balance } : method === "getAccountInfo" ? { value: chain.tokenAccount } : undefined;
  };

let server: Server;
let answer: Answer;
beforeAll(async () => {
  // One JSON-RPC endpoint per layer.
  server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const { method, params } = JSON.parse(body) as { method: string; params: [string, ...unknown[]] };
      const result = answer(request.url === "/rollup" ? "rollup" : "l1", method, params[0]);
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(result === undefined ? { jsonrpc: "2.0", id: 1, error: { code: -32601, message: `no ${method} here` } } : { jsonrpc: "2.0", id: 1, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

/** `node scripts/verify-journey.mjs <journey> --l1 <here> --rollup <here>`: its exit code and what it printed. */
function verify(made: World | { journey: unknown }, answers: Answer = serve(made as World)): Promise<{ code: number; lines: string[] }> {
  answer = answers;
  const file = join(mkdtempSync(join(tmpdir(), "chit-journey-")), "journey.json");
  writeFileSync(file, JSON.stringify(made.journey));
  const here = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return new Promise((resolve) =>
    execFile(process.execPath, [script, file, "--l1", `${here}/l1`, "--rollup", `${here}/rollup`], (error, stdout, stderr) =>
      resolve({ code: error ? Number(error.code) : 0, lines: `${stdout}${stderr}`.trim().split("\n") }),
    ),
  );
}
const failed = (lines: string[]) => lines.filter((line) => line.startsWith("CHECK FAILED")).map((line) => line.replace(/ \(.*$/, ""));

describe("verify-journey", () => {
  it("passes the hosted table recorded from devnet, and fails it when one recorded answer says otherwise", async () => {
    interface Recorded {
      journey: { summary: string };
      asked: { layer: "l1" | "rollup"; method: string; key: string; result: any }[];
    }
    const recorded = JSON.parse(readFileSync(new URL("./fixtures/journey-devnet.json", import.meta.url), "utf8")) as Recorded;
    const replay =
      (rows: Recorded["asked"]): Answer =>
      (layer, method, key) =>
        rows.find((row) => row.layer === layer && row.method === method && row.key === key)?.result;
    const { code, lines } = await verify(recorded, replay(recorded.asked));
    expect(failed(lines)).toEqual([]);
    expect([code, lines.at(-1)]).toEqual([0, "done: 25 checks"]);
    expect(lines).toContain(`CHECK OK: the app's "received 39.178666" is what the circle paid the wallet (39178666 atoms on chain)`);
    expect(lines).toContain("CHECK OK: the faucet has back everything it gave, and what the wallet started with, less the transaction fees (faucet -15000 lamports, wallet started with 0, fees 15000)");
    // The same answers, but the wallet still holds a lamport.
    const kept = structuredClone(recorded.asked);
    kept.find((row) => row.method === "getBalance")!.result.value = 1;
    const short = await verify(recorded, replay(kept));
    expect([short.code, failed(short.lines)]).toEqual([1, ["CHECK FAILED: the wallet ends with 0 lamports and no test-token account"]]);
    // The app showing a different sentence than the chain supports.
    const said = await verify({ journey: { ...recorded.journey, summary: "You paid 38.008448 and received 39.2 test tokens" } }, replay(recorded.asked));
    expect(failed(said.lines)).toEqual([`CHECK FAILED: the app's "received 39.2" is what the circle paid the wallet`]);
  });

  it("passes a journey the chain agrees with, check by check", async () => {
    const { code, lines } = await verify(world());
    expect(failed(lines)).toEqual([]);
    expect(lines.at(-1)).toBe("done: 21 checks");
    expect(code).toBe(0);
    expect(lines).toContain(`CHECK OK: the app's "You paid 38.008349" is what left the wallet at the join (${PAID_IN} atoms on chain)`);
    expect(lines).toContain(`CHECK OK: the app's "received 39.5" is what the circle paid the wallet (${RECEIVED} atoms on chain)`);
    expect(lines).toContain("CHECK OK: the faucet has back everything it gave, and what the wallet started with, less the transaction fees (faucet -15000 lamports, wallet started with 0, fees 15000)");
  });

  it("fails on a listed transaction that failed, and on one its layer does not know", async () => {
    const broke = world();
    broke.rollup.reveal.meta.err = { InstructionError: [0, { Custom: 6012 }] };
    expect(failed((await verify(broke)).lines)).toEqual(["CHECK FAILED: Reveal the bid: confirmed without an error on the MagicBlock rollup"]);
    // A rollup signature that only Solana knows is not confirmed on its layer.
    const moved = world();
    moved.l1.commit = moved.rollup.commit;
    delete moved.rollup.commit;
    const { code, lines } = await verify(moved);
    expect(code).toBe(1);
    expect(failed(lines)).toEqual(["CHECK FAILED: Commit the bid: confirmed without an error on the MagicBlock rollup"]);
  });

  it("fails when the join is not the wallet's own or not at the table", async () => {
    const other = world();
    other.l1.join.transaction.message.accountKeys[1] = VAULT;
    expect(failed((await verify(other)).lines)).toContain("CHECK FAILED: the join names the table");
    const paid = world();
    const keys = paid.l1.join.transaction.message.accountKeys;
    [keys[0], keys[4]] = [keys[4], keys[0]];
    expect(failed((await verify(paid)).lines)).toContain("CHECK FAILED: the join was paid for and signed by the wallet alone");
  });

  it("fails when what the app showed is not what the chain moved", async () => {
    const said = world();
    said.journey.summary = "You paid 38.008349 and received 40 test tokens";
    expect(failed((await verify(said)).lines)).toEqual([`CHECK FAILED: the app's "received 40" is what the circle paid the wallet`]);
    const less = world();
    less.journey.summary = "You paid 38 and received 39.5 test tokens";
    expect(failed((await verify(less)).lines)).toEqual([`CHECK FAILED: the app's "You paid 38" is what left the wallet at the join`]);
  });

  it("fails when anything is left behind: tokens somewhere else, lamports in the wallet, a faucet short of more than fees", async () => {
    const stray = world();
    // A transfer out of the wallet's token account that is neither the join nor the return.
    stray.l1.other = tx({ [WALLET]: [1, 1], [WALLET_TOKENS]: [TOKEN_RENT, TOKEN_RENT] }, { [WALLET_TOKENS]: [WALLET, 50, 40] });
    expect(failed((await verify(stray)).lines)).toContain("CHECK FAILED: test tokens moved only at the faucet, the join, the circle's payouts and the return");
    const kept = world();
    kept.balance = 890_880;
    expect(failed((await verify(kept)).lines)).toEqual(["CHECK FAILED: the wallet ends with 0 lamports and no test-token account"]);
    const short = world();
    short.l1.back.meta.postBalances[1] -= 1;
    expect(failed((await verify(short)).lines)).toEqual(["CHECK FAILED: the faucet has back everything it gave, and what the wallet started with, less the transaction fees"]);
    // A join that failed once before it landed cost a second fee, which the faucet is then short of too.
    const twice = world();
    twice.l1.failed = tx({ [WALLET]: [5_000_000, 4_995_000], [TABLE]: [9, 9], [PROGRAM]: [1, 1] });
    twice.l1.failed.meta.err = { InstructionError: [0, { Custom: 1 }] };
    twice.l1.back.meta.postBalances[1] -= 5_000;
    expect(failed((await verify(twice)).lines)).toEqual([]);
  });

  it("refuses a journey that does not say what it did, before reading anything", async () => {
    const empty = world();
    empty.journey.signatures = empty.journey.signatures.filter((row) => row.label !== "Return test funds");
    const { code, lines } = await verify(empty);
    expect(code).toBe(1);
    expect(failed(lines)).toEqual(["CHECK FAILED: the journey names a wallet, a table, the finished circle's summary and one faucet, join and return transaction"]);
    expect(lines.at(-1)).toBe("1 of 1 checks failed");
  });
});
