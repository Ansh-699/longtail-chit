// Tops up the hosted service's devnet accounts from the admin wallet: the
// service key (SOL), each practice bot (SOL and practice tokens) and the
// faucet (SOL and practice tokens). Each account is brought up to its
// target and never past it, so the script can be run again at any time.
//
// A dry run (the default) reads nothing: it takes every account as empty
// and prints the most a run would send. --read reads the balances and
// prints the plan for them; it signs and sends nothing and reads no key
// file. --send needs devnet, the practice mint (PRACTICE_MINT or
// --practice) and its mint authority as --keypair.
//
//   node scripts/devnet-fund.mjs --service <pubkey> --bots <a>,<b> --faucet <pubkey>
//   node scripts/devnet-fund.mjs --service <pubkey> --bots <a>,<b> --faucet <pubkey> --practice <mint> --read
//   node scripts/devnet-fund.mjs --keypair <admin file> --service <pubkey> --bots <a>,<b> --faucet <pubkey> \
//        --practice <mint> [--service-sol 0.45] [--bot-sol 0.02] [--faucet-sol 0.20] --send
import { address, getAddressDecoder } from "@solana/kit";
import { addressBytes, ataPda, createAtaInstruction, mintToInstruction, TOKEN_PROGRAM_ID, transferInstruction, ZERO_ADDRESS } from "rollup-kit-web";
import { options } from "rollup-kit-web/scripts";

import { accountBytes, devnetOnly, mintOr, rpcFor, send, signerFor, until } from "./lib.mjs";

const SOL = 1_000_000_000n;
/** The practice mint has six decimals (scripts/devnet-e2e.mjs checks the same). */
const DECIMALS = 6;
const TOKEN = 10n ** BigInt(DECIMALS);
const BOT_TOKENS = 2_000n * TOKEN;
const FAUCET_TOKENS = 1_000_000n * TOKEN;
// What a dry run counts with: the fee of a one-signature transaction and a
// token account's rent at the long-standing rate. A cluster may charge less
// (devnet answered 754,475 on 14 Dec 2026); --send and --read ask it.
const TOKEN_ACCOUNT_SIZE = 165;
const TOKEN_ACCOUNT_RENT = 2_039_280n;
const FEE = 5_000n;

const o = options({ practice: process.env.PRACTICE_MINT, service: undefined, bots: undefined, faucet: undefined, "service-sol": "0.45", "bot-sol": "0.02", "faucet-sol": "0.20" });
/** Reads balances: with --send, or with --read (which sends nothing). */
const live = o.send || o.has("read");

const amount = (n, unit) => {
  const text = (n / unit).toString() + "." + (n % unit).toString().padStart(unit.toString().length - 1, "0");
  return text.replace(/\.?0+$/, "");
};
const sol = (lamports) => `${amount(lamports, SOL)} SOL`;
const tokens = (atoms) => `${amount(atoms, TOKEN)} practice tokens`;

// A typed target is checked before anything else: devnet SOL is scarce, and
// one account never needs more than 1 SOL.
const lamportsOf = (name) => {
  const match = /^(\d)(?:\.(\d{1,9}))?$/.exec(o[name]);
  const lamports = match ? BigInt(match[1]) * SOL + BigInt((match[2] ?? "").padEnd(9, "0")) : null;
  if (lamports === null || lamports > SOL) throw new Error(`--${name} must be a number of SOL from 0 to 1`);
  return lamports;
};
const keyOf = (text, flag) => {
  try {
    return address(text);
  } catch {
    throw new Error(`${flag} must be a base58 address`);
  }
};
const targets = { service: lamportsOf("service-sol"), bot: lamportsOf("bot-sol"), faucet: lamportsOf("faucet-sol") };
if (live && !(o.service && o.bots && o.faucet && o.practice)) throw new Error("--send and --read need --service, --bots, --faucet and the practice mint (--practice or PRACTICE_MINT)");

console.log(`Chit: fund the devnet service key, bots and faucet\n  L1 ${new URL(o.l1).origin}\n  ${o.send ? "SENDING" : live ? "read only: balances are read, nothing is signed or sent" : "dry run: pass --send to sign and send"}`);
const keyOr = (text, flag) => {
  if (text) return keyOf(text, flag);
  console.log(`  (no ${flag} given: using a placeholder address in this dry run)`);
  return ZERO_ADDRESS;
};
const mint = o.practice ? keyOf(o.practice, "--practice") : mintOr(o.practice, "--practice");
const service = keyOr(o.service, "--service");
const bots = o.bots ? o.bots.split(",").map((text) => keyOf(text.trim(), "--bots")) : [keyOr(undefined, "--bots"), ZERO_ADDRESS];
const faucet = keyOr(o.faucet, "--faucet");

const l1 = rpcFor(o.l1);
await devnetOnly({ send: live }, l1);
const admin = await signerFor(o);

const accounts = [
  { name: "the service key", key: service, lamports: targets.service, atoms: 0n },
  ...bots.map((key, i) => ({ name: `bot ${i + 1}`, key, lamports: targets.bot, atoms: BOT_TOKENS })),
  { name: "the faucet", key: faucet, lamports: targets.faucet, atoms: FAUCET_TOKENS },
];
for (const account of accounts) account.ata = account.atoms ? await ataPda(account.key, mint) : null;
if (live) {
  // The same account twice would be topped up from one stale reading.
  const keys = [mint, ...accounts.map((account) => account.key), ...(o.send ? [admin.address] : [])];
  if (new Set(keys).size !== keys.length || keys.includes(ZERO_ADDRESS)) throw new Error("the admin, the mint, --service, each of --bots and --faucet must be different accounts, none the system program");
}

let tokenRent = TOKEN_ACCOUNT_RENT;
if (live) {
  const account = await accountBytes(l1, mint);
  const data = account?.owner === TOKEN_PROGRAM_ID && account.data.length === 82 && account.data[45] === 1 ? account.data : null;
  if (!data || data[44] !== DECIMALS) throw new Error(`${mint} is not a six-decimal SPL Token mint on this cluster`);
  const authority = data[0] === 1 ? getAddressDecoder().decode(data.subarray(4, 36)) : null;
  console.log(`  practice mint ${mint}, mint authority ${authority ?? "none"}`);
  if (o.send && authority !== admin.address) throw new Error("--keypair is not the practice mint's authority: nothing was sent");
  tokenRent = await l1.getMinimumBalanceForRentExemption(BigInt(TOKEN_ACCOUNT_SIZE)).send();
}

/** What an account holds now: lamports, and practice atoms (null without a token account). A dry run takes it as empty. */
async function holds(account) {
  if (!live) return { lamports: 0n, atoms: null };
  const lamports = (await accountBytes(l1, account.key))?.lamports ?? 0n;
  const token = account.ata ? await accountBytes(l1, account.ata) : null;
  if (!token) return { lamports, atoms: null };
  const at = (offset, key) => addressBytes(key).every((byte, i) => token.data[offset + i] === byte);
  if (token.owner !== TOKEN_PROGRAM_ID || token.data.length !== TOKEN_ACCOUNT_SIZE || !at(0, mint) || !at(32, account.key)) {
    throw new Error(`${account.ata} is not the practice token account of ${account.key}`);
  }
  return { lamports, atoms: new DataView(token.data.buffer, token.data.byteOffset, token.data.byteLength).getBigUint64(64, true) };
}
const line = (account, now) =>
  `  ${account.name} ${account.key}: ${sol(now.lamports)} of ${sol(account.lamports)}` +
  (account.atoms ? `, ${now.atoms === null ? "no token account" : tokens(now.atoms)} of ${tokens(account.atoms)}` : "");
const short = (account, now) => now.lamports < account.lamports || (now.atoms ?? 0n) < account.atoms;

console.log(live ? "\nBalances now, of each target:" : "\nBalances are not read in a dry run: every account is taken as empty, so this is the most a run sends.");
const before = [];
for (const account of accounts) {
  before.push(await holds(account));
  if (live) console.log(line(account, before.at(-1)));
}

// One transaction an account: the SOL, then the token account if it is
// missing (the instruction does nothing when it exists) and the mint.
const plan = [];
for (const [i, account] of accounts.entries()) {
  const now = before[i];
  const lamports = account.lamports > now.lamports ? account.lamports - now.lamports : 0n;
  const atoms = account.atoms > (now.atoms ?? 0n) ? account.atoms - (now.atoms ?? 0n) : 0n;
  const creates = atoms > 0n && now.atoms === null;
  const instructions = [];
  if (lamports) instructions.push(transferInstruction(admin.address, account.key, lamports));
  if (atoms) instructions.push(await createAtaInstruction(admin.address, account.key, mint), await mintToInstruction(mint, account.key, admin.address, atoms));
  const parts = [lamports ? sol(lamports) : null, atoms ? `${tokens(atoms)}${creates ? " into a new token account" : ""}` : null].filter(Boolean);
  plan.push({ account, lamports, rent: creates ? tokenRent : 0n, instructions, label: `top up ${account.name} ${account.key}: ${parts.join(", ")}` });
}
const due = plan.filter((step) => step.instructions.length);
const transfers = due.reduce((sum, step) => sum + step.lamports, 0n);
const rent = due.reduce((sum, step) => sum + step.rent, 0n);
if (o.send) {
  const held = (await accountBytes(l1, admin.address))?.lamports ?? 0n;
  const needs = transfers + rent + FEE * BigInt(due.length);
  console.log(`  the admin ${admin.address}: ${sol(held)}, this run needs ${sol(needs)}`);
  // Refuse the whole run instead of funding half of the accounts.
  if (held < needs) throw new Error(`the admin wallet holds ${sol(held)} and this run needs ${sol(needs)}: nothing was sent`);
}

console.log("");
const sent = [];
for (const step of plan) {
  if (!step.instructions.length) {
    console.log(`ok: ${step.account.name} is at its target`);
    continue;
  }
  const result = await send(o, l1, step.label, step.instructions, admin);
  if (result) sent.push(result);
}

if (o.send) {
  if (due.length) {
    await until(o, "every account is at its target", () => Promise.all(accounts.map(holds)), (after) => after.every((now, i) => !short(accounts[i], now)), 30);
  }
  console.log("\nSignatures:");
  for (const { signature } of sent) console.log(`  ${signature}`);
  if (!sent.length) console.log("  none: nothing needed a top-up");
  const fees = sent.reduce((sum, { fee }) => sum + BigInt(fee ?? 0), 0n);
  const unknown = sent.filter(({ fee }) => fee === null).length;
  console.log(`Total SOL spent: ${sol(transfers + rent + fees)} (transfers ${sol(transfers)}, token account rent ${sol(rent)}, fees ${sol(fees)}${unknown ? `, and ${unknown} fees the RPC did not report` : ""})`);
  console.log("done");
} else {
  const fees = FEE * BigInt(due.length);
  console.log(`\nTotal SOL a run would spend: ${sol(transfers + rent + fees)} (transfers ${sol(transfers)}, token account rent ${sol(rent)}, fees ${sol(fees)})`);
  console.log("\nDry run complete: nothing was sent.");
}
