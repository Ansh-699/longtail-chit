import { readFileSync } from "node:fs";
import type { Address, Rpc, SolanaRpcApi } from "@solana/kit";
import { fromHex } from "chit-client";

import type { SecureStore } from "../session.ts";

/** The fixture the program's LiteSVM run wrote: real account bytes. */
export const fixture = JSON.parse(readFileSync(new URL("../../../clients/chit/fixtures/chit.json", import.meta.url), "utf8"));
export const PROGRAM = fixture.programId as Address;
export const sample = (name: string) => fromHex(fixture.samples[name].hex);

export function memoryStore(): SecureStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: async (key) => map.get(key) ?? null,
    setItem: async (key, value) => void map.set(key, value),
    deleteItem: async (key) => void map.delete(key),
  };
}

export interface FakeAccount {
  data: Uint8Array;
  owner: string;
}

/** An RPC that serves `getMultipleAccounts` from a map and counts the calls. */
export function fakeRpc(accounts: Map<string, FakeAccount>) {
  const calls: string[][] = [];
  const rpc = {
    getMultipleAccounts: (keys: string[]) => ({
      send: async () => {
        calls.push(keys);
        return {
          value: keys.map((key) => {
            const account = accounts.get(key);
            return account ? { data: [Buffer.from(account.data).toString("base64"), "base64"], lamports: 1_000_000n, owner: account.owner } : null;
          }),
        };
      },
    }),
  };
  return { rpc: rpc as unknown as Rpc<SolanaRpcApi>, calls };
}

/** Mainnet for a send: a blockhash read at `slot`, then one of `statuses` a poll (the last repeats); what the app sent itself. */
export function sendRpc(statuses: unknown[], slot = 77n) {
  const calls = { polls: 0, sent: [] as string[] };
  const reply = (value: unknown) => ({ send: async () => value });
  const rpc = {
    getLatestBlockhash: () => reply({ context: { slot }, value: { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100n } }),
    getSignatureStatuses: () => reply({ value: [statuses[Math.min(calls.polls++, statuses.length - 1)] ?? null] }),
    getTransaction: () => reply(null),
    sendTransaction: (wire: string) => (calls.sent.push(wire), reply("5ent8yTheApp")),
  };
  return { rpc: rpc as unknown as Rpc<SolanaRpcApi>, calls };
}
