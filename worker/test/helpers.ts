import { createKeyPairSignerFromPrivateKeyBytes, getAddressDecoder, getAddressEncoder, getBase58Decoder, type Address } from "@solana/kit";
import { readFileSync } from "node:fs";

import type { Fetch } from "../src/coingecko.ts";
import type { KV } from "../src/push.ts";

export const SECRET = "test-service-token";
export const NOW = 1_800_000_000;
/** The placeholder id the program builds with, from the client fixture. */
export const PROGRAM = JSON.parse(readFileSync(new URL("../../clients/chit/fixtures/chit.json", import.meta.url), "utf8")).programId as Address;

export const fixture = (name: string) => JSON.parse(readFileSync(new URL(`../../services/chitd/fixtures/${name}`, import.meta.url), "utf8"));

/** A fresh Ed25519 key: its address, and base58 signatures over text. */
export async function wallet() {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return {
    address: getAddressDecoder().decode(raw),
    sign: async (message: string) => getBase58Decoder().decode(new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)))),
  };
}

export const addressBytes = (a: string) => new Uint8Array(getAddressEncoder().encode(a as Address));

/** A fresh faucet key in the solana-keygen format, made at run time so no key sits in the tree. */
export async function faucetKey() {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const { address } = await createKeyPairSignerFromPrivateKeyBytes(seed);
  return { address, json: JSON.stringify([...seed, ...addressBytes(address)]) };
}

export function kv(): KV & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    get: async (key) => map.get(key) ?? null,
    put: async (key, value) => void map.set(key, value),
    delete: async (key) => void map.delete(key),
  };
}

export interface Call {
  url: string;
  init?: RequestInit;
}

/** A fetch that answers from `respond` and records what it was asked. */
export function fakeFetch(respond: (url: string, init?: RequestInit) => unknown | Response): Fetch & { calls: Call[] } {
  const calls: Call[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const answer = respond(url, init);
    return answer instanceof Response ? answer : new Response(JSON.stringify(answer), { status: 200 });
  };
  return Object.assign(fetcher, { calls });
}
