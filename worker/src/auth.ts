/**
 * Who is asking: the service (a shared token), or a wallet that signed a
 * nonce this Worker issued. Nonces are stateless: a timestamp and an HMAC
 * over it and the wallet, valid for five minutes.
 */
import { getAddressEncoder, getBase58Encoder, type Address } from "@solana/kit";

const text = new TextEncoder();
export const NONCE_SECONDS = 300;

const hex = (bytes: ArrayBuffer | Uint8Array) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

/** Compares without stopping at the first difference. */
export function sameText(a: string, b: string): boolean {
  const [x, y] = [text.encode(a), text.encode(b)];
  let diff = x.length ^ y.length;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ (y[i % (y.length || 1)] ?? 0);
  return diff === 0;
}

/** True when the request carries `Authorization: Bearer <token>`. An unset token refuses everyone. */
export function isService(request: Request, token: string | undefined): boolean {
  const header = request.headers.get("authorization") ?? "";
  return !!token && header.startsWith("Bearer ") && sameText(header.slice(7), token);
}

async function mac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", text.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, text.encode(message)));
}

/** A nonce for `wallet`, to be signed and sent back within five minutes. */
export async function issueNonce(secret: string, wallet: string, now: number): Promise<string> {
  return `${now}.${await mac(secret, `${now}.${wallet}`)}`;
}

/** True when `nonce` was issued to `wallet` by this Worker and has not expired. */
export async function checkNonce(secret: string, wallet: string, nonce: string, now: number): Promise<boolean> {
  const [stamp, tag] = nonce.split(".");
  const at = Number(stamp);
  if (!tag || !Number.isInteger(at) || at > now || now - at > NONCE_SECONDS) return false;
  return sameText(tag, await mac(secret, `${at}.${wallet}`));
}

/** True when `signature` (base58) is `signer`'s Ed25519 signature over `message`. Never throws. */
export async function signedBy(signer: string, message: string, signature: string): Promise<boolean> {
  try {
    const raw = getAddressEncoder().encode(signer as Address);
    const sig = getBase58Encoder().encode(signature);
    if (sig.length !== 64) return false;
    const key = await crypto.subtle.importKey("raw", raw as BufferSource, { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, sig as BufferSource, text.encode(message));
  } catch {
    return false;
  }
}

/** The text a wallet signs to prove it holds a Seeker Genesis Token. */
export const sgtMessage = (wallet: string, nonce: string) => `Chit: verify my Seeker\nwallet: ${wallet}\nnonce: ${nonce}`;
/** The text a session key signs to register a device for its wallet's push messages. */
export const pushMessage = (wallet: string, nonce: string, device: string) => `Chit: push to this device\nwallet: ${wallet}\nnonce: ${nonce}\ndevice: ${device}`;
