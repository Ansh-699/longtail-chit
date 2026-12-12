/**
 * The app's provider (`mobile/src/lib/app.tsx`) rendered once with its
 * platform, wallet and Privy modules faked, as a screen holds it: the
 * functions of one render. Needs the app's own install (`mobile/`); skipped
 * without it.
 */
import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const app = (path: string) => new URL(`../../${path}`, import.meta.url);
const installed = existsSync(app("node_modules/react-dom/server.js"));

const fakes = vi.hoisted(() => {
  const map = new Map<string, string>();
  const L1 = { name: "mainnet" };
  return {
    L1,
    run: vi.fn(async (..._args: unknown[]) => []),
    store: {
      getItem: async (key: string) => map.get(key) ?? null,
      setItem: async (key: string, value: string) => void map.set(key, value),
      deleteItem: async (key: string) => void map.delete(key),
    },
    // The private rollup's door: a challenge, then a token naming the key that signed it.
    fetcher: async (url: string, init?: RequestInit) => {
      if (url.includes("/auth/challenge")) return new Response(JSON.stringify({ challenge: "sign me" }));
      const { pubkey } = JSON.parse(String(init?.body)) as { pubkey: string };
      return new Response(JSON.stringify({ token: `for-${pubkey}` }));
    },
  };
});

vi.mock("../chain.ts", async (original) => ({ ...(await original<typeof import("../chain.ts")>()), run: fakes.run }));
vi.mock("../../src/lib/platform.ts", async () => {
  const { fixture, PROGRAM } = await import("./helpers.ts");
  return {
    chainConfig: { program: PROGRAM, validator: fixture.inputs.validator, usdcMint: fixture.inputs.usdcMint, practiceMint: fixture.inputs.practiceMint, cluster: "solana:devnet" },
    extra: { rollupRpcUrl: "https://tee.example", rollupLogin: true, workerUrl: "https://worker.example" },
    fetcher: fakes.fetcher,
    l1: fakes.L1,
    rollupRpc: (url: string) => ({ url }),
    store: fakes.store,
    notifications: {},
    untilActive: async () => {},
  };
});
vi.mock("@wallet-ui/react-native-kit", async () => {
  const { fixture } = await import("./helpers.ts");
  const nothing = async () => {
    throw new Error("not in this test");
  };
  return {
    useMobileWallet: () => ({ account: { address: fixture.inputs.organiser }, connect: nothing, disconnect: nothing, signAndSendTransactions: nothing, signMessages: nothing, signTransactions: nothing }),
    fromUint8Array: () => "",
  };
});
vi.mock("@privy-io/expo", () => ({
  usePrivy: () => ({ logout: async () => {} }),
  useLoginWithSiws: () => ({ generateMessage: async () => ({ message: "" }), login: async () => {} }),
}));

describe.skipIf(!installed)("the app's provider", () => {
  it("sends a rollup step to the private rollup, logged in as the session key that signs it, after renewing a key that ran out", async () => {
    // Computed paths: the app's files are type-checked by the app, not here.
    const React = await import(/* @vite-ignore */ app("node_modules/react/index.js").href);
    const { renderToString } = await import(/* @vite-ignore */ app("node_modules/react-dom/server.js").href);
    const { AppProvider, useApp } = await import(/* @vite-ignore */ app("src/lib/app.tsx").href);
    let held: any = null;
    const Screen = () => {
      held = useApp();
      return null;
    };
    const { QueryClient, QueryClientProvider } = await import(/* @vite-ignore */ app("node_modules/@tanstack/react-query/build/modern/index.js").href);
    renderToString(React.createElement(QueryClientProvider, { client: new QueryClient() }, React.createElement(AppProvider, null, React.createElement(Screen))));
    // The stored key ran out before the app started (or the member logged out), so none was loaded.
    expect(held.session).toBeNull();
    // What a screen's rollupAct does: renew, then send with the new key.
    const ensured = await held.sessionFor();
    expect(ensured.open).not.toBeNull();
    expect(await held.act([{ layer: "rollup", label: "Place the bid", instructions: [] }], ensured.session)).toBe(true);
    const [rpcs, , signers] = fakes.run.mock.calls[0] as [{ rollup: unknown }, unknown, { session: { address: string } }];
    expect(signers.session.address).toBe(ensured.session.key.address);
    // Not mainnet: the rollup step goes to the private rollup with the signing key's token.
    expect(rpcs.rollup).toEqual({ url: `https://tee.example?token=for-${ensured.session.key.address}` });
    // Renewed again while that token is fresh: the next step goes with the new key's token.
    const { newSession } = await import("../session.ts");
    const { fixture, PROGRAM } = await import("./helpers.ts");
    const next = await newSession(fakes.store, PROGRAM, fixture.inputs.organiser, Math.floor(Date.now() / 1000));
    expect(await held.act([{ layer: "rollup", label: "Place the bid", instructions: [] }], next.session)).toBe(true);
    expect((fakes.run.mock.calls[1] as [{ rollup: unknown }])[0].rollup).toEqual({ url: `https://tee.example?token=for-${next.session.key.address}` });
  });
});
