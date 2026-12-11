/**
 * App state: the connected wallet, its session key, both RPCs, the Worker
 * client, and `act`, which sends a list of steps and reports progress.
 * Everything it decides is in `core/`; this file only holds it for React.
 *
 * The wallet is the template's `useMobileWallet()` (Mobile Wallet Adapter
 * through @wallet-ui/react-native-kit), which keeps the authorization
 * between launches. Privy is login only, as in sample-expo-kit-privy: the
 * wallet signs Privy's sign-in message right after it connects.
 */
import { useLoginWithSiws, usePrivy } from '@privy-io/expo'
import type { Address, Instruction, Transaction } from '@solana/kit'
import { useQuery } from '@tanstack/react-query'
import { fromUint8Array, useMobileWallet } from '@wallet-ui/react-native-kit'
import { keyPairSigner, noSigner, type SessionKey } from 'rollup-kit-web'
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'

import { readCircle, readRecord, rollupActor, run, type Rpcs, type Step } from '../../core/chain.ts'
import { enablePush } from '../../core/push.ts'
import { ensureSession, forgetSession, loadSession } from '../../core/session.ts'
import { teeLogin, teeRpcUrl, tokenFresh, type TeeToken } from '../../core/tee.ts'
import { signatureOf, SIWS, walletSigner } from '../../core/wallet.ts'
import { workerClient } from '../../core/worker.ts'
import { chainConfig, extra, fetcher, l1, notifications, rollupRpc, store, untilActive } from './platform.ts'

const CIRCLES_KEY = 'chit.circles'
const now = () => Math.floor(Date.now() / 1000)

interface App {
  wallet: { address: Address } | null
  session: SessionKey | null
  circles: Address[]
  busy: string | null
  error: string | null
  login(): Promise<void>
  logout(): Promise<void>
  /** The session to sign rollup steps with, and the instruction to add to the next mainnet transaction when it is new. */
  sessionFor(): Promise<{ session: SessionKey; open: Instruction | null }>
  rpcs(using?: SessionKey): Promise<Rpcs>
  /** Sends `steps`; rollup steps are signed by `session`, the stored one unless given (a new one from `sessionFor`). */
  act(steps: Step[], session?: SessionKey): Promise<boolean>
  remember(circle: Address): Promise<void>
  signText(text: string): Promise<Uint8Array>
  turnOnPush(): Promise<boolean>
  worker: ReturnType<typeof workerClient>
  clearError(): void
}

const Context = createContext<App | null>(null)
export const useApp = () => {
  const app = useContext(Context)
  if (!app) throw new Error('useApp outside AppProvider')
  return app
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const { account, connect, disconnect, signAndSendTransactions, signMessages, signTransactions } = useMobileWallet()
  const address = account?.address ?? null
  const wallet = useMemo(() => (address ? { address } : null), [address])
  const [stored, setSession] = useState<SessionKey | null>(null)
  // The stored session counts only for the wallet now connected.
  const session = stored && stored.owner === address ? stored : null
  const [circles, setCircles] = useState<Address[]>([])
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const signInPending = useRef(false)
  const token = useRef<TeeToken | null>(null)
  const tokenKey = useRef<string | null>(null)
  const privy = usePrivy()
  const { generateMessage, login: loginWithSiws } = useLoginWithSiws()
  const worker = useMemo(() => workerClient(extra.workerUrl, fetcher), [])

  useEffect(() => {
    void (async () => setCircles(JSON.parse((await store.getItem(CIRCLES_KEY)) ?? '[]')))()
  }, [])

  // The wallet's session key, whenever the wallet changes (it is restored at launch).
  useEffect(() => {
    if (address) void loadSession(store, chainConfig.program, address, now()).then(setSession)
  }, [address])

  const login = useCallback(async () => {
    setBusy('Connecting your wallet')
    setError(null)
    signInPending.current = true
    try {
      await connect()
    } catch (e) {
      signInPending.current = false
      setError(e instanceof Error ? e.message : 'The wallet did not connect.')
      setBusy(null)
    }
  }, [connect])

  // Privy's step, in the render where the new connection shows: wallet-ui's
  // signMessages then carries its token, so the wallet asks only to sign.
  useEffect(() => {
    if (!signInPending.current || !address) return
    signInPending.current = false
    void (async () => {
      try {
        // Privy keeps the signed-in user: it takes a message of its own making.
        const { message } = await generateMessage({ wallet: { address }, from: SIWS })
        const signature = signatureOf(await signMessages(new TextEncoder().encode(message)))
        await untilActive()
        await loginWithSiws({
          message,
          signature: fromUint8Array(signature),
          wallet: { walletClientType: 'mobile_wallet_adapter', connectorType: 'mobile_wallet_adapter' },
        })
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Privy did not sign you in.')
      } finally {
        setBusy(null)
      }
    })()
  }, [address, generateMessage, signMessages, loginWithSiws])

  const logout = useCallback(async () => {
    if (wallet) await forgetSession(store, wallet.address)
    await privy.logout()
    await disconnect()
    setSession(null)
    token.current = null
  }, [wallet, privy, disconnect])

  const sessionFor = useCallback(async () => {
    if (!wallet) throw new Error('Connect your wallet first.')
    const result = await ensureSession(store, chainConfig.program, wallet.address, now())
    setSession(result.session)
    return result
  }, [wallet])

  // `using`: the key `act` signs with, which may be newer than this render's
  // `session` (a screen renews it and sends in one go), so the token is that
  // key's.
  const rpcs = useCallback(
    async (using?: SessionKey): Promise<Rpcs> => {
      if (!chainConfig.validator) return { l1, rollup: l1 }
      if (!extra.rollupLogin) return { l1, rollup: rollupRpc(extra.rollupRpcUrl) }
      // The private rollup wants a token; the session key signs for it. Reading
      // without a session falls back to mainnet's committed copy.
      const key = using ?? session
      if (!key) return { l1, rollup: l1 }
      if (!tokenFresh(token.current, now()) || tokenKey.current !== key.key.address) {
        token.current = await teeLogin(fetcher, extra.rollupRpcUrl, key.key)
        tokenKey.current = key.key.address
      }
      return { l1, rollup: rollupRpc(teeRpcUrl(extra.rollupRpcUrl, token.current.token)) }
    },
    [session],
  )

  const act = useCallback(
    async (steps: Step[], using?: SessionKey) => {
      if (!wallet) {
        setError('Connect your wallet first.')
        return false
      }
      setError(null)
      try {
        const signers = {
          // Mainnet: the phone wallet signs and sends (Mobile Wallet Adapter
          // 2.0's required method); the app waits for it once back in front.
          // Sign-only is there for a wallet that has no sign-and-send.
          wallet: {
            address: wallet.address,
            signAndSend: async (transaction: Transaction, minContextSlot: bigint) => {
              const signature = await signAndSendTransactions(transaction, minContextSlot)
              await untilActive()
              return signature
            },
            signOnly: walletSigner(wallet.address, async (transaction) => {
              const signed = await signTransactions(transaction)
              await untilActive()
              return signed
            }),
          },
          session: (using ?? session) ? keyPairSigner((using ?? session)!.key) : noSigner,
        }
        await run(await rpcs(using), chainConfig, signers, steps, (step) => setBusy(step.label))
        return true
      } catch (e) {
        setError(e instanceof Error ? e.message : 'That did not go through.')
        return false
      } finally {
        setBusy(null)
      }
    },
    [wallet, session, rpcs, signAndSendTransactions, signTransactions],
  )

  const remember = useCallback(
    async (circle: Address) => {
      const next = circles.includes(circle) ? circles : [...circles, circle]
      setCircles(next)
      await store.setItem(CIRCLES_KEY, JSON.stringify(next))
    },
    [circles],
  )

  const signText = useCallback(
    async (text: string) => {
      if (!wallet) throw new Error('Connect your wallet first.')
      const signed = await signMessages(new TextEncoder().encode(text))
      await untilActive()
      return signatureOf(signed)
    },
    [wallet, signMessages],
  )

  const turnOnPush = useCallback(async () => {
    if (!wallet || !session) return false
    return enablePush(notifications, worker, store, wallet.address, session.key)
  }, [wallet, session, worker])

  const value: App = {
    wallet,
    session,
    circles,
    busy,
    error,
    login,
    logout,
    sessionFor,
    rpcs,
    act,
    remember,
    signText,
    turnOnPush,
    worker,
    clearError: () => setError(null),
  }
  return <Context.Provider value={value}>{children}</Context.Provider>
}

/** A circle, read again every few seconds while the screen is open; on a failed read the last one stays. */
export function useCircle(address: Address | null, everyMs = 4_000) {
  const { wallet, rpcs } = useApp()
  const query = useQuery({
    queryKey: ['circle', address, wallet?.address ?? null],
    queryFn: async () => readCircle(await rpcs(), chainConfig, address!, wallet?.address ?? null),
    enabled: !!address,
    refetchInterval: everyMs,
  })
  return { view: query.data ?? null, missing: query.data === null, refresh: () => void query.refetch() }
}

/** The wallet's repayment record (mainnet): `null` until it has one. */
export function useRecord() {
  const { wallet, rpcs } = useApp()
  return useQuery({
    queryKey: ['record', wallet?.address ?? null],
    queryFn: async () => readRecord(await rpcs(), chainConfig, wallet!.address),
    enabled: !!wallet,
  })
}

/** The current unix time, once a second, for countdowns. */
export function useNow() {
  const [time, setTime] = useState(now())
  useEffect(() => {
    const timer = setInterval(() => setTime(now()), 1_000)
    return () => clearInterval(timer)
  }, [])
  return time
}

export { rollupActor }
