// The repository's scripts in their dry runs: each builds every
// instruction it would send, prints it, and sends nothing. The network is
// never touched (no --send).
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { address, generateKeyPairSigner, getAddressDecoder, getAddressEncoder, getBase58Decoder, getCompiledTransactionMessageDecoder, getPublicKeyFromAddress, getTransactionDecoder, verifySignature, type Address } from "@solana/kit";
import { DELEGATION_PROGRAM_ID, TOKEN_PROGRAM_ID } from "rollup-kit-web";
import { afterEach, describe, expect, it } from "vitest";

import * as chit from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
// The scripts read these as defaults; a test run must not inherit them. The
// endpoints are a local port nothing listens on, so a dry run that reads
// the network fails here whether or not a validator runs on this machine.
const nowhere = "http://127.0.0.1:9";
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !["L1_RPC_URL", "ER_RPC_URL", "VALIDATOR", "CHIT_PROGRAM_ID", "KEYPAIR", "TEE_RPC_URL", "TEE_LOGIN", "USDC_MINT", "PRACTICE_MINT"].includes(name))),
  L1_RPC_URL: nowhere,
  ER_RPC_URL: nowhere,
};
const run = async (script: string, ...args: string[]) => {
  try {
    const { stdout } = await promisify(execFile)("node", [`scripts/${script}`, ...args], { cwd: root, env: { ...env, CHIT_E2E_POLL_MS: "25" } });
    return { code: 0, out: stdout };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, out: `${failed.stdout}${failed.stderr}` };
  }
};
const steps = (out: string) => out.split("\n").filter((line) => line.startsWith("[dry-run]"));

describe("local-e2e.mjs", () => {
  it("walks a sealed circle from fresh wallets to a closed circle", async () => {
    const { code, out } = await run("local-e2e.mjs");
    expect(code).toBe(0);
    const labels = steps(out).join("\n");
    for (const step of [
      "init_config by a wallet that is not the upgrade authority",
      "check: init_config is refused from anyone but the upgrade authority (Unauthorized)",
      "init_config by the upgrade authority (delegates the sponsor)",
      "top up the sponsor",
      "init_ref",
      "create_circle",
      "with a session key",
      "L1 start (asks the VRF program for the draw, on Solana)",
      "activate",
      "L1 start again on Solana, once delegated",
      "ER start in the rollup",
      "check: no randomness can be asked for once the circle is delegated",
      "top up the circle (the delegated fee payer)",
      'a stranger funds the old ["ref"] address on Solana',
      "check: init_ref at an address someone funded is refused (AddressTaken)",
      "init_ref at a fresh nonce (Ref, an ephemeral account the sponsor pays for)",
      "a stranger funds the old bids address on Solana",
      "a stranger funds the old permission address on Solana",
      "check: seal at an address someone funded is refused (AddressTaken) and makes nothing",
      "seal at a fresh nonce (Live, the book of bids, and the book's private permission with no members)",
      "check: the circle keeps the nonce seal was sent with",
      "check: the old addresses the stranger funded hold its lamports and nothing else",
      "check: the book of bids is an ephemeral account: in the rollup only",
      "place_bid 3001 bps",
      "check: a bid above the maximum discount is refused (BidTooHigh)",
      "request_withdrawal 5 USDC (commit with the pay action)",
      "pay by hand (the retry of the action; anyone may send it)",
      "freeze C's token account (the mint's freeze authority)",
      "request_withdrawal 1 USDC by C (its pay action meets a frozen account)",
      "check: a failed pay action pays nothing, marks nothing paid and leaves the vault as it was",
      "check: the commit carrying the failed action still reached mainnet",
      "pay C by hand (the retry; anyone may send it)",
      "check: the retry paid C its 1 USDC",
      "check: a second retry pays nothing more",
      "finish (commit and undelegate the circle)",
      "record seat 2",
      "close_circle",
      "check: no USDC was made or lost",
    ]) {
      expect(labels).toContain(step);
    }
    // Three rounds, each opened from a fresh reference value.
    expect(steps(out).filter((line) => line.includes("post_ref")).length).toBe(3);
    expect(out).toContain("Dry run complete: nothing was sent.");
  });

  it("commits and reveals in a commit and reveal circle, and leaves ticking to a crank when asked", async () => {
    const { code, out } = await run("local-e2e.mjs", "--sealing", "commit-reveal", "--crank", "hydra");
    expect(code).toBe(0);
    const labels = steps(out).join("\n");
    expect(labels).toContain("a stranger funds the crank's old address on Solana");
    expect(labels).toContain("check: schedule at an address someone funded is refused (AddressTaken)");
    expect(labels).toContain("schedule at a fresh nonce (the Hydra crank that ticks)");
    expect(labels).toContain("reveal_bid seat 2");
    expect(labels).toContain("check: a reveal above the maximum discount is refused (BidTooHigh)");
    expect(labels).not.toContain("permission");
    expect(labels).not.toContain("ER tick");
  });

  it("refuses an endpoint that is not on this machine", async () => {
    for (const args of [["--l1", "devnet"], ["--er", "https://devnet-as.magicblock.app"], ["--door", "http://10.0.0.1:6699"]]) {
      const { code, out } = await run("local-e2e.mjs", ...args);
      expect(code).not.toBe(0);
      expect(out).toContain("only runs against this machine");
      expect(steps(out)).toEqual([]);
    }
    const unknown = await run("local-e2e.mjs", "--sealing", "open");
    expect(unknown.code).not.toBe(0);
  });
});

describe("deploy.mjs", () => {
  it("tops up the sponsor in rollup mode, after a local rent pool", async () => {
    const { code, out } = await run("deploy.mjs", "--validator", "mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev", "--l1", "localnet", "--er", "er-local");
    expect(code).toBe(0);
    const labels = steps(out);
    const at = (text: string) => labels.findIndex((line) => line.includes(text));
    expect(at("init_config")).toBe(0);
    expect(at("fund the ephemeral SPL rent pool")).toBe(1);
    expect(at("top up the sponsor")).toBe(2);
    expect(at("init_ref")).toBeGreaterThan(2);
  });

  it("sends no top-up in local mode", async () => {
    const { code, out } = await run("deploy.mjs");
    expect(code).toBe(0);
    expect(out).not.toContain("top up");
    expect(steps(out).map((line) => line.replace("[dry-run] ", ""))).toEqual(["init_config", "init_ref"]);
  });
});

describe("devnet-fund.mjs", () => {
  const service = "Gch4is93GQ1RDPSFdRuVPPbXHjYcjXEipVdJd98Ch7by";
  const bots = ["mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev", "MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57"];
  const faucet = "5pzSLNshtAK6AgMnvZv4Kvic8ZXHvVVPV4DmRKiikLzC";
  const recipients = ["--service", service, "--bots", bots.join(","), "--faucet", faucet];

  it("tops up the service key, two bots and the faucet to their targets, reading and sending nothing", async () => {
    const { code, out } = await run("devnet-fund.mjs", ...recipients, "--keypair", "/nonexistent");
    expect(code).toBe(0);
    expect(steps(out)).toEqual([
      `[dry-run] top up the service key ${service}: 0.45 SOL`,
      `[dry-run] top up bot 1 ${bots[0]}: 0.02 SOL, 2000 practice tokens into a new token account`,
      `[dry-run] top up bot 2 ${bots[1]}: 0.02 SOL, 2000 practice tokens into a new token account`,
      `[dry-run] top up the faucet ${faucet}: 0.2 SOL, 1000000 practice tokens into a new token account`,
    ]);
    // The service key gets SOL only: one System transfer. A bot and the faucet
    // get a transfer, an idempotent token account and a MintTo of whole tokens (six decimals).
    const data = out.split("\n").filter((line) => line.startsWith("  program ")).map((line) => line.split("data ")[1]);
    expect(data).toEqual([
      "020000008074d21a00000000",
      ...["0094357700000000", "0094357700000000"].flatMap((atoms) => ["02000000002d310100000000", "01", `07${atoms}`]),
      "0200000000c2eb0b00000000", "01", "070010a5d4e8000000",
    ]);
    expect(out).toContain("Balances are not read in a dry run");
    // 0.45 + 2 × 0.02 + 0.20, three token accounts and four fees.
    expect(out).toContain("Total SOL a run would spend: 0.69613784 SOL (transfers 0.69 SOL, token account rent 0.00611784 SOL, fees 0.00002 SOL)");
    expect(out).toContain("Dry run complete: nothing was sent.");
  });

  it("takes other SOL targets, and skips a transfer whose target is zero", async () => {
    const { code, out } = await run("devnet-fund.mjs", ...recipients, "--service-sol", "0.3", "--bot-sol", "0", "--faucet-sol", "0.125");
    expect(code).toBe(0);
    expect(steps(out)).toEqual([
      `[dry-run] top up the service key ${service}: 0.3 SOL`,
      `[dry-run] top up bot 1 ${bots[0]}: 2000 practice tokens into a new token account`,
      `[dry-run] top up bot 2 ${bots[1]}: 2000 practice tokens into a new token account`,
      `[dry-run] top up the faucet ${faucet}: 0.125 SOL, 1000000 practice tokens into a new token account`,
    ]);
    expect(out).toContain("(transfers 0.425 SOL,");
  });

  it("runs with no argument at all, on placeholders", async () => {
    const { code, out } = await run("devnet-fund.mjs");
    expect(code).toBe(0);
    for (const flag of ["--practice", "--service", "--bots", "--faucet"]) expect(out).toContain(`(no ${flag} given: using a placeholder address in this dry run)`);
    expect(steps(out)).toHaveLength(4);
  });

  it("refuses a malformed address or amount before building transactions", async () => {
    for (const [args, message] of [
      [["--service", "nope"], "--service must be a base58 address"],
      [["--bots", `${bots[0]},nope`], "--bots must be a base58 address"],
      [["--faucet", "0x00"], "--faucet must be a base58 address"],
      [["--practice", "nope"], "--practice must be a base58 address"],
      [["--service-sol", "45"], "--service-sol must be a number of SOL from 0 to 1"],
      [["--bot-sol", "1.5"], "--bot-sol must be a number of SOL from 0 to 1"],
      [["--faucet-sol", "0.1234567891"], "--faucet-sol must be a number of SOL from 0 to 1"],
    ] as const) {
      const { code, out } = await run("devnet-fund.mjs", ...args);
      expect(code).not.toBe(0);
      expect(out).toContain(message);
      expect(steps(out)).toEqual([]);
    }
  }, 15_000);
});

describe("devnet rehearsal", () => {
  it("initialises only Ref when the reporter has a separate key", async () => {
    const { code, out } = await run("deploy.mjs", "--ref-only", "--validator", "mAGicPQYBMvcYveUZA5F5UNNwyHvfYh5xkLS2Fr1mev");
    expect(code).toBe(0);
    expect(steps(out)).toEqual(["[dry-run] init_ref"]);
  });

  it("funds fresh seats, runs Hydra, retries the failed action, and reconciles all balances", async () => {
    const { code, out } = await run("devnet-e2e.mjs", "--journey", "rehearsal", "--keypair", "/nonexistent");
    expect(code).toBe(0);
    const plan = steps(out);
    expect(plan.filter((step) => step.includes("join and deposit"))).toHaveLength(3);
    expect(plan.filter((step) => step.includes(": reveal"))).toHaveLength(3);
    for (const name of ["all deposits and stakes", "schedule (the crank", "freeze the fresh", "withdrawal committed", "failed payment", "thaw the practice", "retries paid exactly once", "every practice atom", "circle and vault are closed"]) {
      expect(plan.join("\n")).toContain(name);
    }
    expect(out).toContain("Dry run complete: nothing was sent.");
  }, 20_000);

  it("checks bidder and outsider visibility separately in TEE mode", async () => {
    const { code, out } = await run("devnet-e2e.mjs", "--journey", "rehearsal", "--sealing", "tee", "--tee", nowhere);
    expect(code).toBe(0);
    const labels = steps(out).join("\n");
    for (const who of ["bidder", "outsider"]) {
      expect(labels).toContain(who + " reads the public circle");
      expect(labels).toContain(who + " cannot read the sealed book");
    }
    const bid = labels.indexOf("sealed bid by seat 1");
    for (const who of ["bidder", "outsider"]) {
      const before = labels.indexOf(who + " cannot read the sealed book before bidding");
      expect(before).toBeGreaterThan(0);
      expect(before).toBeLessThan(bid);
      expect(labels.indexOf(who + " cannot read the sealed book after bidding")).toBeGreaterThan(bid);
    }
    expect(labels).toContain("the outsider cannot read the bid instructions");
    expect(labels).toContain("permissionless tick by an outsider");
    expect(labels).not.toContain(": reveal");
    expect(out).toContain("Dry run complete: nothing was sent.");
  }, 20_000);

  it("reports a hidden TEE permission separately and rejects inconsistent or malformed reads", async () => {
    const { stdout } = await promisify(execFile)("node", ["--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { checkPermission } from "./scripts/private-book.mjs";
      import { accountBytes, chit } from "./scripts/lib.mjs";
      const o = { send: true };
      const book = "11111111111111111111111111111111";
      const permission = { owner: chit.PERMISSION_PROGRAM_ID, data: new Uint8Array(68) };
      permission.data[34] = 1;
      checkPermission(o, book, null, null);
      checkPermission(o, book, permission, permission);
      assert.throws(() => checkPermission(o, book, permission, null), /CHECK FAILED/);
      permission.data[34] = 0;
      assert.throws(() => checkPermission(o, book, permission, permission), /CHECK FAILED/);
      const missing = (value) => ({ getAccountInfo: () => ({ send: async () => ({ value }) }) });
      assert.equal(await accountBytes(missing(null), book), null);
      await assert.rejects(accountBytes(missing(undefined), book), /Malformed/);
    `], { cwd: root, env });
    expect(stdout).toContain("Its member count cannot be inspected.");
    expect(stdout).toContain("CHECK OK");
  });

  it("refuses unsupported seat counts before building transactions", async () => {
    for (const value of ["2", "3.5", "33"]) {
      const { code, out } = await run("devnet-e2e.mjs", "--journey", "rehearsal", "--seats", value);
      expect(code).not.toBe(0);
      expect(out).toContain("--seats must be 3 to 32");
      expect(steps(out)).toEqual([]);
    }
  }, 15_000);
});

describe("devnet journeys, as plans", () => {
  it("plans the hosted table by default: faucet, one join, three rounds with the session key, everything returned", async () => {
    const { code, out } = await run("devnet-e2e.mjs");
    expect(code).toBe(0);
    const plan = steps(out).map((line) => line.replace("[dry-run] ", ""));
    const at = (text: string) => plan.findIndex((line) => line.includes(text));
    const order = [
      "check: this is Solana devnet (genesis hash)",
      "check: the config names the rollup's validator",
      "check: chitd answers /healthz and /status, and runs two bots",
      "check: status.host.table is a forming table organised by status.host.key, on the hosted terms",
      "table terms: 3 seats, 120-second rounds open for 120 s, reveals in the last 30 s, 10000000 atoms a round, 5000000 staked",
      "check: a new member keypair holds 0 lamports",
      "/v1/faucet for the member",
      "check: 5000000 lamports and 100000000 test-token atoms arrived",
      "join with the app's code: stake 5000000, deposit 33000000 (every round, and a tenth more), a 24-hour session key",
      "Solana devnet, signed by the wallet: Join the circle",
      "wait: three seats are taken",
      "check: the two other seats are the service's bots",
      "wait: the VRF drew the order",
      "wait: round 1 is open",
      "wait: round 3 settled",
      "wait: the circle is closed and back on Solana",
      "check: the vault holds 0",
      "check: the three wallets' token changes sum to 0",
      "check: the wallet won exactly once",
      "check: the wallet's token change is what it was paid less its stake and deposit",
      "check: a test-token circle wrote no repayment record",
      "Solana devnet, signed by the wallet: Return test funds",
      "check: the wallet holds 0 lamports",
      "with --wait-close, wait: chitd closed the table",
    ].map(at);
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Three rounds, each a commit and a reveal signed by the session key alone; the wallet signs twice in all.
    expect(plan.filter((line) => line === "MagicBlock rollup, signed by the session key: Commit the bid")).toHaveLength(3);
    expect(plan.filter((line) => line === "MagicBlock rollup, signed by the session key: Reveal the bid")).toHaveLength(3);
    expect(plan.filter((line) => line.includes("signed by the wallet"))).toHaveLength(2);
    // What the wallet signs: join, deposit of 33 tokens, open_session; then close_receipt, close_session, token transfer, close, system transfer.
    const data = out.split("\n").filter((line) => line.startsWith("  program ")).map((line) => line.split("data ")[1]);
    expect(data.slice(0, 2)).toEqual(["04", "0a00408af70100000000"]);
    expect(data[2].slice(0, 2)).toBe("0b");
    expect(data.slice(-5)).toEqual(["1c", "0c", "0300e1f50500000000", "09", "020000000000000000000000"]);
    // A bid of 1000 bps, revealed as it was committed.
    expect(data.filter((hex) => hex.startsWith("1300e803"))).toHaveLength(3);
    expect(out).toContain("Dry run complete: nothing was sent.");
  }, 20_000);

  it("plans a table the member hosts: created, started, activated, paid and closed by its organiser", async () => {
    const { code, out } = await run("devnet-e2e.mjs", "--journey", "own");
    expect(code).toBe(0);
    const plan = steps(out).map((line) => line.replace("[dry-run] ", ""));
    const signed = plan.filter((line) => line.includes(", signed by "));
    expect(signed.filter((line) => !line.includes("the session key"))).toEqual([
      "Solana devnet, signed by the funder: fund the organiser",
      "Solana devnet, signed by the wallet: Create the circle",
      "Solana devnet, signed by the wallet: Draw the order",
      "Solana devnet, signed by the wallet: Start the circle",
      "Solana devnet, signed by the wallet: Pay every member (the wallet and the two bots)",
      "Solana devnet, signed by the wallet: Reclaim circle rent",
      "Solana devnet, signed by the wallet: Return test funds",
    ]);
    expect(signed.filter((line) => line.includes("the session key"))).toHaveLength(6);
    expect(plan.join("\n")).toContain("--keypair funds a generated organiser: 100000000 lamports and 100000000 test-token atoms");
    // Without a Worker the funder's own tokens go out and come back; with one the faucet's do, and only the SOL returns to the funder.
    expect(plan.join("\n")).toContain("send every test token to the funder and every lamport to the funder");
    const withWorker = await run("devnet-e2e.mjs", "--journey", "own", "--worker", "https://chit-api.example/secret-path");
    expect(withWorker.code).toBe(0);
    expect(withWorker.out).toContain("POST https://chit-api.example/v1/faucet for the organiser: test tokens");
    expect(withWorker.out).toContain("send every test token to the faucet and every lamport to the funder");
    expect(withWorker.out).not.toContain("secret-path");
    expect(out).toContain("Dry run complete: nothing was sent.");
  }, 20_000);

  it("refuses an unknown journey, and a --send that lacks what the journey needs, before anything is read", async () => {
    const unknown = await run("devnet-e2e.mjs", "--journey", "tour");
    expect(unknown.code).not.toBe(0);
    expect(unknown.out).toContain("--journey must be hosted, own or rehearsal");
    const id = "88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx";
    for (const [args, message] of [
      [["--send"], "--send needs the deployed program"],
      [["--send", "--program", id], "--send needs --service <url>"],
      [["--send", "--program", id, "--service", nowhere], "--send needs --worker <url>"],
      [["--journey", "own", "--send", "--program", id, "--service", nowhere], "--journey own --send needs --keypair <funder>"],
    ] as const) {
      const { code, out } = await run("devnet-e2e.mjs", ...args);
      expect(code).not.toBe(0);
      expect(out).toContain(message);
      expect(out).not.toContain("CHECK");
    }
  }, 30_000);
});

// ---- a fake devnet for the hosted journey -----------------------------------
//
// `--send` cannot run in a test against devnet, so the journey runs against
// this: one local HTTP server that is Solana's RPC, the rollup's RPC, chitd
// and the Worker. It keeps a ledger of accounts, checks the signature of
// every transaction it is sent, applies the instructions it knows (and
// refuses any other), and plays the service's part: two bots join after the
// member, the draw, delegation, three rounds, the commits, the finish and
// the payouts. Round 1 goes to a bot, round 2 to the member (so it does not
// bid in round 3), round 3 to the other bot.

const fixture = JSON.parse(readFileSync(new URL("../fixtures/chit.json", import.meta.url), "utf8"));
const SYSTEM = "11111111111111111111111111111111";
const GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const CLOCK = "SysvarC1ock11111111111111111111111111111111";
const { Circle: CIRCLE, Seat: SEAT, Receipt: RECEIPT, Config: CONFIG, Ref: REF, Live: LIVE } = chit.LAYOUTS;
/** Devnet's rents, which are not mainnet's: the journey must read them, never assume them. */
const RENT = { receipt: 618_000n, session: 597_400n, token: 754_475n, wallet: 329_600n };
const FEE = 5_000n;
const [STAKE, DUE, DEPOSIT] = [5_000_000n, 10_000_000n, 33_000_000n];

interface Held {
  owner: string;
  lamports: bigint;
  data: Uint8Array;
}
const keyBytes = (key: string) => getAddressEncoder().encode(address(key));
const keyAt = (data: Uint8Array, at: number) => getAddressDecoder().decode(data.slice(at, at + 32));
const dv = (data: Uint8Array) => new DataView(data.buffer, data.byteOffset, data.byteLength);
const u64 = (data: Uint8Array, at: number) => dv(data).getBigUint64(at, true);
const setU64 = (data: Uint8Array, at: number, value: bigint) => dv(data).setBigUint64(at, value, true);
const sampleBytes = (name: string) => chit.fromHex(fixture.samples[name].hex);

interface FakeOptions {
  /** What `POST /v1/faucet` answers instead of sending. */
  faucetAnswer?: { status: number; body: unknown };
  /** The table is already drawn: nobody can join it. */
  started?: boolean;
  /** The reference price is old and the Worker has none: no contribution can be worked out. */
  noPrice?: boolean;
  /** The rollup refuses the reveal of this round. */
  refuseReveal?: number;
}

async function fakeDevnet(options: FakeOptions = {}) {
  // Its own program id: the fixture's is the placeholder no --send accepts.
  const [PROGRAM, host, bot1, bot2, faucet] = (await Promise.all(Array.from({ length: 5 }, () => generateKeyPairSigner()))).map((signer) => signer.address);
  const [validator, mint] = [address(fixture.inputs.validator), address(fixture.inputs.practiceMint)];
  const started = Math.floor(Date.now() / 1000);
  const id = BigInt(started - 50);
  const circle = await chit.circlePda(PROGRAM, host, id);
  const vault = await chit.vaultPda(PROGRAM, circle, mint);
  const sealNonce = new Uint8Array(8).fill(7);
  const ata = (owner: string) => chit.ataPda(address(owner), mint);
  const receiptOf = (wallet: string) => chit.receiptPda(PROGRAM, circle, address(wallet));

  const l1 = new Map<string, Held>();
  const er = new Map<string, Held>();
  const landed = new Map<string, { layer: "l1" | "rollup"; keys: string[]; pre: bigint[]; post: bigint[] }>();
  const requests: { path: string; method: string; headers: IncomingMessage["headers"]; body: string }[] = [];
  const sent: { layer: "l1" | "rollup"; payer: string; opcodes: number[] }[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (ms: number, act: () => unknown) => {
    const timer = setTimeout(() => (timers.delete(timer), void act()), ms);
    timers.add(timer);
  };
  let member: string | null = null;
  /** The wallet the faucet last sent to. */
  let dripped: string | null = null;
  let sessionKey: string | null = null;
  let table: string | null = circle;
  const recent: unknown[] = [];
  const commits = new Map<number, Uint8Array>();
  let sequence = 0;
  const nextSignature = () => getBase58Decoder().decode(new Uint8Array(64).fill(++sequence));

  // ---- the ledger ----
  const lamports = (key: string) => l1.get(key)?.lamports ?? 0n;
  function move(from: string, to: string, amount: bigint) {
    if (lamports(from) < amount) throw new Error("insufficient lamports");
    l1.get(from)!.lamports -= amount;
    const held = l1.get(to);
    if (held) held.lamports += amount;
    else l1.set(to, { owner: SYSTEM, lamports: amount, data: new Uint8Array(0) });
  }
  function close(key: string, to: string) {
    const held = l1.get(key);
    if (!held) throw new Error(`no account to close at ${key}`);
    l1.delete(key);
    l1.get(to)!.lamports += held.lamports;
  }
  function tokenAccount(owner: string, amount: bigint, at: string, payer?: string) {
    const data = new Uint8Array(165);
    data.set(keyBytes(mint), 0);
    data.set(keyBytes(owner), 32);
    setU64(data, 64, amount);
    data[108] = 1;
    if (payer) l1.get(payer)!.lamports -= RENT.token;
    l1.set(at, { owner: TOKEN_PROGRAM_ID, lamports: RENT.token, data });
  }
  const tokens = (account: string) => (l1.has(account) ? u64(l1.get(account)!.data, 64) : 0n);
  function moveTokens(from: string, to: string, amount: bigint) {
    if (!l1.has(to)) throw new Error("no token account to pay into");
    if (tokens(from) < amount) throw new Error("insufficient tokens");
    setU64(l1.get(from)!.data, 64, tokens(from) - amount);
    setU64(l1.get(to)!.data, 64, tokens(to) + amount);
  }

  // ---- the circle, as the program lays it out ----
  const seatAt = (index: number) => CIRCLE.fields.seat + index * SEAT.size;
  /** The circle where it runs: the rollup's copy while there is one. */
  const running = () => (er.get(circle) ?? l1.get(circle)!).data;
  function tableBytes() {
    const data = new Uint8Array(CIRCLE.size);
    data.set(sampleBytes("circle").slice(0, 10));
    const f = CIRCLE.fields;
    const view = dv(data);
    data[f.status] = options.started ? chit.STATUS.drawn : chit.STATUS.forming;
    data[f.mode] = chit.MODE.auction;
    data[f.sealing] = chit.SEALING.commitReveal;
    data[f.seats_max] = 3;
    data[f.last_winner] = chit.CONSTANTS.noSeat;
    data[f.flags] = chit.CONSTANTS.circleFlags.practice;
    view.setUint16(f.max_discount_bps, 3_000, true);
    view.setUint16(f.late_bps, 500, true);
    view.setUint16(f.holdback_bps, 2_000, true);
    view.setUint16(f.holdback_new_bps, 5_000, true);
    data[f.alt_index] = chit.CONSTANTS.noAlt;
    data.fill(chit.CONSTANTS.noSeat, f.order, f.order + 32);
    data.set(keyBytes(host), f.organiser);
    data.set(keyBytes(mint), f.mint);
    setU64(data, f.id, id);
    setU64(data, f.contribution_units, 10_000_000n);
    setU64(data, f.stake, STAKE);
    setU64(data, f.period, 120n);
    setU64(data, f.window, 120n);
    setU64(data, f.on_time, 60n);
    setU64(data, f.fill_deadline, id + 2_592_000n);
    return data;
  }
  /** `join` and `deposit` as the program does them: a seat, a receipt, tokens into the vault. */
  async function sit(wallet: string, payRent: boolean) {
    const data = l1.get(circle)!.data;
    const index = data[CIRCLE.fields.seats]++;
    const seat = seatAt(index);
    data.set(keyBytes(wallet), seat + SEAT.fields.member);
    setU64(data, seat + SEAT.fields.stake, STAKE);
    data[seat + SEAT.fields.status] = chit.SEAT_STATUS.active;
    const receipt = sampleBytes("receipt");
    receipt[RECEIPT.fields.kind] = chit.CONSTANTS.receiptKind.member;
    receipt[RECEIPT.fields.seat] = index;
    receipt.set(keyBytes(circle), RECEIPT.fields.circle);
    receipt.set(keyBytes(wallet), RECEIPT.fields.wallet);
    receipt.fill(0, RECEIPT.fields.deposited, RECEIPT.size);
    setU64(receipt, RECEIPT.fields.deposited, STAKE);
    if (payRent) l1.get(wallet)!.lamports -= RENT.receipt;
    l1.set(await receiptOf(wallet), { owner: PROGRAM, lamports: RENT.receipt, data: receipt });
    moveTokens(await ata(wallet), vault, STAKE);
  }
  async function deposit(wallet: string, amount: bigint) {
    const receipt = l1.get(await receiptOf(wallet))!.data;
    setU64(receipt, RECEIPT.fields.deposited, u64(receipt, RECEIPT.fields.deposited) + amount);
    moveTokens(await ata(wallet), vault, amount);
  }

  // ---- what the service does once a person has joined ----
  const memberSeat = 0;
  const winners = [
    { seat: 1, discountBps: 1_500 },
    { seat: memberSeat, discountBps: -1 },
    { seat: 2, discountBps: 0 },
  ];
  async function serve() {
    for (const bot of [bot1, bot2]) {
      await sit(bot, false);
      await deposit(bot, DEPOSIT);
    }
    table = null;
    later(40, () => {
      l1.get(circle)!.data[CIRCLE.fields.status] = chit.STATUS.drawn;
      later(40, () => {
        // activate: the circle is delegated; the rollup holds the copy that runs.
        const main = l1.get(circle)!;
        main.data[CIRCLE.fields.status] = chit.STATUS.active;
        main.data[CIRCLE.fields.rounds] = 3;
        setU64(main.data, CIRCLE.fields.start_at, BigInt(Math.floor(Date.now() / 1000)));
        main.owner = DELEGATION_PROGRAM_ID;
        er.set(circle, { owner: PROGRAM, lamports: main.lamports, data: main.data.slice() });
        later(40, async () => {
          // seal and credit.
          const data = running();
          data.set(sealNonce, CIRCLE.fields.seal_nonce);
          for (let index = 0; index < 3; index++) setU64(data, seatAt(index) + SEAT.fields.credited, STAKE + DEPOSIT);
          const live = sampleBytes("live");
          live[LIVE.fields.round] = 0;
          live.set(keyBytes(circle), LIVE.fields.circle);
          setU64(live, LIVE.fields.due, 0n);
          er.set(await chit.livePda(PROGRAM, circle, sealNonce), { owner: PROGRAM, lamports: 1n, data: live });
          later(40, () => open(1));
        });
      });
    });
  }
  async function open(round: number) {
    const data = running();
    data[CIRCLE.fields.round] = round;
    data[CIRCLE.fields.phase] = chit.PHASE.open;
    // Already in the last quarter of its window: the reveal window is open.
    setU64(data, CIRCLE.fields.round_open_at, BigInt(Math.floor(Date.now() / 1000) - 95));
    for (let index = 0; index < 3; index++) data[seatAt(index) + SEAT.fields.paid_round] = round;
    const live = er.get(await chit.livePda(PROGRAM, circle, sealNonce))!.data;
    live[LIVE.fields.round] = round;
    setU64(live, LIVE.fields.due, DUE);
    commits.clear();
    // A round the member cannot bid in settles by itself.
    if (data[seatAt(memberSeat) + SEAT.fields.won] !== 0) later(150, () => settle(round, 0));
  }
  function settle(round: number, revealed: number) {
    const data = running();
    const { seat, discountBps } = winners[round - 1];
    data[seatAt(seat) + SEAT.fields.won] = round;
    dv(data).setUint16(CIRCLE.fields.discounts + 2 * (round - 1), discountBps < 0 ? revealed : discountBps, true);
    data[CIRCLE.fields.last_winner] = seat;
    data[CIRCLE.fields.phase] = round === 3 ? chit.PHASE.done : chit.PHASE.settled;
    if (round < 3) data[CIRCLE.fields.round] = round + 1;
    // The settlement's commit reaches Solana a moment later.
    later(60, () => {
      l1.get(circle)!.data = running().slice();
      later(60, () => (round < 3 ? open(round + 1) : finish()));
    });
  }
  async function finish() {
    // finish: closed, undelegated, everything released; then `pay` for each receipt.
    const main = l1.get(circle)!;
    main.data = running().slice();
    main.data[CIRCLE.fields.status] = chit.STATUS.closed;
    const released = [40_000_000n, 36_000_000n, 38_000_000n];
    for (const [index, amount] of released.entries()) setU64(main.data, seatAt(index) + SEAT.fields.withdrawn, amount);
    main.owner = PROGRAM;
    er.delete(circle);
    later(60, async () => {
      for (const [index, wallet] of [member!, bot1, bot2].entries()) {
        setU64(l1.get(await receiptOf(wallet))!.data, RECEIPT.fields.paid, released[index]);
        moveTokens(vault, await ata(wallet), released[index]);
      }
      // A bot closes its receipt once it is paid.
      later(30, async () => close(await receiptOf(bot1), bot1));
    });
  }

  // ---- transactions ----
  async function apply(layer: "l1" | "rollup", wire: string) {
    const transaction = getTransactionDecoder().decode(Buffer.from(wire, "base64"));
    const message = getCompiledTransactionMessageDecoder().decode(transaction.messageBytes);
    if (!("instructions" in message)) throw new Error("not a version 0 transaction");
    const keys = message.staticAccounts as string[];
    const payer = keys[0];
    const signature = transaction.signatures[payer as Address];
    if (!signature || !(await verifySignature(await getPublicKeyFromAddress(address(payer)), signature, transaction.messageBytes))) throw new Error("the fee payer did not sign");
    if (Object.values(transaction.signatures).some((entry) => entry === null)) throw new Error("a signature is missing");
    const opcodes: number[] = [];
    const pre = keys.map(lamports);
    if (layer === "l1") {
      if (lamports(payer) < FEE) throw new Error("insufficient funds for the fee");
      l1.get(payer)!.lamports -= FEE;
    }
    for (const ix of message.instructions) {
      const program = keys[ix.programAddressIndex];
      const accounts = (ix.accountIndices ?? []).map((index) => keys[index]);
      const data = new Uint8Array(ix.data ?? []);
      opcodes.push(data[0]);
      if (layer === "rollup") {
        // Only the session key signs in the rollup, for the member, through its grant.
        if (program !== PROGRAM || payer !== sessionKey || accounts[0] !== sessionKey || accounts[1] !== circle) throw new Error("not the session key's instruction");
        const round = running()[CIRCLE.fields.round];
        if (data[0] === chit.OPCODES.placeBid) {
          commits.set(data[1], data.slice(2, 34));
        } else if (data[0] === chit.OPCODES.revealBid) {
          const discountBps = dv(data).getUint16(2, true);
          const expected = await chit.commitment(discountBps, data.slice(4, 36), data[1]);
          if (round === options.refuseReveal || chit.toHex(commits.get(data[1]) ?? []) !== chit.toHex(expected)) throw new Error("RevealMismatch");
          later(40, () => settle(round, discountBps));
        } else throw new Error(`rollup instruction ${data[0]} is not one the journey sends`);
        continue;
      }
      if (program === PROGRAM && data[0] === chit.OPCODES.join) {
        if (accounts[2] !== circle || l1.get(circle)!.data[CIRCLE.fields.status] !== chit.STATUS.forming) throw new Error("NotForming");
        member = accounts[0];
        await sit(accounts[0], true);
      } else if (program === PROGRAM && data[0] === chit.OPCODES.deposit) {
        await deposit(accounts[0], u64(data, 2));
      } else if (program === PROGRAM && data[0] === chit.OPCODES.openSession) {
        const grant = new Uint8Array(104);
        grant.set(new TextEncoder().encode("RKSESSN_"));
        grant[10] = data[41];
        grant.set(keyBytes(accounts[0]), 16);
        grant.set(data.slice(1, 33), 48);
        grant.set(data.slice(33, 41), 80);
        // A day, to the second, from about now.
        const life = Number(dv(data).getBigInt64(33, true)) - Math.floor(Date.now() / 1000);
        if (life > 86_400 || life < 86_300) throw new Error(`the session lasts ${life} s`);
        sessionKey = keyAt(data, 1);
        l1.get(accounts[0])!.lamports -= RENT.session;
        l1.set(accounts[1], { owner: PROGRAM, lamports: RENT.session, data: grant });
      } else if (program === PROGRAM && data[0] === chit.OPCODES.closeReceipt) {
        const [receipt, state] = [l1.get(accounts[2])!.data, l1.get(accounts[1])?.data];
        const seat = seatAt(receipt[RECEIPT.fields.seat]);
        if (state && (state[CIRCLE.fields.status] !== chit.STATUS.closed || u64(state, seat + SEAT.fields.withdrawn) > u64(receipt, RECEIPT.fields.paid))) throw new Error("StillOwed");
        close(accounts[2], accounts[0]);
      } else if (program === PROGRAM && data[0] === chit.OPCODES.closeSession) {
        close(accounts[1], accounts[0]);
        sessionKey = null;
      } else if (program === TOKEN_PROGRAM_ID && data[0] === 3) {
        moveTokens(accounts[0], accounts[1], u64(data, 1));
      } else if (program === TOKEN_PROGRAM_ID && data[0] === 9) {
        if (tokens(accounts[0]) !== 0n) throw new Error("a token account with tokens cannot be closed");
        close(accounts[0], accounts[1]);
      } else if (program === SYSTEM && dv(data).getUint32(0, true) === 2) {
        move(accounts[0], accounts[1], u64(data, 4));
      } else throw new Error(`instruction ${data[0]} of ${program} is not one the journey sends`);
    }
    if (layer === "l1") {
      // Solana keeps no account below its rent-exempt minimum, except an empty one.
      const left = lamports(payer);
      if (left !== 0n && left < RENT.wallet) throw new Error("InsufficientFundsForRent");
      if (left === 0n) l1.delete(payer);
    }
    const id = getBase58Decoder().decode(signature);
    landed.set(id, { layer, keys, pre, post: keys.map(lamports) });
    sent.push({ layer, payer, opcodes });
    if (layer === "l1" && opcodes[0] === chit.OPCODES.join) later(40, serve);
    if (layer === "l1" && opcodes.includes(chit.OPCODES.closeReceipt)) {
      // The host closes its finished table and lists it.
      later(120, () => {
        l1.delete(circle);
        l1.delete(vault);
        recent.unshift({ circle, rounds: 3, closedAt: Math.floor(Date.now() / 1000), closeSignature: "C1oseSignature" });
      });
    }
    return id;
  }

  // ---- the endpoints ----
  const served = (held: Held | undefined) => (held ? { data: [Buffer.from(held.data).toString("base64"), "base64"], owner: held.owner, lamports: Number(held.lamports), executable: false, rentEpoch: 0, space: held.data.length } : null);
  const context = { slot: 100 };
  async function rpc(layer: "l1" | "rollup", method: string, params: any[]): Promise<unknown> {
    const accounts = layer === "l1" ? l1 : er;
    switch (method) {
      case "getGenesisHash":
        return GENESIS;
      case "getIdentity":
        return { identity: validator };
      case "getLatestBlockhash":
        return { context, value: { blockhash: SYSTEM, lastValidBlockHeight: 1_000 } };
      case "getAccountInfo":
        return { context, value: served(accounts.get(params[0])) };
      case "getMultipleAccounts":
        return { context, value: (params[0] as string[]).map((key) => served(accounts.get(key))) };
      case "getBalance":
        return { context, value: Number(lamports(params[0])) };
      case "getProgramAccounts": {
        const [{ dataSize }, { memcmp }] = params[1].filters;
        const wanted = keyBytes(memcmp.bytes);
        return [...accounts]
          .filter(([, held]) => held.owner === params[0] && held.data.length === dataSize && wanted.every((byte, i) => held.data[memcmp.offset + i] === byte))
          .map(([pubkey, held]) => ({ pubkey, account: served(held) }));
      }
      case "sendTransaction":
        return apply(layer, params[0]);
      case "getSignatureStatuses":
        return { context, value: (params[0] as string[]).map((id) => (landed.has(id) ? { slot: 100, confirmations: 1, err: null, confirmationStatus: "confirmed" } : null)) };
      case "getTransaction": {
        const found = landed.get(params[0]);
        return found ? { slot: 100, transaction: { signatures: [params[0]], message: { accountKeys: found.keys } }, meta: { err: null, fee: Number(FEE), preBalances: found.pre.map(Number), postBalances: found.post.map(Number), logMessages: [] } } : null;
      }
      case "getSignaturesForAddress":
        return [...landed].filter(([, row]) => row.layer === layer && row.keys.includes(params[0])).map(([signature]) => ({ signature, slot: 100, err: null, memo: null, blockTime: null, confirmationStatus: "confirmed" }));
      default:
        throw new Error(`the fake devnet has no ${method}`);
    }
  }
  async function drip(wallet: string) {
    // One transaction of the faucet's: SOL, a token account, the tokens.
    dripped = wallet;
    const keys = [faucet, wallet];
    const pre = keys.map(lamports);
    l1.get(faucet)!.lamports -= FEE;
    move(faucet, wallet, 5_000_000n);
    tokenAccount(wallet, 0n, await ata(wallet), faucet);
    moveTokens(await ata(faucet), await ata(wallet), 100_000_000n);
    const signature = nextSignature();
    landed.set(signature, { layer: "l1", keys, pre, post: keys.map(lamports) });
    return { signature, lamports: 5_000_000, tokens: 100_000_000, explorer: `https://explorer.solana.com/tx/${signature}?cluster=devnet` };
  }
  const status = () => ({
    service: "chitd",
    mode: "rollup",
    slots: [{ slot: 0, reporter: { key: host, lastLandedAt: Math.floor(Date.now() / 1000), landedPosts: 3 } }],
    scheduler: { passes: 9, circles: 1, sent: {}, errors: 0, lastError: null, feePayers: {} },
    bots: [bot1, bot2],
    host: {
      enabled: true,
      key: host,
      table,
      hosted: l1.has(circle) ? [circle] : [],
      createdToday: 1,
      spentToday: 0,
      dailyBudget: 60_000_000,
      paused: false,
      recent,
      terms: { unit: 0, seatsMax: 3, mode: 0, sealing: 1, altIndex: 255, contributionUnits: 10_000_000, stake: 5_000_000, period: 120, window: 120, onTime: 60, fillSeconds: 2_592_000, maxDiscountBps: 3_000, lateBps: 500, holdbackBps: 2_000, holdbackNewBps: 5_000 },
    },
  });

  // ---- the world before anyone arrives ----
  const config = sampleBytes("config");
  config[CONFIG.fields.pause] = 0;
  l1.set(await chit.configPda(PROGRAM), { owner: PROGRAM, lamports: 1_000_000n, data: config });
  l1.set(circle, { owner: PROGRAM, lamports: 45_000_000n, data: tableBytes() });
  for (const [wallet, sol, atoms] of [[faucet, 200_000_000n, 1_000_000_000_000n], [bot1, 20_000_000n, 2_000_000_000n], [bot2, 20_000_000n, 2_000_000_000n]] as const) {
    l1.set(wallet, { owner: SYSTEM, lamports: sol, data: new Uint8Array(0) });
    tokenAccount(wallet, atoms, await ata(wallet));
  }
  tokenAccount(circle, 0n, vault);
  // The rollup: the sponsor, and Ref with a dollar posted a moment ago (or long ago).
  er.set(await chit.sponsorPda(PROGRAM), { owner: PROGRAM, lamports: 1n, data: sampleBytes("sponsor") });
  const ref = sampleBytes("ref");
  setU64(ref, REF.fields.slots + 16, BigInt(options.noPrice ? started - 4_000 : started - 5));
  er.set(await chit.refPda(PROGRAM, chit.fromHex(fixture.inputs.refNonce)), { owner: PROGRAM, lamports: 1n, data: ref });
  const clock = () => {
    const data = new Uint8Array(40);
    dv(data).setBigInt64(32, BigInt(Math.floor(Date.now() / 1000)), true);
    return { owner: "Sysvar1111111111111111111111111111111111111", lamports: 1n, data };
  };

  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const path = request.url ?? "";
      requests.push({ path, method: request.method ?? "", headers: request.headers, body });
      const reply = (code: number, value: unknown) => {
        response.writeHead(code, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      try {
        if (path === "/l1" || path === "/er") {
          const call = JSON.parse(body);
          er.set(CLOCK, clock());
          try {
            return reply(200, { jsonrpc: "2.0", id: call.id, result: await rpc(path === "/l1" ? "l1" : "rollup", call.method, call.params ?? []) });
          } catch (error) {
            return reply(200, { jsonrpc: "2.0", id: call.id, error: { code: -32002, message: (error as Error).message } });
          }
        }
        if (path === "/chit/healthz") return reply(200, { ok: true });
        if (path === "/chit/status") return reply(200, status());
        if (path === "/worker/v1/units") return options.noPrice ? reply(502, { error: "upstream unavailable" }) : reply(200, { asOf: Math.floor(Date.now() / 1000), units: [{ slot: 0, code: "USD", name: "US dollar", usdcPerUnit: 1 }], attribution: [] });
        if (path === "/worker/v1/faucet" && request.method === "GET") return reply(200, { address: faucet, lamports: Number(lamports(faucet)), tokens: String(tokens(await ata(faucet))), dripsToday: 0, dailyCap: 10 });
        if (path === "/worker/v1/faucet") return options.faucetAnswer ? reply(options.faucetAnswer.status, options.faucetAnswer.body) : reply(200, await drip(JSON.parse(body).wallet));
        reply(404, { error: "not found" });
      } catch (error) {
        reply(500, { error: (error as Error).message });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return {
    base,
    args: ["--send", "--program", PROGRAM, "--l1", `${base}/l1`, "--er", `${base}/er`, "--service", `${base}/chit`, "--worker", `${base}/worker`],
    program: PROGRAM,
    circle,
    host,
    faucet,
    bots: [bot1, bot2],
    l1,
    er,
    sent,
    requests,
    lamports,
    tokens,
    ata,
    member: () => member,
    dripped: () => dripped,
    close: () => {
      for (const timer of timers) clearTimeout(timer);
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

describe("the hosted journey, sent to a fake devnet", () => {
  let world: Awaited<ReturnType<typeof fakeDevnet>> | null = null;
  afterEach(async () => {
    await world?.close();
    world = null;
  });
  const report = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  const outFile = () => join(mkdtempSync(join(tmpdir(), "chit-journey-")), "journey.json");

  it("takes a wallet with nothing through the table and leaves it with nothing", async () => {
    world = await fakeDevnet();
    const out = outFile();
    const tokenFile = join(mkdtempSync(join(tmpdir(), "chit-journey-")), "token");
    writeFileSync(tokenFile, "ci-token\n");
    const faucetBefore = { lamports: world.lamports(world.faucet), tokens: world.tokens(await world.ata(world.faucet)) };
    const botsBefore = await Promise.all(world.bots.map(async (bot) => world!.tokens(await world!.ata(bot))));
    const { code, out: printed } = await run("devnet-e2e.mjs", ...world.args, "--out", out, "--service-token-file", tokenFile, "--wait-close");
    expect(code, printed).toBe(0);
    expect(printed).not.toContain("CHECK FAILED");
    expect(printed.trimEnd().endsWith("done")).toBe(true);
    const journey = report(out);
    const member = world.member()!;

    expect([journey.journey, journey.wallet, journey.circle, journey.bots]).toEqual(["hosted", member, world.circle, world.bots]);
    expect(journey.checks.every((row: { pass: boolean }) => row.pass)).toBe(true);
    // A round's commit to Solana is checked while the next round runs, so those three land where they land.
    const checks: string[] = journey.checks.map((row: { check: string }) => row.check);
    const onSolana = (check: string) => check.endsWith(": Solana has the same winner and its discount");
    expect(checks.filter(onSolana).sort()).toEqual([1, 2, 3].map((round) => `round ${round}: Solana has the same winner and its discount`));
    expect(checks.filter((check) => !onSolana(check))).toEqual([
      "this is Solana devnet (genesis hash)",
      "the program is deployed and initialised",
      "the config names the rollup's validator and a test-token mint, with nothing paused",
      "chitd answers /healthz: reference prices are landing",
      "chitd answers /status and runs two bots",
      "chitd hosts tables and has one open",
      "status.host.table is a forming table organised by status.host.key",
      "the table has the hosted terms, field by field: three seats, 120-second rounds",
      "nobody sits at the table yet",
      "the new member's wallet holds 0 lamports and no test tokens",
      "the faucet sent test funds",
      "5000000 lamports and 100000000 test-token atoms arrived, as the faucet said",
      "the faucet's own key paid for the transfer",
      "this round's contribution is known from a fresh reference price",
      "the receipt holds the stake and every round's deposit",
      "the two other seats are the service's bots",
      "round 1 has exactly one winner",
      "round 2 has exactly one winner",
      "round 3 has exactly one winner",
      "the vault holds 0",
      "the three wallets' token changes sum to 0",
      "the wallet won exactly once",
      "the wallet's token change is what it was paid less its stake and deposit",
      "a test-token circle wrote no repayment record",
      "the app lets the wallet return its funds",
      "the wallet holds 0 lamports and no test tokens",
      "the receipt, the session grant and the wallet's token account are closed",
      "the faucet's balance rose",
      "the circle account is gone and status.host.recent lists it",
    ]);
    // A bot took round 1 above the member's bid; the member's own 1000 bps took round 2; it did not bid in round 3.
    expect(journey.rounds).toEqual([
      { round: 1, winner: world.bots[0], isBot: true, discountBps: 1_500 },
      { round: 2, winner: member, isBot: false, discountBps: 1_000 },
      { round: 3, winner: world.bots[1], isBot: true, discountBps: 0 },
    ]);
    expect(journey.member).toEqual({ paidIn: "38000000", received: "40000000", net: "2000000" });

    // What was signed, by whom, on which layer: the wallet twice, the session key for every bid and reveal.
    const rollupUrl = encodeURIComponent(world.base);
    expect(journey.signatures.map((row: { label: string; layer: string }) => [row.layer, row.label])).toEqual([
      ["l1", "Faucet: devnet SOL and test tokens"],
      ["l1", "Join the circle"],
      ["rollup", "Round 1: Commit the bid"],
      ["rollup", "Round 1: Reveal the bid"],
      ["rollup", "Round 2: Commit the bid"],
      ["rollup", "Round 2: Reveal the bid"],
      ["l1", "Return test funds"],
      ["l1", "chitd: close_circle"],
    ]);
    for (const row of journey.signatures) {
      expect(row.explorer).toBe(row.layer === "l1" ? `https://explorer.solana.com/tx/${row.signature}?cluster=devnet` : `https://explorer.solana.com/tx/${row.signature}?cluster=custom&customUrl=${rollupUrl}`);
      expect(printed).toContain(`tx ${row.layer === "l1" ? "Solana devnet" : "MagicBlock rollup"}: ${row.label}: ${row.signature} ${row.explorer}`);
    }
    const { OPCODES: op } = chit;
    expect(world.sent.map((row) => [row.layer, row.payer === member ? "wallet" : "session", row.opcodes])).toEqual([
      ["l1", "wallet", [op.join, op.deposit, op.openSession]],
      ["rollup", "session", [op.placeBid]],
      ["rollup", "session", [op.revealBid]],
      ["rollup", "session", [op.placeBid]],
      ["rollup", "session", [op.revealBid]],
      ["l1", "wallet", [op.closeReceipt, op.closeSession, 3, 9, 2]],
    ]);
    // The join's own transaction and the return's are in the circle's history.
    expect(journey.circleTransactions.map((row: { signature: string }) => row.signature).sort()).toEqual([journey.signatures[1].signature, journey.signatures[6].signature].sort());

    // The ledger: the member's wallet and everything it owned are gone, to the lamport.
    expect(world.l1.has(member)).toBe(false);
    for (const key of [await world.ata(member), await chit.receiptPda(world.program, world.circle, address(member))]) expect(world.l1.has(key)).toBe(false);
    expect([...world.l1.values()].filter((held) => held.owner === world!.program && held.data.length === 104)).toEqual([]);
    // The faucet paid 5,759,475 lamports (0.005 SOL, a token account's devnet rent, a fee) and got 5,744,475 back: three fees are gone.
    expect(journey.spend).toEqual({ faucetLamports: 5_759_475, returnedLamports: 5_744_475 });
    expect(world.lamports(world.faucet)).toBe(faucetBefore.lamports - 15_000n);
    // The tokens: the member's 100 and its 2 of winnings went to the faucet; the bots are 2 down between them.
    expect(world.tokens(await world.ata(world.faucet))).toBe(faucetBefore.tokens + 2_000_000n);
    const botsAfter = await Promise.all(world.bots.map(async (bot) => world!.tokens(await world!.ata(bot))));
    expect(botsAfter.map((atoms, i) => atoms - botsBefore[i])).toEqual([-2_000_000n, 0n]);
    // The faucet was asked once, with CI's token; nothing else was posted anywhere but the two RPCs.
    const posts = world.requests.filter((request) => request.method === "POST" && !["/l1", "/er"].includes(request.path));
    // The Worker reads the token as `Authorization: Bearer` (worker/src/auth.ts `isService`), so that is the header to check.
    expect(posts.map((request) => [request.path, request.headers.authorization, JSON.parse(request.body)])).toEqual([["/worker/v1/faucet", "Bearer ci-token", { wallet: member }]]);
  }, 90_000);

  const failures = (file: string) => report(file).checks.filter((row: { pass: boolean }) => !row.pass).map((row: { check: string; detail?: string }) => [row.check, row.detail]);

  it("stops at a table that cannot be joined, before a wallet is funded", async () => {
    world = await fakeDevnet({ started: true });
    const out = outFile();
    const { code, out: printed } = await run("devnet-e2e.mjs", ...world.args, "--out", out);
    expect(code, printed).toBe(1);
    expect(failures(out)).toEqual([["status.host.table is a forming table organised by status.host.key", "This table has already started."]]);
    expect(printed).toContain("1 of 7 checks failed");
    expect(printed).not.toContain("done");
    // Nothing was asked of the faucet and nothing was sent.
    expect(world.requests.filter((request) => request.path.startsWith("/worker"))).toEqual([]);
    expect([world.sent, world.dripped(), report(out).wallet]).toEqual([[], null, null]);
  }, 60_000);

  it("stops when the faucet refuses, in the faucet's words", async () => {
    world = await fakeDevnet({ faucetAnswer: { status: 429, body: { error: "This wallet has had its three drips today." } } });
    const out = outFile();
    const { code, out: printed } = await run("devnet-e2e.mjs", ...world.args, "--out", out);
    expect(code, printed).toBe(1);
    expect(failures(out)).toEqual([["the faucet sent test funds", "429: This wallet has had its three drips today."]]);
    expect(world.sent).toEqual([]);
    // No service token was given, so none was sent.
    const [post] = world.requests.filter((request) => request.path === "/worker/v1/faucet" && request.method === "POST");
    expect(post.headers.authorization).toBeUndefined();
  }, 60_000);

  it("returns the faucet's funds when it cannot go on after taking them", async () => {
    world = await fakeDevnet({ noPrice: true });
    const out = outFile();
    const faucetBefore = { lamports: world.lamports(world.faucet), tokens: world.tokens(await world.ata(world.faucet)) };
    const { code, out: printed } = await run("devnet-e2e.mjs", ...world.args, "--out", out);
    expect(code, printed).toBe(1);
    expect(failures(out)).toEqual([["this round's contribution is known from a fresh reference price", undefined]]);
    // The member never joined: 5,000,000 lamports and its token account's rent, less the fee, go back.
    expect(printed).toContain("after the failure: returned 5749475 lamports and 100000000 test-token atoms");
    expect(report(out).spend).toEqual({ faucetLamports: 5_759_475, returnedLamports: 5_749_475 });
    expect(world.sent.map((row) => [row.layer, row.payer === world!.dripped(), row.opcodes])).toEqual([["l1", true, [3, 9, 2]]]);
    expect(world.l1.has(world.dripped()!)).toBe(false);
    expect([world.lamports(world.faucet), world.tokens(await world.ata(world.faucet))]).toEqual([faucetBefore.lamports - 10_000n, faucetBefore.tokens]);
  }, 60_000);

  it("fails, and leaves the wallet alone, when a transaction is refused in the middle of a circle", async () => {
    world = await fakeDevnet({ refuseReveal: 1 });
    const out = outFile();
    const { code, out: printed } = await run("devnet-e2e.mjs", ...world.args, "--out", out);
    expect(code, printed).toBe(1);
    const failed = failures(out);
    expect(failed.map(([check]: [string]) => check)).toEqual(["the journey ran to its end"]);
    // The app's own code refuses to empty a wallet that sits in a running circle.
    expect(printed).toContain("after the failure: nothing could be returned (A circle you are in has not finished. Return test funds once it is over.)");
    const { OPCODES: op } = chit;
    expect(world.sent.map((row) => row.opcodes)).toEqual([[op.join, op.deposit, op.openSession], [op.placeBid]]);
    expect(report(out).signatures.map((row: { label: string }) => row.label)).toEqual(["Faucet: devnet SOL and test tokens", "Join the circle", "Round 1: Commit the bid"]);
    expect(world.lamports(world.member()!)).toBe(5_000_000n - 5_000n - 618_000n - 597_400n);
  }, 60_000);
});
