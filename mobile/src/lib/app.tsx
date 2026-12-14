/**
 * App state: the connected wallet, its session key, both RPCs, the Worker
 * client, and `act`, which sends a list of steps and reports progress.
 * Everything it decides is in `core/`; this file only holds it for React.
 *
 * The wallet is the template's `useMobileWallet()` (Mobile Wallet Adapter
 * through @wallet-ui/react-native-kit), which keeps the authorization
 * between launches. Connecting it is the whole sign-in: `login` asks the
 * wallet to authorize and nothing else.
 */
import { isAddress, type Address, type Instruction, type Transaction } from '@solana/kit'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMobileWallet } from '@wallet-ui/react-native-kit'
import { closeSession } from 'chit-client'
import { keyPairSigner, noSigner, type Executed, type SessionKey } from 'rollup-kit-web'
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'

import {
  readCircle,
  readRecord,
  rollupActor,
  run,
  walletFunds,
  walletReceipts,
  type Rpcs,
  type Step,
} from '../../core/chain.ts'
import { appendLog, loadLog, WALLET_LOG, type Sent } from '../../core/log.ts'
import { enablePush } from '../../core/push.ts'
import { status as serviceStatus } from '../../core/service.ts'
import { ensureSession, forgetSession, loadSession } from '../../core/session.ts'
import { teeLogin, teeRpcUrl, tokenFresh, type TeeToken } from '../../core/tee.ts'
import { signatureOf, walletSigner } from '../../core/wallet.ts'
import { workerClient } from '../../core/worker.ts'
import {
  chainConfig,
  clearDue,
  clearReminders,
  extra,
  fetcher,
  l1,
  notifications,
  rollupRpc,
  store,
  untilActive,
  walletL1,
} from './platform.ts'

const CIRCLES_KEY = 'chit.circles.'
const listFor = async (owner: Address) => {
  const data: unknown = JSON.parse((await store.getItem(CIRCLES_KEY + owner)) ?? '[]')
  if (!Array.isArray(data)) throw Error('Saved circles could not be loaded. Reopen a circle using its invite link.')
  return data.filter((value): value is Address => typeof value === 'string' && isAddress(value))
}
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
  /**
   * Sends `steps` in order and returns what landed, or `null` when one failed (the reason is in `error`).
   * Rollup steps are signed by `session`, the stored one unless given (a new one from `sessionFor`).
   * Each step that lands is added to the log of `circle`, or to the wallet's own log without one.
   */
  act(steps: Step[], session?: SessionKey, circle?: Address): Promise<Executed[] | null>
  /** Adds transactions the app did not send itself (the faucet's) to a log: a circle's, or the wallet's own. */
  logSent(scope: string, entries: Sent[]): Promise<void>
  remember(circle: Address): Promise<void>
  restoreCircles(): Promise<number>
  revoke(key: Address): Promise<boolean>
  /** Forgets the session key kept on this phone, once its grant is closed on Solana. */
  dropSession(): Promise<void>
  signText(text: string): Promise<Uint8Array>
  turnOnPush(): Promise<boolean>
  worker: ReturnType<typeof workerClient>
  attempt(action: () => Promise<unknown>): void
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
  const client = useQueryClient()
  const { data: circles = [], error: listError } = useQuery({
    queryKey: ['circles', address],
    queryFn: () => listFor(address!),
    enabled: !!address,
    retry: false,
  })
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const running = useRef(false)
  const token = useRef<TeeToken | null>(null)
  const tokenKey = useRef<string | null>(null)
  const worker = useMemo(() => workerClient(extra.workerUrl, fetcher), [])

  // The wallet's session key, whenever the wallet changes (it is restored at launch).
  useEffect(() => {
    let active = true
    if (address)
      void loadSession(store, chainConfig.program, address, now())
        .then((key) => {
          if (active) setSession(key)
        })
        .catch(() => {
          if (active) setError('Could not read your session on this phone.')
        })
    return () => {
      active = false
    }
  }, [address])

  const login = useCallback(async () => {
    setBusy('Connecting your wallet')
    setError(null)
    try {
      await connect()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The wallet did not connect.')
    } finally {
      setBusy(null)
    }
  }, [connect])

  const logout = useCallback(async () => {
    if (wallet) await forgetSession(store, wallet.address)
    await clearDue()
    await clearReminders()
    await disconnect()
    setSession(null)
    token.current = null
    tokenKey.current = null
  }, [wallet, disconnect])

  const sessionFor = useCallback(async () => {
    if (!wallet) throw new Error('Connect your wallet first.')
    const result = await ensureSession(store, chainConfig.program, wallet.address, now(), l1)
    setSession(result.session)
    return result
  }, [wallet])

  // `using`: the key `act` signs with, which may be newer than this render's
  // `session` (a screen renews it and sends in one go), so the token is that
  // key's.
  const rpcs = useCallback(
    async (using?: SessionKey): Promise<Rpcs> => {
      if (!chainConfig.validator) return { l1, rollup: l1, wallet: walletL1 }
      if (!extra.rollupLogin) return { l1, rollup: rollupRpc(extra.rollupRpcUrl), wallet: walletL1 }
      // The private rollup wants a token; the session key signs for it. Reading
      // without a session falls back to mainnet's committed copy.
      const key = using ?? session
      if (!key) return { l1, rollup: l1, wallet: walletL1 }
      if (!tokenFresh(token.current, now()) || tokenKey.current !== key.key.address) {
        token.current = await teeLogin(fetcher, extra.rollupRpcUrl, key.key)
        tokenKey.current = key.key.address
      }
      return { l1, rollup: rollupRpc(teeRpcUrl(extra.rollupRpcUrl, token.current.token)), wallet: walletL1 }
    },
    [session],
  )

  const logSent = useCallback(
    async (scope: string, entries: Sent[]) => {
      if (!address || !entries.length) return
      // The transaction landed whether or not the phone could note it.
      const next = await appendLog(store, address, scope, entries).catch(() => null)
      if (next) client.setQueryData(['log', address, scope], next)
    },
    [address, client],
  )

  const act = useCallback(
    async (steps: Step[], using?: SessionKey, circle?: Address) => {
      if (!wallet) {
        setError('Connect your wallet first.')
        return null
      }
      setError(null)
      try {
        const signers = {
          // Solana: the phone wallet signs and sends (Mobile Wallet Adapter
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
        const endpoints = steps.some((s) => s.layer === 'rollup')
          ? await rpcs(using)
          : { l1, rollup: l1, wallet: walletL1 }
        const done: Executed[] = []
        // One at a time, so a step that landed is in the log even when the next one fails.
        for (const step of steps) {
          const [sent] = await run(endpoints, chainConfig, signers, [step], () => setBusy(step.label))
          done.push(sent)
          const layer = chainConfig.validator ? step.layer : 'l1'
          await logSent(circle ?? WALLET_LOG, [{ label: step.label, layer, signature: sent.signature, at: now() }])
        }
        return done
      } catch (e) {
        setError(e instanceof Error ? e.message : 'That did not go through.')
        return null
      } finally {
        setBusy(null)
      }
    },
    [wallet, session, rpcs, logSent, signAndSendTransactions, signTransactions],
  )

  const remember = useCallback(
    async (circle: Address) => {
      if (!address) return
      try {
        const previous = await listFor(address)
        const next = previous.includes(circle) ? previous : [...previous, circle]
        await store.setItem(CIRCLES_KEY + address, JSON.stringify(next))
        client.setQueryData(['circles', address], next)
      } catch {
        // A completed join must never look like a failed transaction.
        setError('Could not save this circle on the phone. Keep the invite link to reopen it.')
      }
    },
    [address, client],
  )

  const restoreCircles = async () => {
    if (!address) throw Error('Connect your wallet first.')
    const found = await walletReceipts(l1, chainConfig.program, address)
    const previous = await listFor(address).catch(() => circles)
    const next = Array.from(new Set([...previous, ...found]))
    if (!found.length) return 0
    await store.setItem(CIRCLES_KEY + address, JSON.stringify(next))
    client.setQueryData(['circles', address], next)
    return found.length
  }

  const dropSession = async () => {
    setSession(null)
    token.current = null
    tokenKey.current = null
    if (address) await forgetSession(store, address)
  }

  const revoke = async (key: Address) => {
    if (!address) return false
    const instruction = await closeSession(chainConfig.program, { owner: address, key })
    const ok = !!(await act([{ layer: 'l1', label: 'Revoke one-tap key', instructions: [instruction] }]))
    if (ok && key === session?.key.address) await dropSession()
    return ok
  }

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
    error: error ?? listError?.message ?? null,
    login,
    logout,
    sessionFor,
    rpcs,
    act,
    logSent,
    remember,
    restoreCircles,
    revoke,
    dropSession,
    signText,
    turnOnPush,
    worker,
    attempt: (action) => {
      if (running.current || busy) return
      running.current = true
      setBusy('Preparing')
      setError(null)
      void action()
        .catch((e) => setError(e instanceof Error ? e.message : 'Could not prepare this action.'))
        .finally(() => {
          running.current = false
          setBusy(null)
        })
    },
    clearError: () => setError(null),
  }
  return <Context.Provider value={value}>{children}</Context.Provider>
}

/** A circle, read again every few seconds while the screen is open; on a failed read the last one stays. */
export function useCircle(address: Address | null, everyMs = 4_000) {
  const { wallet, rpcs, session } = useApp()
  const query = useQuery({
    queryKey: ['circle', address, wallet?.address ?? null, session?.key.address ?? null],
    queryFn: async () => readCircle(await rpcs(), chainConfig, address!, wallet?.address ?? null),
    enabled: !!address,
    refetchInterval: everyMs,
  })
  return {
    view: query.data ?? null,
    missing: query.data === null,
    failed: query.isError,
    refresh: () => void query.refetch(),
  }
}

/** What the wallet holds on Solana: lamports and test-token atoms, read again every ten seconds. */
export function useFunds() {
  const { wallet } = useApp()
  return useQuery({
    queryKey: ['funds', wallet?.address ?? null],
    queryFn: () => walletFunds(l1, chainConfig, wallet!.address),
    enabled: !!wallet,
    refetchInterval: 10_000,
  })
}

/** `chitd` as it says it is: the open table, its bots, when a price last landed. Not healthy when it cannot be read. */
export function useService() {
  return useQuery({
    queryKey: ['service'],
    queryFn: () => serviceStatus(fetcher, extra.serviceUrl),
    refetchInterval: 15_000,
  }).data
}

/** The transactions this phone sent for `scope` (a circle's address, or the wallet's own log), newest first. */
export function useLog(scope: string = WALLET_LOG) {
  const { wallet } = useApp()
  return (
    useQuery({
      queryKey: ['log', wallet?.address ?? null, scope],
      queryFn: () => loadLog(store, wallet!.address, scope),
      enabled: !!wallet,
    }).data ?? []
  )
}

/** The wallet's repayment record (mainnet): `null` until it has one. */
export function useRecord() {
  const { wallet } = useApp()
  return useQuery({
    queryKey: ['record', wallet?.address ?? null],
    queryFn: async () => readRecord({ l1, rollup: l1 }, chainConfig, wallet!.address),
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
