/**
 * The app's provider (`mobile/src/lib/app.tsx`) rendered once with its
 * platform and wallet modules faked, as a screen holds it: the functions of
 * one render. Needs the app's own install (`mobile/`); skipped
 * without it.
 */
import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const app = (path: string) => new URL(`../../${path}`, import.meta.url);
const installed = existsSync(app("node_modules/react-dom/server.js"));

const fakes = vi.hoisted(() => {
  const map = new Map<string, string>();
  const L1 = { name: "mainnet" };
  const WALLET_L1 = { name: "where the wallet sends" };
  return {
    L1,
    WALLET_L1,
    map,
    // One step a call, as the provider sends them; `fail` names a step that does not land.
    fail: { label: "" },
    run: vi.fn(async (...args: unknown[]) => {
      const [step] = args[3] as { label: string }[];
      if (step.label === fakes.fail.label) throw new Error("the program refused it");
      return [{ signature: `sig of ${step.label}`, ms: 1 }];
    }),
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
    walletL1: fakes.WALLET_L1,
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
/** The provider as one render of a screen holds it. */
async function provider() {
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
  return held;
}

describe.skipIf(!installed)("the app's provider", () => {
  it("sends a rollup step to the private rollup, logged in as the session key that signs it, after renewing a key that ran out", async () => {
    const held = await provider();
    // The stored key ran out before the app started (or the member logged out), so none was loaded.
    expect(held.session).toBeNull();
    // What a screen's rollupAct does: renew, then send with the new key.
    const ensured = await held.sessionFor();
    expect(ensured.open).not.toBeNull();
    expect(await held.act([{ layer: "rollup", label: "Place the bid", instructions: [] }], ensured.session)).toEqual([{ signature: "sig of Place the bid", ms: 1 }]);
    const [rpcs, , signers] = fakes.run.mock.calls[0] as [{ rollup: unknown; wallet: unknown }, unknown, { session: { address: string } }];
    // A step the wallet sends reads its blockhash where the wallet sends.
    expect(rpcs.wallet).toBe(fakes.WALLET_L1);
    expect(signers.session.address).toBe(ensured.session.key.address);
    // Not mainnet: the rollup step goes to the private rollup with the signing key's token.
    expect(rpcs.rollup).toEqual({ url: `https://tee.example?token=for-${ensured.session.key.address}` });
    // Renewed again while that token is fresh: the next step goes with the new key's token.
    const { newSession } = await import("../session.ts");
    const { fixture, PROGRAM } = await import("./helpers.ts");
    const next = await newSession(fakes.store, PROGRAM, fixture.inputs.organiser, Math.floor(Date.now() / 1000));
    expect(await held.act([{ layer: "rollup", label: "Place the bid", instructions: [] }], next.session)).not.toBeNull();
    expect((fakes.run.mock.calls[1] as [{ rollup: unknown }])[0].rollup).toEqual({ url: `https://tee.example?token=for-${next.session.key.address}` });
  });

  it("logs each step that landed under its circle, or under the wallet, and keeps what landed before a step that failed", async () => {
    const held = await provider();
    const { loadLog, WALLET_LOG } = await import("../log.ts");
    const { fixture } = await import("./helpers.ts");
    const [wallet, circle] = [fixture.inputs.organiser, fixture.pdas.circle];
    fakes.map.clear();
    const steps = [
      { layer: "l1", label: "Deposit", instructions: [] },
      { layer: "rollup", label: "Credit the deposit", instructions: [] },
    ];
    const before = Math.floor(Date.now() / 1000);
    expect(await held.act(steps, undefined, circle)).toEqual([
      { signature: "sig of Deposit", ms: 1 },
      { signature: "sig of Credit the deposit", ms: 1 },
    ]);
    const log = await loadLog(fakes.store, wallet, circle);
    expect(log.map(({ label, layer, signature }) => ({ label, layer, signature }))).toEqual([
      { label: "Credit the deposit", layer: "rollup", signature: "sig of Credit the deposit" },
      { label: "Deposit", layer: "l1", signature: "sig of Deposit" },
    ]);
    expect(log.every((row) => row.at >= before && row.at <= before + 5)).toBe(true);
    // No circle: the wallet's own log.
    await held.act([{ layer: "l1", label: "Return test funds", instructions: [] }]);
    expect((await loadLog(fakes.store, wallet, WALLET_LOG)).map((row) => row.signature)).toEqual(["sig of Return test funds"]);
    // The second step fails: `act` says so, and the first is still on record.
    fakes.fail.label = "Credit the deposit";
    fakes.map.clear();
    expect(await held.act(steps, undefined, circle)).toBeNull();
    fakes.fail.label = "";
    expect((await loadLog(fakes.store, wallet, circle)).map((row) => row.label)).toEqual(["Deposit"]);
  });
});
