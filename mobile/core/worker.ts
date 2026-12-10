/**
 * The app's side of the Worker: unit prices and token checks (CoinGecko
 * data, shown with its attribution), the Seeker Genesis Token attestation,
 * and device registration for push messages.
 */
import { getBase58Decoder, signBytes, type Address, type KeyPairSigner } from "@solana/kit";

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
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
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
