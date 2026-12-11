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
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !["L1_RPC_URL", "ER_RPC_URL", "VALIDATOR", "CHIT_PROGRAM_ID", "KEYPAIR"].includes(name))),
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
