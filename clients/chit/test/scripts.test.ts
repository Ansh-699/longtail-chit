// The repository's scripts in their dry runs: each builds every
// instruction it would send, prints it, and sends nothing. The network is
// never touched (no --send).
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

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
    const { stdout } = await promisify(execFile)("node", [`scripts/${script}`, ...args], { cwd: root, env });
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
    const { code, out } = await run("devnet-e2e.mjs", "--keypair", "/nonexistent");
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
    const { code, out } = await run("devnet-e2e.mjs", "--sealing", "tee", "--tee", nowhere);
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
      const { code, out } = await run("devnet-e2e.mjs", "--seats", value);
      expect(code).not.toBe(0);
      expect(out).toContain("--seats must be 3 to 32");
      expect(steps(out)).toEqual([]);
    }
  }, 15_000);
});
