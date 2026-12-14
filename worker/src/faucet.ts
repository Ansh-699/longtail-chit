/**
 * The devnet faucet: what a wallet with nothing needs for one test-token
 * table. `POST /v1/faucet { wallet }` brings the wallet up to 0.005 SOL
 * (when it holds under 0.0034) and to 100 practice tokens (when it holds
 * under 60), in one transaction the faucet key signs and pays for.
 *
 * Bounds, per UTC day (`ledger.ts` keeps the counters):
 *   - lamports that leave the faucet beyond fees: at most
 *     (`FAUCET_DAILY_MEMBERS` + `FAUCET_DAILY_CI`) drips, each at most
 *     5,000,000 plus one token account's rent, whatever the cluster asks;
 *   - any one wallet: 3 drips; any one client: 6 drips; a drip that moves
 *     tokens only costs the faucet its fee and at most 100 tokens.
 * A reservation is released only when the cluster refused the transaction,
 * so nothing left the faucet. One whose fate is not known stays booked and
 * keeps its wallet waiting until the blockhash has expired. A request that
 * read a wallet's balances just before another's transaction confirmed can
 * still send a second drip; it is counted like any other.
 *
 * No rent figure is written here: the faucet never needs one. It sends
 * only while it holds 10,000,000 lamports, and a transaction that would
 * leave either side below rent fails the preflight and sends nothing.
 */
import {
  appendTransactionMessageInstructions,
  blockhash,
  compileTransaction,
  createKeyPairSignerFromBytes,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  isAddress,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransaction,
  type Address,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import { ataPda, createAtaInstruction, Data, instruction, r, rs, TOKEN_PROGRAM_ID, transferInstruction, w } from "rollup-kit-web";

import { isService } from "./auth.ts";
import type { Fetch } from "./coingecko.ts";
import { CLIENT_DAILY, ledgerOf, WALLET_DAILY, type Ledger, type LedgerEnv, type LedgerNamespace, type Refusal, type Reserved } from "./ledger.ts";

/** A wallet under this many lamports is brought up to `SOL_TARGET`. */
export const SOL_BELOW = 3_400_000n;
export const SOL_TARGET = 5_000_000n;
/** A wallet under this many atoms of the practice mint is brought up to `TOKENS_TARGET`. */
export const TOKENS_BELOW = 60_000_000n;
export const TOKENS_TARGET = 100_000_000n;
export const PRACTICE_DECIMALS = 6;
/** Below this, or below one full top-up of tokens, the faucet is empty. */
export const FAUCET_MIN_LAMPORTS = 10_000_000n;
export const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
/**
 * A public devnet RPC. The faucet asks it when the configured one
 * (`HELIUS_RPC_URL`) turns a request away or cannot be reached: a key
 * whose credits are used up answers 429 to everything.
 */
export const PUBLIC_DEVNET_RPC = "https://rpc.magicblock.app/devnet";
/** `GET /v1/faucet` is answered from memory for this long. */
export const STATUS_SECONDS = 15;
/** How long a sent transaction is watched: 12 looks, 750 ms apart. */
export const CONFIRM_POLLS = 12;
export const CONFIRM_MS = 750;

export const NOT_OPEN = "The faucet is not open yet.";
export const EMPTY = "The faucet is empty.";
const NOT_DEVNET = "The faucet only works on Solana devnet.";
const LIMITS_DOWN = "The faucet cannot check its limits right now.";
const CHAIN_DOWN = "The faucet cannot reach Solana devnet right now.";
const REFUSED: Record<Refusal, string> = {
  busy: "A request for this wallet is already in progress.",
  wallet: `This wallet has already had ${WALLET_DAILY} top-ups today.`,
  client: `This network has already had ${CLIENT_DAILY} top-ups today.`,
  members: "The faucet has given out all of its devnet SOL for today.",
  ci: "The faucet has reached its limit for automated runs today.",
};

/** The rate-limit binding. */
export interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface FaucetEnv extends LedgerEnv {
  HELIUS_RPC_URL?: string;
  FAUCET_KEYPAIR_JSON?: string;
  PRACTICE_MINT?: string;
  SERVICE_TOKEN?: string;
  FAUCET_LEDGER?: LedgerNamespace;
  FAUCET_LIMIT?: RateLimit;
}

export interface FaucetDeps {
  fetch: Fetch;
  /** Seconds since the epoch. */
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const json = (body: unknown, status = 200, cache = "no-store") => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": cache } });
const refuse = (status: number, sentence: string) => json({ error: sentence }, status);
/** Lamports or atoms as JSON carries them: a number, or the digits of one too large to be exact. */
const whole = (value: bigint) => (value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString());
const explorer = (signature: string) => `https://explorer.solana.com/tx/${signature}?cluster=devnet`;

/** What the faucet sends a wallet that holds `lamports` and `tokens`. */
export function amounts(lamports: bigint, tokens: bigint): { lamports: bigint; tokens: bigint } {
  return { lamports: lamports < SOL_BELOW ? SOL_TARGET - lamports : 0n, tokens: tokens < TOKENS_BELOW ? TOKENS_TARGET - tokens : 0n };
}

function quad(text: string): number[] | null {
  const parts = text.split(".");
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) ? parts.map(Number) : null;
}

/** The eight groups of an IPv6 address, or null. */
function groups(text: string): number[] | null {
  let rest = text.split("%")[0];
  const last = rest.lastIndexOf(":");
  if (last < 0) return null;
  if (rest.slice(last + 1).includes(".")) {
    const tail = quad(rest.slice(last + 1));
    if (!tail) return null;
    rest = `${rest.slice(0, last + 1)}${((tail[0] << 8) | tail[1]).toString(16)}:${((tail[2] << 8) | tail[3]).toString(16)}`;
  }
  const halves = rest.split("::");
  if (halves.length > 2) return null;
  const [head, back] = [halves[0], halves[1] ?? ""].map((half) => (half === "" ? [] : half.split(":")));
  const gap = 8 - head.length - back.length;
  if (halves.length === 2 ? gap < 1 : gap !== 0) return null;
  const all = [...head, ...Array<string>(gap).fill("0"), ...back];
  return all.every((group) => /^[0-9a-f]{1,4}$/.test(group)) ? all.map((group) => parseInt(group, 16)) : null;
}

/**
 * Who a request is counted against: its IPv4 address, or the /64 of its
 * IPv6 address (one subscriber holds a whole /64). Anything else shares
 * one key, "unknown".
 */
export function clientKey(ip: string | null | undefined): string {
  const text = (ip ?? "").trim().toLowerCase();
  const v4 = quad(text);
  if (v4) return v4.join(".");
  const v6 = groups(text);
  if (!v6) return "unknown";
  // An IPv4 address written as IPv6.
  if (v6.slice(0, 5).every((group) => group === 0) && v6[5] === 0xffff) return [v6[6] >> 8, v6[6] & 255, v6[7] >> 8, v6[7] & 255].join(".");
  return `${v6
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
}

/** The node answered, and said no. For `sendTransaction`: it did not take the transaction. */
class RpcRefused extends Error {
  constructor(
    readonly method: string,
    readonly detail: string,
    /** The node turned the request away without reading it (HTTP 4xx): nothing happened there. */
    readonly unread = false,
  ) {
    super(`${method} was refused`);
  }
}

/** The node is on another cluster. Nothing more is asked of it and nothing is sent to it. */
class NotDevnet extends Error {}

type Call = (method: string, params: unknown[]) => Promise<any>;

/** JSON-RPC against one node. */
const ask =
  (url: string, fetcher: Fetch): Call =>
  async (method, params) => {
    const response = await fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    if (response.status >= 400 && response.status < 500) throw new RpcRefused(method, `HTTP ${response.status}`, true);
    if (!response.ok) throw new Error(`the RPC answered ${response.status}`);
    const body = (await response.json()) as { result?: unknown; error?: { code?: number; message?: string } };
    if (body.error) throw new RpcRefused(method, `${body.error.code ?? ""} ${String(body.error.message ?? "").slice(0, 200)}`.trim());
    return body.result;
  };

/** Each node's genesis hash, asked once. */
const genesis = new Map<string, string>();

/**
 * JSON-RPC for one request to the faucet, against the first of `urls` that
 * takes it. A node is asked for its genesis hash before anything else, and
 * one that is not devnet is used for nothing.
 *
 * The request moves to the next address, and stays there, when a node
 * turned a call away unread (HTTP 4xx) or could not be reached. It does
 * not move when the cluster itself answered with an error, when the node
 * is on another cluster (a mistake in the settings, not an outage), or for
 * a `sendTransaction` that may have reached the node: another node could
 * refuse a transaction that has already gone through.
 */
function caller(urls: string[], fetcher: Fetch): Call {
  let at = 0;
  return async (method, params) => {
    for (;;) {
      const url = urls[at];
      const node = ask(url, fetcher);
      try {
        let hash = genesis.get(url);
        if (!hash) genesis.set(url, (hash = String(await node("getGenesisHash", []))));
        if (hash !== DEVNET_GENESIS) throw new NotDevnet();
        return await node(method, params);
      } catch (error) {
        const elsewhere = error instanceof RpcRefused ? error.unread : !(error instanceof NotDevnet) && method !== "sendTransaction";
        if (!elsewhere || at + 1 >= urls.length) throw error;
        at += 1;
      }
    }
  };
}

/** Logs what went wrong without the RPC address, which holds a key. */
function note(what: string, error: unknown) {
  console.error("chit faucet:", what, error instanceof RpcRefused ? `${error.method}: ${error.detail}` : "failed");
}

interface Account {
  lamports: bigint;
  owner: string;
  data: Uint8Array;
}

async function accounts(call: Call, keys: Address[]): Promise<(Account | null)[]> {
  const result = await call("getMultipleAccounts", [keys, { encoding: "base64", commitment: "confirmed" }]);
  const value = result?.value;
  if (!Array.isArray(value) || value.length !== keys.length) throw new Error("getMultipleAccounts answered something else");
  return value.map((entry) => (entry ? { lamports: BigInt(entry.lamports), owner: String(entry.owner), data: Uint8Array.from(atob(entry.data[0]), (c) => c.charCodeAt(0)) } : null));
}

/** Atoms in a token account, or null when the account is not one (it does not exist yet). */
function atoms(account: Account | null): bigint | null {
  if (!account || account.owner !== TOKEN_PROGRAM_ID || account.data.length < 72) return null;
  return new DataView(account.data.buffer, account.data.byteOffset, account.data.byteLength).getBigUint64(64, true);
}

interface Open {
  call: Call;
  url: string;
  mint: Address;
  signer: KeyPairSigner;
  ledger: Ledger;
}

let signerOf: { json: string; signer: KeyPairSigner } | null = null;
let statusOf: { key: string; at: number; body: unknown } | null = null;

/** Forgets the signer, the genesis hash and the cached status. For tests. */
export function forget() {
  signerOf = null;
  statusOf = null;
  genesis.clear();
}

/** Everything the faucet needs, or null while a secret or a binding is missing. */
async function open(env: FaucetEnv, fetcher: Fetch): Promise<Open | null> {
  const { FAUCET_KEYPAIR_JSON: key, HELIUS_RPC_URL: url, FAUCET_LEDGER: namespace, PRACTICE_MINT: mint } = env;
  if (!key || !url || !namespace || !mint || !isAddress(mint)) return null;
  if (signerOf?.json !== key) {
    try {
      signerOf = { json: key, signer: await createKeyPairSignerFromBytes(Uint8Array.from(JSON.parse(key) as number[])) };
    } catch {
      console.error("chit faucet: FAUCET_KEYPAIR_JSON is not a keypair");
      return null;
    }
  }
  return { call: caller([...new Set([url, PUBLIC_DEVNET_RPC])], fetcher), url, mint, signer: signerOf.signer, ledger: ledgerOf(namespace) };
}

async function walletOf(request: Request): Promise<Address | null> {
  try {
    const text = await request.text();
    const wallet = text.length <= 1_000 ? JSON.parse(text)?.wallet : null;
    return typeof wallet === "string" && isAddress(wallet) ? wallet : null;
  } catch {
    return null;
  }
}

type Sent =
  | { outcome: "refused" } // Nothing left the faucet.
  | { outcome: "unknown" | "sent" | "failed" | "confirmed"; signature: string };

/** Signs and sends with preflight, then watches for the transaction for nine seconds. */
async function send(call: Call, signer: KeyPairSigner, instructions: Instruction[], sleep: (ms: number) => Promise<void>): Promise<Sent> {
  let wire: string;
  let signature: string;
  try {
    const { value } = await call("getLatestBlockhash", [{ commitment: "confirmed" }]);
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) => setTransactionMessageFeePayer(signer.address, m),
      (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: blockhash(value.blockhash), lastValidBlockHeight: BigInt(value.lastValidBlockHeight) }, m),
      (m) => appendTransactionMessageInstructions(instructions, m),
    );
    const signed = await signTransaction([signer.keyPair], compileTransaction(message));
    wire = getBase64EncodedWireTransaction(signed);
    signature = getSignatureFromTransaction(signed);
  } catch (error) {
    note("could not build the transaction", error);
    return { outcome: "refused" };
  }
  try {
    await call("sendTransaction", [wire, { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 5 }]);
  } catch (error) {
    note("could not send the transaction", error);
    return error instanceof RpcRefused ? { outcome: "refused" } : { outcome: "unknown", signature };
  }
  for (let i = 0; i < CONFIRM_POLLS; i++) {
    try {
      const status = (await call("getSignatureStatuses", [[signature]]))?.value?.[0];
      if (status?.err) return { outcome: "failed", signature };
      if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return { outcome: "confirmed", signature };
    } catch {
      // Ask again.
    }
    await sleep(CONFIRM_MS);
  }
  return { outcome: "sent", signature };
}

/** `POST /v1/faucet`: `{ wallet }`. */
export async function drip(request: Request, env: FaucetEnv, deps: FaucetDeps): Promise<Response> {
  const faucet = await open(env, deps.fetch);
  if (!faucet) return refuse(503, NOT_OPEN);
  const client = clientKey(request.headers.get("cf-connecting-ip"));
  try {
    if (env.FAUCET_LIMIT && !(await env.FAUCET_LIMIT.limit({ key: client })).success) return refuse(429, "Too many requests from this network in the last minute.");
  } catch {
    return refuse(503, LIMITS_DOWN);
  }
  const wallet = await walletOf(request);
  const self = faucet.signer.address;
  if (!wallet || wallet === self) return refuse(400, "That is not a Solana wallet address.");
  // `Authorization: Bearer <SERVICE_TOKEN>`, as on every service route. Anything else is a member.
  const service = isService(request, env.SERVICE_TOKEN);

  let walletAta: Address, faucetAta: Address;
  let held: (Account | null)[];
  try {
    [walletAta, faucetAta] = await Promise.all([ataPda(wallet, faucet.mint), ataPda(self, faucet.mint)]);
    held = await accounts(faucet.call, [wallet, walletAta, self, faucetAta]);
  } catch (error) {
    if (error instanceof NotDevnet) return refuse(503, NOT_DEVNET);
    note("could not read the chain", error);
    return refuse(503, CHAIN_DOWN);
  }
  const walletTokens = atoms(held[1]);
  const need = amounts(held[0]?.lamports ?? 0n, walletTokens ?? 0n);
  if (need.lamports === 0n && need.tokens === 0n) return json({ signature: null, reason: "This wallet already has enough devnet SOL and test tokens." });
  if ((held[2]?.lamports ?? 0n) < FAUCET_MIN_LAMPORTS || (atoms(held[3]) ?? 0n) < TOKENS_TARGET) return refuse(503, EMPTY);

  // A new token account's rent is the faucet's SOL too, so it counts.
  const sol = need.lamports > 0n || walletTokens === null;
  let reserved: Reserved;
  try {
    reserved = await faucet.ledger.reserve({ wallet, client, service, sol });
  } catch {
    console.error("chit faucet: the ledger did not answer");
    return refuse(503, LIMITS_DOWN);
  }
  if (!reserved.ok) return refuse(429, REFUSED[reserved.refusal]);

  let sent: Sent;
  try {
    const instructions: Instruction[] = [];
    if (need.tokens > 0n) {
      instructions.push(await createAtaInstruction(self, wallet, faucet.mint));
      // TransferChecked: the cluster refuses it if the mint or its decimals are not the ones meant.
      instructions.push(instruction(TOKEN_PROGRAM_ID, new Data(12).u64(need.tokens).u8(PRACTICE_DECIMALS), [w(faucetAta), r(faucet.mint), w(walletAta), rs(self)]));
    }
    if (need.lamports > 0n) instructions.push(transferInstruction(self, wallet, need.lamports));
    sent = await send(faucet.call, faucet.signer, instructions, deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))));
  } catch (error) {
    note("could not build the transaction", error);
    sent = { outcome: "refused" };
  }

  if (sent.outcome === "refused") {
    await faucet.ledger.release(reserved.id).catch(() => undefined);
    return refuse(502, "The faucet's transaction was refused, so nothing was sent.");
  }
  statusOf = null;
  // Not known yet: the reservation stays open, so the wallet waits out the blockhash.
  if (sent.outcome === "unknown") return json({ error: "The faucet could not tell whether its transaction went through.", signature: sent.signature, explorer: explorer(sent.signature) }, 502);
  if (sent.outcome !== "sent") await faucet.ledger.settle(reserved.id).catch(() => undefined);
  if (sent.outcome === "failed") return json({ error: "The faucet's transaction failed on devnet.", signature: sent.signature, explorer: explorer(sent.signature) }, 502);
  return json({ signature: sent.signature, lamports: whole(need.lamports), tokens: whole(need.tokens), explorer: explorer(sent.signature), confirmed: sent.outcome === "confirmed" });
}

/** `GET /v1/faucet`: the faucet's address, what it holds, and today's count against the daily cap. */
export async function status(env: FaucetEnv, deps: FaucetDeps): Promise<Response> {
  const faucet = await open(env, deps.fetch);
  if (!faucet) return refuse(503, NOT_OPEN);
  const cache = `public, max-age=${STATUS_SECONDS}`;
  const now = deps.now();
  const key = `${faucet.url} ${faucet.signer.address} ${faucet.mint}`;
  if (statusOf && statusOf.key === key && now >= statusOf.at && now - statusOf.at < STATUS_SECONDS) return json(statusOf.body, 200, cache);
  let held: (Account | null)[];
  try {
    held = await accounts(faucet.call, [faucet.signer.address, await ataPda(faucet.signer.address, faucet.mint)]);
  } catch (error) {
    if (error instanceof NotDevnet) return refuse(503, NOT_DEVNET);
    note("could not read the chain", error);
    return refuse(503, CHAIN_DOWN);
  }
  let today;
  try {
    today = await faucet.ledger.today();
  } catch {
    console.error("chit faucet: the ledger did not answer");
    return refuse(503, LIMITS_DOWN);
  }
  const body = { address: faucet.signer.address, lamports: whole(held[0]?.lamports ?? 0n), tokens: whole(atoms(held[1]) ?? 0n), dripsToday: today.members, dailyCap: today.membersCap };
  statusOf = { key, at: now, body };
  return json(body, 200, cache);
}
