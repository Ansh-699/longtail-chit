/**
 * App state: the connected wallet, its session key, both RPCs, the Worker
 * client, and `act`, which sends a list of steps and reports progress.
 * Everything it decides is in `core/`; this file only holds it for React.
 */
import { useLoginWithSiws, usePrivy } from "@privy-io/expo";
import type { Address, Instruction } from "@solana/kit";
import { keyPairSigner, noSigner, type SessionKey } from "rollup-kit-web";
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";

import { readCircle, rollupActor, run, type CircleView, type Rpcs, type Step } from "../core/chain.ts";
import { enablePush } from "../core/push.ts";
import { ensureSession, forgetSession, loadSession } from "../core/session.ts";
import { teeLogin, teeRpcUrl, tokenFresh, type TeeToken } from "../core/tee.ts";
import { connect, signMessage, walletSigner, type Connected } from "../core/wallet.ts";
import { workerClient } from "../core/worker.ts";
import { chainConfig, extra, fetcher, l1, mwa, notifications, rollupRpc, store } from "./platform.ts";

const WALLET_KEY = "chit.wallet";
const CIRCLES_KEY = "chit.circles";
const now = () => Math.floor(Date.now() / 1000);

interface App {
  wallet: Connected | null;
  session: SessionKey | null;
  circles: Address[];
  busy: string | null;
  error: string | null;
  login(): Promise<void>;
  logout(): Promise<void>;
  /** The session to sign rollup steps with, and the instruction to add to the next mainnet transaction when it is new. */
  sessionFor(): Promise<{ session: SessionKey; open: Instruction | null }>;
  rpcs(): Promise<Rpcs>;
  act(steps: Step[]): Promise<boolean>;
  remember(circle: Address): Promise<void>;
  signText(text: string): Promise<Uint8Array>;
  turnOnPush(): Promise<boolean>;
  worker: ReturnType<typeof workerClient>;
  clearError(): void;
}

const Context = createContext<App | null>(null);
export const useApp = () => {
  const app = useContext(Context);
  if (!app) throw new Error("useApp outside AppProvider");
  return app;
};

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [wallet, setWallet] = useState<Connected | null>(null);
  const [session, setSession] = useState<SessionKey | null>(null);
  const [circles, setCircles] = useState<Address[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const token = useRef<TeeToken | null>(null);
  const privy = usePrivy();
  const { generateMessage, login: loginWithSiws } = useLoginWithSiws();
  const worker = useMemo(() => workerClient(extra.workerUrl, fetcher), []);

  // Restore the last wallet and its session key.
  useEffect(() => {
    void (async () => {
      const saved = await store.getItem(WALLET_KEY);
      if (saved) {
        const connected = JSON.parse(saved) as Connected;
        setWallet(connected);
        setSession(await loadSession(store, chainConfig.program, connected.address, now()));
      }
      setCircles(JSON.parse((await store.getItem(CIRCLES_KEY)) ?? "[]"));
    })();
  }, []);

  const saveWallet = useCallback(async (connected: Connected) => {
    setWallet(connected);
    await store.setItem(WALLET_KEY, JSON.stringify({ ...connected, signIn: null }));
  }, []);

  const login = useCallback(async () => {
    setBusy("Connecting your wallet");
    setError(null);
    try {
      const connected = await connect(mwa, extra.cluster, wallet?.authToken);
      await saveWallet(connected);
      // Privy keeps the signed-in user: it takes a message of its own making.
      const { message } = await generateMessage({ wallet: { address: connected.address }, from: { domain: "chit.ansht.in", uri: "https://chit.ansht.in" } });
      const signature = await signMessage(mwa, connected, extra.cluster, message);
      await loginWithSiws({ message, signature: btoa(String.fromCharCode(...signature)), wallet: { walletClientType: "mobile_wallet_adapter", connectorType: "mobile_wallet_adapter" } });
      setSession(await loadSession(store, chainConfig.program, connected.address, now()));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The wallet did not connect.");
    } finally {
      setBusy(null);
    }
  }, [wallet, saveWallet, generateMessage, loginWithSiws]);

  const logout = useCallback(async () => {
    if (wallet) await forgetSession(store, wallet.address);
    await store.deleteItem(WALLET_KEY);
    await privy.logout();
    setWallet(null);
    setSession(null);
    token.current = null;
  }, [wallet, privy]);

  const sessionFor = useCallback(async () => {
    if (!wallet) throw new Error("Connect your wallet first.");
    const result = await ensureSession(store, chainConfig.program, wallet.address, now());
    setSession(result.session);
    return result;
  }, [wallet]);

  const rpcs = useCallback(async (): Promise<Rpcs> => {
    if (!chainConfig.validator) return { l1, rollup: l1 };
    if (!extra.rollupLogin) return { l1, rollup: rollupRpc(extra.rollupRpcUrl) };
    // The private rollup wants a token; the session key signs for it. Reading
    // without a session falls back to mainnet's committed copy.
    if (!session) return { l1, rollup: l1 };
    if (!tokenFresh(token.current, now())) token.current = await teeLogin(fetcher, extra.rollupRpcUrl, session.key);
    return { l1, rollup: rollupRpc(teeRpcUrl(extra.rollupRpcUrl, token.current.token)) };
  }, [session]);

  const act = useCallback(
    async (steps: Step[]) => {
      if (!wallet) {
        setError("Connect your wallet first.");
        return false;
      }
      setError(null);
      try {
        const signers = {
          wallet: walletSigner(mwa, wallet, (authToken) => void saveWallet({ ...wallet, authToken })),
          session: session ? keyPairSigner(session.key) : noSigner,
        };
        await run(await rpcs(), chainConfig, signers, steps, (step) => setBusy(step.label));
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : "That did not go through.");
        return false;
      } finally {
        setBusy(null);
      }
    },
    [wallet, session, rpcs, saveWallet],
  );

  const remember = useCallback(
    async (circle: Address) => {
      const next = circles.includes(circle) ? circles : [...circles, circle];
      setCircles(next);
      await store.setItem(CIRCLES_KEY, JSON.stringify(next));
    },
    [circles],
  );

  const signText = useCallback(
    (text: string) => {
      if (!wallet) throw new Error("Connect your wallet first.");
      return signMessage(mwa, wallet, extra.cluster, text);
    },
    [wallet],
  );

  const turnOnPush = useCallback(async () => {
    if (!wallet || !session) return false;
    return enablePush(notifications, worker, store, wallet.address, session.key);
  }, [wallet, session, worker]);

  const value: App = { wallet, session, circles, busy, error, login, logout, sessionFor, rpcs, act, remember, signText, turnOnPush, worker, clearError: () => setError(null) };
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** A circle, read again every few seconds while the screen is open. */
export function useCircle(address: Address | null, everyMs = 4_000) {
  const { wallet, rpcs } = useApp();
  const [view, setView] = useState<CircleView | null>(null);
  const [missing, setMissing] = useState(false);
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  useEffect(() => {
    if (!address) return;
    let live = true;
    const load = async () => {
      try {
        const read = await readCircle(await rpcs(), chainConfig, address, wallet?.address ?? null);
        if (!live) return;
        setView(read);
        setMissing(read === null);
      } catch {
        // Keep what is shown; the next read may succeed.
      }
    };
    void load();
    const timer = setInterval(load, everyMs);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [address, wallet, rpcs, everyMs, tick]);
  return { view, missing, refresh };
}

/** The current unix time, once a second, for countdowns. */
export function useNow() {
  const [time, setTime] = useState(now());
  useEffect(() => {
    const timer = setInterval(() => setTime(now()), 1_000);
    return () => clearInterval(timer);
  }, []);
  return time;
}

export { rollupActor };
