/**
 * The private rollup answers only to a token it issued for a signed
 * challenge (MagicBlock SDK `getAuthToken`): `GET {rpc}/auth/challenge`,
 * sign the text, `POST {rpc}/auth/login`, then call `{rpc}?token=`. The
 * session key signs, so there is no wallet prompt.
 *
 * Not run against the real endpoint yet.
 */
import { getBase58Decoder, signBytes, type KeyPairSigner } from "@solana/kit";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface TeeToken {
  token: string;
  /** Unix seconds, when the server says. */
  expiresAt: number | null;
}

export const teeRpcUrl = (base: string, token: string) => `${base}${base.includes("?") ? "&" : "?"}token=${token}`;

/** True while `token` has more than `marginSeconds` left (or no stated end). */
export const tokenFresh = (token: TeeToken | null, now: number, marginSeconds = 120): token is TeeToken => !!token && (token.expiresAt === null || token.expiresAt - marginSeconds > now);

export async function teeLogin(fetcher: Fetch, base: string, key: KeyPairSigner): Promise<TeeToken> {
  const root = base.replace(/\/+$/, "");
  const asked = await fetcher(`${root}/auth/challenge?pubkey=${key.address}`);
  if (!asked.ok) throw new Error(`The private rollup refused the challenge request (${asked.status}).`);
  const { challenge } = (await asked.json()) as { challenge?: string };
  if (!challenge) throw new Error("The private rollup sent no challenge.");
  const signature = getBase58Decoder().decode(await signBytes(key.keyPair.privateKey, new TextEncoder().encode(challenge)));
  const answered = await fetcher(`${root}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pubkey: key.address, challenge, signature }) });
  if (!answered.ok) throw new Error(`The private rollup refused the login (${answered.status}).`);
  const body = (await answered.json()) as { token?: string; expiresAt?: number };
  if (!body.token) throw new Error("The private rollup sent no token.");
  return { token: body.token, expiresAt: typeof body.expiresAt === "number" ? body.expiresAt : null };
}
