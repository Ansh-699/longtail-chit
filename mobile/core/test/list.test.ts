/** `listCircles`: the web's list of circles, from a canned `getProgramAccounts` reply. */
import { address, getAddressDecoder, type Address, type Rpc, type SolanaRpcApi } from "@solana/kit";
import * as chit from "chit-client";
import { DELEGATION_PROGRAM_ID } from "rollup-kit-web";
import { describe, expect, it } from "vitest";

import * as chain from "../chain.ts";
import { fakeRpc, fixture, PROGRAM, sample, type FakeAccount } from "./helpers.ts";

const { inputs, pdas } = fixture;
const config: chain.ChainConfig = { program: PROGRAM, validator: address(inputs.validator), usdcMint: address(inputs.usdcMint), practiceMint: address(inputs.practiceMint), cluster: "solana:devnet" };
const circle = address(pdas.circle);
/** An address nothing is stored at, one per `n`. */
const other = (n: number) => getAddressDecoder().decode(new Uint8Array(32).fill(n));
const row = (pubkey: string, owner: string) => ({ pubkey, account: { data: ["", "base64"], lamports: 45_779_600n, owner, space: 6000n } });

/**
 * Solana serving `accounts`, with `getProgramAccounts` answered from
 * `listed` (by owner) as an RPC would: rows without data, since the call
 * asks for none. `asked` keeps what each call was.
 */
function world(accounts: Map<string, FakeAccount>, listed: Record<string, ReturnType<typeof row>[]>, rollup = new Map<string, FakeAccount>()) {
  const asked: { owner: string; options: any }[] = [];
  const l1 = fakeRpc(accounts);
  const rpc = {
    ...l1.rpc,
    getProgramAccounts: (owner: string, options: unknown) => ({
      send: async () => {
        asked.push({ owner, options });
        return listed[owner] ?? [];
      },
    }),
  } as unknown as Rpc<SolanaRpcApi>;
  return { rpcs: { l1: rpc, rollup: fakeRpc(rollup).rpc }, asked, reads: l1.calls };
}

describe("listing the circles on the cluster", () => {
  it("asks both owners for accounts of a circle's size and tag, without their data", async () => {
    const w = world(new Map(), {});
    expect(await chain.listCircles(w.rpcs, config)).toEqual([]);
    expect(w.asked.map((call) => call.owner)).toEqual([DELEGATION_PROGRAM_ID, PROGRAM]);
    for (const { options } of w.asked) {
      expect(options).toEqual({
        encoding: "base64",
        commitment: "confirmed",
        dataSlice: { offset: 0, length: 0 },
        filters: [{ dataSize: 6000n }, { memcmp: { offset: 0n, bytes: Buffer.from("CHITCIRC").toString("base64"), encoding: "base64" } }],
      });
    }
    // Nothing listed, nothing read.
    expect(w.reads).toEqual([]);
  });

  it("reads a forming circle the program owns and a running one the delegation program holds", async () => {
    const forming = world(new Map([[circle, { data: sample("circle"), owner: PROGRAM }]]), { [PROGRAM]: [row(circle, PROGRAM)] });
    const [view] = await chain.listCircles(forming.rpcs, config);
    expect([view.address, view.delegated, view.receipt]).toEqual([circle, false, null]);

    const ahead = sample("circle");
    ahead[chit.LAYOUTS.Circle.fields.round] = 3;
    const running = world(new Map([[circle, { data: sample("circle"), owner: DELEGATION_PROGRAM_ID }]]), { [DELEGATION_PROGRAM_ID]: [row(circle, DELEGATION_PROGRAM_ID)] }, new Map([[circle, { data: ahead, owner: PROGRAM }]]));
    const [live] = await chain.listCircles(running.rpcs, config);
    expect([live.delegated, live.circle.round, live.committed.round]).toEqual([true, 3, 2]);
  });

  it("reads ten when more than ten are listed, running circles first", async () => {
    const delegated = [row(circle, DELEGATION_PROGRAM_ID)];
    const own = Array.from({ length: 14 }, (_, n) => row(other(n + 1), PROGRAM));
    const w = world(new Map([[circle, { data: sample("circle"), owner: DELEGATION_PROGRAM_ID }]]), { [DELEGATION_PROGRAM_ID]: delegated, [PROGRAM]: own });
    const views = await chain.listCircles(w.rpcs, config);
    // Ten addresses were read: the running circle, then the first nine of the fourteen.
    expect(w.reads.map((keys) => keys[0])).toEqual([circle, ...own.slice(0, 9).map((entry) => entry.pubkey)]);
    expect(chain.LIST_MAX).toBe(10);
    expect(views.map((view) => view.address)).toEqual([circle]);
  });

  it("skips an account that does not decode as a circle, and one the RPC listed under the wrong owner", async () => {
    const [garbled, wrongSize, foreign] = [other(1), other(2), other(3)];
    const bytes = sample("circle");
    bytes.fill(0, 0, 8);
    const accounts = new Map<string, FakeAccount>([
      [garbled, { data: bytes, owner: PROGRAM }],
      [wrongSize, { data: sample("receipt"), owner: PROGRAM }],
      [circle, { data: sample("circle"), owner: PROGRAM }],
      [foreign, { data: sample("circle"), owner: PROGRAM }],
    ]);
    const w = world(accounts, { [PROGRAM]: [row(garbled, PROGRAM), row(wrongSize, PROGRAM), row(circle, PROGRAM), row(foreign, inputs.organiser)] });
    expect((await chain.listCircles(w.rpcs, config)).map((view) => view.address)).toEqual([circle]);
    // The row with another owner was never read.
    expect(w.reads.map((keys) => keys[0])).toEqual([garbled, wrongSize, circle]);
  });

  it("skips a circle whose read fails while another can be read, and throws when none can", async () => {
    const down = other(9);
    const accounts = new Map<string, FakeAccount>([[circle, { data: sample("circle"), owner: PROGRAM }]]);
    const breaking = (listed: Address[]) => {
      const w = world(accounts, { [PROGRAM]: listed.map((key) => row(key, PROGRAM)) });
      const read = w.rpcs.l1.getMultipleAccounts.bind(w.rpcs.l1);
      (w.rpcs.l1 as any).getMultipleAccounts = (keys: Address[], ...rest: unknown[]) => (keys[0] === down ? { send: async () => Promise.reject(new Error("the RPC answered 429")) } : (read as any)(keys, ...rest));
      return w;
    };
    expect((await chain.listCircles(breaking([down, circle]).rpcs, config)).map((view) => view.address)).toEqual([circle]);
    await expect(chain.listCircles(breaking([down]).rpcs, config)).rejects.toThrow("the RPC answered 429");
    // The listing itself failing is an error too, never an empty list.
    const w = world(accounts, {});
    (w.rpcs.l1 as any).getProgramAccounts = () => ({ send: async () => Promise.reject(new Error("getProgramAccounts is off")) });
    await expect(chain.listCircles(w.rpcs, config)).rejects.toThrow("getProgramAccounts is off");
  });
});
