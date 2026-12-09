/**
 * Push messages. A device registers for one wallet by proving it holds a
 * live session key of that wallet; the service posts events; this module
 * turns each into a Firebase Cloud Messaging v1 message and sends it.
 *
 * Device tokens live in KV under `push:<wallet>` and nowhere else. An
 * event says what happened in a round, never what anyone bid.
 */
import type { Address } from "@solana/kit";
import { decodeSession, sessionPda } from "rollup-kit-web";

import { checkNonce, pushMessage, signedBy } from "./auth.ts";
import type { Fetch } from "./coingecko.ts";

export interface KV {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface PushEnv {
  PUSH: KV;
  SERVICE_TOKEN?: string;
  CHIT_PROGRAM_ID?: string;
  FCM_SERVICE_ACCOUNT_JSON?: string;
}

/** What the Worker reads from the chain. */
export interface Accounts {
  account(address: string): Promise<{ data: Uint8Array; owner: string } | null>;
}

export interface PushEvent {
  kind: "round_opened" | "balance_short" | "won" | "dividend" | "defaulted";
  wallet: string;
  round: number;
  /** Atoms of a 6-decimal token, as a decimal string. */
  due?: string;
  amount?: string;
  discountBps?: number;
}

export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Atoms of a 6-decimal token as "12.34". */
export function money(atoms: string | undefined): string {
  const value = BigInt(atoms ?? "0");
  const cents = (value + 5_000n) / 10_000n;
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`;
}

/** The notification a member sees for `event`. */
export function notification(event: PushEvent, circle: string): { title: string; body: string; data: Record<string, string> } {
  const data = { circle, kind: event.kind, round: String(event.round) };
  switch (event.kind) {
    case "round_opened":
      return { title: `Round ${event.round} is open`, body: `Your ${money(event.due)} USDC contribution is paid. Bidding is open.`, data };
    case "balance_short":
      return { title: `Round ${event.round}: top up to pay`, body: `This round's contribution is ${money(event.due)} USDC and your balance did not cover it.`, data };
    case "won":
      return { title: `You won round ${event.round}`, body: `The pot is yours at a ${((event.discountBps ?? 0) / 100).toFixed(2)}% discount.`, data };
    case "dividend":
      return { title: `Round ${event.round} paid you a dividend`, body: `${money(event.amount)} USDC was added to your balance.`, data };
    case "defaulted":
      return { title: "Your seat has defaulted", body: `Round ${event.round} could not be covered. This goes on your record.`, data };
  }
}

const KINDS = new Set(["round_opened", "balance_short", "won", "dividend", "defaulted"]);
const isEvent = (e: unknown): e is PushEvent => {
  const event = e as PushEvent;
  return !!event && KINDS.has(event.kind) && typeof event.wallet === "string" && Number.isInteger(event.round);
};

const base64url = (bytes: ArrayBuffer | Uint8Array | string) => {
  const raw = typeof bytes === "string" ? new TextEncoder().encode(bytes) : new Uint8Array(bytes);
  return btoa(Array.from(raw, (b) => String.fromCharCode(b)).join(""))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
};

export interface ServiceAccount {
  project_id: string;
  client_email: string;
  /** PKCS#8 PEM. */
  private_key: string;
}

/** The RS256 JWT Google exchanges for an access token that may send messages. */
export async function assertion(account: ServiceAccount, now: number): Promise<string> {
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({ iss: account.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }),
  );
  const der = Uint8Array.from(atob(account.private_key.replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${header}.${claims}`));
  return `${header}.${claims}.${base64url(signature)}`;
}

let access: { token: string; until: number } | null = null;
export const forgetAccess = () => {
  access = null;
};

async function accessToken(account: ServiceAccount, fetcher: Fetch, now: number): Promise<string> {
  if (access && access.until > now + 60) return access.token;
  const response = await fetcher("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${await assertion(account, now)}`,
  });
  if (!response.ok) throw new Error(`Google answered ${response.status} to the token request`);
  const body = (await response.json()) as { access_token: string; expires_in?: number };
  access = { token: body.access_token, until: now + (body.expires_in ?? 3600) };
  return access.token;
}

const deviceKey = (wallet: string) => `push:${wallet}`;

/**
 * `POST /v1/push/register`: `{ wallet, sessionKey, device, nonce, signature }`.
 * The session key signs `pushMessage(wallet, nonce, device)`, and the
 * program's session account for that wallet and key must be live on chain,
 * so nobody can point another wallet's messages at their own device.
 */
export async function register(env: PushEnv, chain: Accounts, body: Record<string, unknown>, now: number): Promise<{ ok: true }> {
  const { wallet, sessionKey, device, nonce, signature } = body;
  if (![wallet, sessionKey, device, nonce, signature].every((v) => typeof v === "string" && v.length > 0 && v.length <= 4096)) throw new Refused(400, "wallet, sessionKey, device, nonce and signature are required");
  const [w, key, dev] = [wallet as string, sessionKey as string, device as string];
  if (!env.SERVICE_TOKEN || !env.CHIT_PROGRAM_ID) throw new Refused(503, "the worker is not configured");
  if (!(await checkNonce(env.SERVICE_TOKEN, w, nonce as string, now))) throw new Refused(401, "the nonce is not ours or has expired");
  if (!(await signedBy(key, pushMessage(w, nonce as string, dev), signature as string))) throw new Refused(401, "the signature does not match");
  let live = false;
  try {
    const address = await sessionPda(env.CHIT_PROGRAM_ID as Address, w as Address, key as Address);
    const account = await chain.account(address);
    if (account && account.owner === env.CHIT_PROGRAM_ID) {
      const session = decodeSession(account.data);
      live = session.owner === w && session.key === key && session.expiresAt > BigInt(now);
    }
  } catch {
    live = false;
  }
  if (!live) throw new Refused(403, "no live session of this wallet for this key");
  await env.PUSH.put(deviceKey(w), dev);
  return { ok: true };
}

/**
 * `POST /v1/push/send` (the service): `{ circle, events }`. Sends one
 * message per event to the wallet's device, if it registered one. A device
 * Firebase no longer knows is forgotten.
 */
export async function send(env: PushEnv, fetcher: Fetch, body: Record<string, unknown>, now: number): Promise<{ sent: number; skipped: number; failed: number }> {
  const { circle, events } = body;
  if (typeof circle !== "string" || !Array.isArray(events) || events.length > 200 || !events.every(isEvent)) throw new Refused(400, "circle and a list of events are required");
  if (!env.FCM_SERVICE_ACCOUNT_JSON) throw new Refused(503, "push is not configured");
  const account = JSON.parse(env.FCM_SERVICE_ACCOUNT_JSON) as ServiceAccount;
  const result = { sent: 0, skipped: 0, failed: 0 };
  for (const event of events as PushEvent[]) {
    const device = await env.PUSH.get(deviceKey(event.wallet));
    if (!device) {
      result.skipped++;
      continue;
    }
    const { title, body: text, data } = notification(event, circle);
    const response = await fetcher(`https://fcm.googleapis.com/v1/projects/${account.project_id}/messages:send`, {
      method: "POST",
      headers: { authorization: `Bearer ${await accessToken(account, fetcher, now)}`, "content-type": "application/json" },
      body: JSON.stringify({ message: { token: device, notification: { title, body: text }, data } }),
    });
    if (response.ok) result.sent++;
    else {
      result.failed++;
      if (response.status === 404) await env.PUSH.delete(deviceKey(event.wallet));
    }
  }
  return result;
}
