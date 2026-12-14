/**
 * The app's side of the Worker: unit prices and token checks (CoinGecko
 * data, shown with its attribution), the devnet faucet, the Seeker Genesis
 * Token attestation, and device registration for push messages.
 */
import { getBase58Decoder, isAddress, signBytes, type Address, type KeyPairSigner } from "@solana/kit";

import type { Fetch } from "./tee.ts";

export interface UnitPrice {
  slot: number;
  code: string;
  name: string;
  usdcPerUnit: number;
}
/** A credit the Worker attaches to CoinGecko data: show it, linked, wherever the numbers are shown. */
export interface Credit {
  text: string;
  url: string;
}
export interface Units {
  asOf: number;
  units: UnitPrice[];
  attribution: Credit[];
}
export interface TokenCheck {
  mint: string;
  priceUsd: number | null;
  salePriceUsd: number | null;
  /** Dollars on the pool's other side: what a sale of the token is paid from. */
  otherSideUsd: number | null;
  sellable: boolean;
  reasons: string[];
  /** CoinGecko and GeckoTerminal: pool and token data come from the onchain endpoints. */
  attribution: Credit[];
}

/** What the wallet signs to prove it holds a Seeker Genesis Token (the Worker's `sgtMessage`). */
export const sgtMessage = (wallet: string, nonce: string) => `Chit: verify my Seeker\nwallet: ${wallet}\nnonce: ${nonce}`;
/** What the session key signs to register this device (the Worker's `pushMessage`). */
export const pushMessage = (wallet: string, nonce: string, device: string) => `Chit: push to this device\nwallet: ${wallet}\nnonce: ${nonce}\ndevice: ${device}`;

export class WorkerError extends Error {
  readonly status: number;
  // Written out, not a parameter property: Node runs this file as it is for the scripts.
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** What the faucet sent: the transaction, the lamports and test-token atoms in it, and where to look it up. */
export interface FaucetDrip {
  signature: string;
  lamports: bigint;
  tokens: bigint;
  explorer: string;
}
/** Nothing was sent, and why: the wallet has enough already (200), a limit was reached (429), or the faucet is empty or not set up (503). */
export interface FaucetRefusal {
  signature: null;
  reason: string;
  status: number;
}
/** The faucet's own account: where "Return test funds" sends everything back to. */
export interface FaucetInfo {
  address: Address;
  lamports: bigint;
  tokens: bigint;
  dripsToday: number;
  dailyCap: number;
}

/** A count of lamports or atoms as JSON carries it: a whole number, or its digits. */
function amount(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  return typeof value === "string" && /^\d+$/.test(value) ? BigInt(value) : null;
}
const garbled = (status: number) => new WorkerError(status, "The faucet sent an answer this app cannot read.");

/**
 * Asks the faucet for devnet SOL and test tokens for `wallet`:
 * `POST {workerUrl}/v1/faucet {wallet}`. It tops a wallet up, so a wallet
 * that has enough gets `{ signature: null, reason }`, as does one that met
 * a limit (429) or an empty faucet (503), in the Worker's own sentence.
 * `serviceToken` is CI's: it is counted against its own daily cap.
 * Anything else that goes wrong throws a `WorkerError`.
 */
export async function faucet(fetcher: Fetch, workerUrl: string, wallet: Address, serviceToken?: string): Promise<FaucetDrip | FaucetRefusal> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (serviceToken) headers.authorization = `Bearer ${serviceToken}`;
  const response = await fetcher(`${workerUrl.replace(/\/+$/, "")}/v1/faucet`, { method: "POST", headers, body: JSON.stringify({ wallet }) });
  const answer = (await response.json().catch(() => ({}))) as { signature?: unknown; lamports?: unknown; tokens?: unknown; explorer?: unknown; reason?: unknown; error?: unknown };
  const sentence = [answer.reason, answer.error].find((text): text is string => typeof text === "string" && text !== "");
  if (response.status === 429 || response.status === 503) {
    return { signature: null, reason: sentence ?? (response.status === 429 ? "The faucet has given this wallet enough for today." : "The faucet is not available right now."), status: response.status };
  }
  if (!response.ok) throw new WorkerError(response.status, sentence ?? `The server answered ${response.status}.`);
  if (answer.signature === null || answer.signature === undefined) {
    if (!sentence) throw garbled(response.status);
    return { signature: null, reason: sentence, status: response.status };
  }
  const [lamports, tokens] = [amount(answer.lamports), amount(answer.tokens)];
  if (typeof answer.signature !== "string" || answer.signature === "" || lamports === null || tokens === null) throw garbled(response.status);
  return { signature: answer.signature, lamports, tokens, explorer: typeof answer.explorer === "string" ? answer.explorer : "" };
}

/** `GET {workerUrl}/v1/faucet`: the faucet's address, what it holds and how much of today's cap is used. */
export async function faucetInfo(fetcher: Fetch, workerUrl: string): Promise<FaucetInfo> {
  const response = await fetcher(`${workerUrl.replace(/\/+$/, "")}/v1/faucet`);
  const answer = (await response.json().catch(() => ({}))) as { address?: unknown; lamports?: unknown; tokens?: unknown; dripsToday?: unknown; dailyCap?: unknown; error?: unknown };
  if (!response.ok) throw new WorkerError(response.status, typeof answer.error === "string" ? answer.error : `The server answered ${response.status}.`);
  const [lamports, tokens] = [amount(answer.lamports), amount(answer.tokens)];
  if (typeof answer.address !== "string" || !isAddress(answer.address) || lamports === null || tokens === null) throw garbled(response.status);
  return { address: answer.address, lamports, tokens, dripsToday: Number(answer.dripsToday) || 0, dailyCap: Number(answer.dailyCap) || 0 };
}

export function workerClient(base: string, fetcher: Fetch) {
  const root = base.replace(/\/+$/, "");
  async function call<T>(path: string, body?: unknown): Promise<T> {
    const response = await fetcher(`${root}${path}`, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const answer = (await response.json().catch(() => ({}))) as { error?: string };
    if (!response.ok) throw new WorkerError(response.status, answer.error ?? `The server answered ${response.status}.`);
    return answer as T;
  }
  const nonce = async (wallet: Address) => (await call<{ nonce: string }>(`/v1/nonce?wallet=${wallet}`)).nonce;
  return {
    units: () => call<Units>("/v1/units"),
    /** Devnet SOL and test tokens for `wallet` (`faucet`). */
    faucet: (wallet: Address, serviceToken?: string) => faucet(fetcher, root, wallet, serviceToken),
    faucetInfo: () => faucetInfo(fetcher, root),
    token: (mint: Address) => call<TokenCheck>(`/v1/token/${mint}`),
    /**
     * Asks the Worker to attest the wallet's Genesis Token. `signMessage` is
     * the wallet's own (Mobile Wallet Adapter): one prompt, once per wallet.
     * `signature` is null when the record already had it.
     */
    async verifySeeker(wallet: Address, signMessage: (text: string) => Promise<Uint8Array>) {
      const issued = await nonce(wallet);
      const signature = getBase58Decoder().decode(await signMessage(sgtMessage(wallet, issued)));
      return call<{ sgtMint: string; signature: string | null }>("/v1/sgt/verify", { wallet, nonce: issued, signature });
    },
    /** Registers `device` (the FCM token) for the wallet's push messages, signed by its live session key. */
    async registerDevice(wallet: Address, session: KeyPairSigner, device: string) {
      const issued = await nonce(wallet);
      const signed = await signBytes(session.keyPair.privateKey, new TextEncoder().encode(pushMessage(wallet, issued, device)));
      return call<{ ok: true }>("/v1/push/register", { wallet, sessionKey: session.address, device, nonce: issued, signature: getBase58Decoder().decode(signed) });
    },
  };
}
export type WorkerClient = ReturnType<typeof workerClient>;
