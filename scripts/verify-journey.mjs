// Reads back from the chain what the emulator journey says the app did.
//
// scripts/android-e2e.py drives the installed devnet APK through a hosted
// table and writes journey.json: the wallet, the table, the sentence the
// app showed when the circle finished and every transaction the app
// listed. This script trusts none of it. Through public RPC, and nothing
// else, it checks that
//
// * every listed transaction is confirmed without an error on its layer
//   (Solana devnet or the MagicBlock rollup) and names the program;
// * the join was signed and paid for by the wallet and names the table;
// * the test tokens that left the wallet at the join and came back from
//   the circle are the "You paid X and received Y" the app showed;
// * the wallet ends empty, and the faucet got back what it gave less the
//   transaction fees: no lamport and no test token is left anywhere else.
//
//   node scripts/verify-journey.mjs journey.json [--l1 <url>[,<url>]] [--rollup <url>]
//
// The program, the test-token mint, the faucet and the endpoints are the
// app's own (mobile/app.json `extra`). It sends nothing and reads no key.
// Exit 1 when a check fails or the chain cannot be read.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SUMMARY = /^You paid ([\d,]+(?:\.\d{1,6})?) and received ([\d,]+(?:\.\d{1,6})?) test tokens$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** "1,234.5" of a 6-decimal token as atoms. */
const atoms = (text) => {
  const [whole, rest = ""] = text.replaceAll(",", "").split(".");
  return BigInt(whole) * 1_000_000n + BigInt(rest.padEnd(6, "0"));
};

/** JSON-RPC over fetch: each endpoint in turn, three rounds, a pause after a refusal. */
export function rpcCaller(endpoints) {
  return async (layer, method, params) => {
    let failure = null;
    for (let round = 0; round < 3; round++) {
      for (const url of endpoints[layer]) {
        try {
          const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
          const body = await response.json();
          if (response.ok && body.error === undefined) return body.result;
          failure = new Error(`${new URL(url).origin} ${method}: ${body.error?.message ?? response.status}`);
        } catch (error) {
          failure = new Error(`${new URL(url).origin} ${method}: ${error.message}`);
        }
      }
      await sleep(1_500 * (round + 1));
    }
    throw failure;
  };
}

/** Every account a transaction names, in the order its balances are listed. */
const keysOf = (tx) => [...tx.transaction.message.accountKeys, ...(tx.meta.loadedAddresses?.writable ?? []), ...(tx.meta.loadedAddresses?.readonly ?? [])];
const payerOf = (tx) => tx.transaction.message.accountKeys[0];
/** What `account` gained in lamports in `tx` (negative: lost); 0 when the transaction does not name it. */
function lamportsDelta(tx, account) {
  const at = keysOf(tx).indexOf(account);
  return at < 0 ? 0n : BigInt(tx.meta.postBalances[at]) - BigInt(tx.meta.preBalances[at]);
}
/** What `owner` gained in atoms of `mint` in `tx`, and the token account it was in. */
function tokenDelta(tx, owner, mint) {
  const held = (rows) => (rows ?? []).filter((row) => row.owner === owner && row.mint === mint);
  const [before, after] = [held(tx.meta.preTokenBalances), held(tx.meta.postTokenBalances)];
  const sum = (rows) => rows.reduce((total, row) => total + BigInt(row.uiTokenAmount.amount), 0n);
  const at = (after[0] ?? before[0])?.accountIndex;
  return { delta: sum(after) - sum(before), account: at === undefined ? null : keysOf(tx)[at] };
}

/**
 * Checks `journey` against the chain. `call(layer, method, params)` answers
 * JSON-RPC for "l1" and "rollup". Returns the checks in order, each
 * `{ check, pass, detail }`; it throws only when the chain cannot be read.
 */
export async function verifyJourney(journey, config, call) {
  const checks = [];
  const note = (check, pass, detail = "") => (checks.push({ check, pass: !!pass, detail: String(detail) }), !!pass);
  const transaction = (layer, signature) => call(layer, "getTransaction", [signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
  const history = async (account) => (await call("l1", "getSignaturesForAddress", [account, { limit: 200, commitment: "confirmed" }])).map((row) => row.signature);

  // 1. What the journey claims, before anything is read.
  const { wallet, table } = journey;
  const listed = Array.isArray(journey.signatures) ? journey.signatures : [];
  const shaped = listed.every((row) => row && typeof row.label === "string" && (row.layer === "l1" || row.layer === "rollup") && typeof row.signature === "string");
  const byLabel = (label) => listed.filter((row) => row.label === label);
  const wanted = { faucet: "Faucet: devnet SOL and test tokens", join: "Join the circle", commit: "Commit the bid", reveal: "Reveal the bid", back: "Return test funds" };
  const said = SUMMARY.exec(journey.summary ?? "");
  if (
    !note(
      "the journey names a wallet, a table, the finished circle's summary and one faucet, join and return transaction",
      ADDRESS.test(wallet ?? "") && ADDRESS.test(table ?? "") && shaped && said && [wanted.faucet, wanted.join, wanted.back].every((label) => byLabel(label).length === 1 && byLabel(label)[0].layer === "l1"),
      `${listed.length} transactions listed`,
    )
  )
    return checks;
  note("the journey lists a bid committed and revealed in the rollup", [wanted.commit, wanted.reveal].every((label) => byLabel(label).some((row) => row.layer === "rollup")));

  // 2. Every listed transaction, on its own layer.
  const read = new Map();
  for (const row of listed) {
    const tx = await transaction(row.layer, row.signature);
    read.set(row.signature, tx);
    const where = row.layer === "l1" ? "Solana devnet" : "the MagicBlock rollup";
    note(`${row.label}: confirmed without an error on ${where}`, tx !== null && tx.meta?.err === null, tx === null ? `${row.signature} is not known there` : tx.meta?.err ? JSON.stringify(tx.meta.err) : row.signature);
    // The faucet's transfer and the return move funds, which the checks below follow; everything else is the program's.
    if (tx && row.label !== wanted.faucet && row.label !== wanted.back) note(`${row.label}: names the program`, keysOf(tx).includes(config.program), config.program);
  }
  const [drip, join, back] = [wanted.faucet, wanted.join, wanted.back].map((label) => read.get(byLabel(label)[0].signature));
  if (!drip?.meta || !join?.meta || !back?.meta) return checks;

  // 3. The join is the wallet's own, at the table.
  const signers = join.transaction.message.accountKeys.slice(0, join.transaction.message.header.numRequiredSignatures);
  note("the join was paid for and signed by the wallet alone", payerOf(join) === wallet && signers.length === 1, signers.join(", "));
  note("the join names the table", keysOf(join).includes(table), table);
  note("the faucet's own key paid for the faucet's transfer", payerOf(drip) === config.faucet, payerOf(drip));
  note("the return was paid for by the wallet and sent to the faucet", payerOf(back) === wallet && keysOf(back).includes(config.faucet));

  // 4. Test tokens: every transaction that touched the wallet's token account.
  const given = tokenDelta(drip, wallet, config.mint);
  const paidIn = -tokenDelta(join, wallet, config.mint).delta;
  const returned = -tokenDelta(back, wallet, config.mint).delta;
  let received = 0n;
  let strays = 0;
  if (given.account) {
    const own = new Set([wanted.faucet, wanted.join, wanted.back].map((label) => byLabel(label)[0].signature));
    for (const signature of await history(given.account)) {
      if (own.has(signature)) continue;
      const tx = read.get(signature) ?? (await transaction("l1", signature));
      if (!tx?.meta || tx.meta.err !== null) continue;
      const { delta } = tokenDelta(tx, wallet, config.mint);
      // Only the circle pays the wallet, and nothing else takes from it.
      if (delta > 0n && keysOf(tx).includes(table)) received += delta;
      else if (delta !== 0n) strays += 1;
    }
  }
  note("the faucet gave the wallet test tokens", given.delta > 0n && given.account !== null, `${given.delta} atoms`);
  note("test tokens moved only at the faucet, the join, the circle's payouts and the return", strays === 0, `${strays} other movements`);
  note(`the app's "You paid ${said[1]}" is what left the wallet at the join`, paidIn === atoms(said[1]), `${paidIn} atoms on chain`);
  note(`the app's "received ${said[2]}" is what the circle paid the wallet`, received === atoms(said[2]), `${received} atoms on chain`);
  note("every test token the wallet held went back to the faucet", returned === given.delta - paidIn + received && returned === tokenDelta(back, config.faucet, config.mint).delta, `${given.delta} - ${paidIn} + ${received} = ${returned} atoms`);

  // 5. Lamports: the wallet ends empty and the faucet is short only the fees.
  let fees = BigInt(drip.meta.fee);
  for (const signature of await history(wallet)) {
    const tx = read.get(signature) ?? (await transaction("l1", signature));
    // A transaction that failed still cost its fee.
    if (tx?.meta && payerOf(tx) === wallet) fees += BigInt(tx.meta.fee);
  }
  const before = BigInt(drip.meta.preBalances[keysOf(drip).indexOf(wallet)] ?? 0);
  const faucetNet = lamportsDelta(drip, config.faucet) + lamportsDelta(back, config.faucet);
  const left = BigInt((await call("l1", "getBalance", [wallet, { commitment: "confirmed" }])).value);
  const account = given.account ? (await call("l1", "getAccountInfo", [given.account, { encoding: "base64", commitment: "confirmed" }])).value : null;
  note("the wallet ends with 0 lamports and no test-token account", left === 0n && account === null, `${left} lamports`);
  note("the faucet has back everything it gave, and what the wallet started with, less the transaction fees", faucetNet === before - fees, `faucet ${faucetNet} lamports, wallet started with ${before}, fees ${fees}`);
  return checks;
}

// ---- command line -----------------------------------------------------------

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const file = args.find((arg, at) => !arg.startsWith("--") && !args[at - 1]?.startsWith("--"));
  if (!file) {
    console.error("usage: node scripts/verify-journey.mjs <journey.json> [--l1 <url>[,<url>]] [--rollup <url>]");
    process.exit(2);
  }
  const { extra } = JSON.parse(readFileSync(new URL("../mobile/app.json", import.meta.url), "utf8")).expo;
  const endpoints = {
    l1: (flag("--l1") ?? [extra.l1RpcUrl, extra.l1RpcFallbackUrl].filter(Boolean).join(",")).split(","),
    rollup: (flag("--rollup") ?? extra.rollupRpcUrl).split(","),
  };
  const config = { program: extra.programId, mint: extra.practiceMint, faucet: extra.faucetAddress };
  console.log(`Chit: the emulator journey, read back from the chain\n  Solana ${endpoints.l1.map((url) => new URL(url).origin).join(", ")}\n  rollup ${endpoints.rollup.map((url) => new URL(url).origin).join(", ")}\n  program ${config.program}`);
  try {
    const checks = await verifyJourney(JSON.parse(readFileSync(file, "utf8")), config, rpcCaller(endpoints));
    for (const row of checks) console.log(`${row.pass ? "CHECK OK" : "CHECK FAILED"}: ${row.check}${row.detail ? ` (${row.detail})` : ""}`);
    const failed = checks.filter((row) => !row.pass).length;
    console.log(failed ? `${failed} of ${checks.length} checks failed` : `done: ${checks.length} checks`);
    process.exit(failed ? 1 : 0);
  } catch (error) {
    console.error(`could not read the chain: ${error.message}`);
    process.exit(1);
  }
}
