/**
 * The website's stand-in for `src/lib/platform.ts`, used only when the app
 * is bundled for the web with CHIT_WEB=1 (see metro.config.js).
 *
 * The website is read-only. It reads the same Solana devnet deployment the
 * Android build talks to (`app.json` `extra`, all public) straight from the
 * browser: the two public devnet RPCs, MagicBlock's rollup and Chit's
 * devnet service. It has no wallet, signs nothing and sends nothing;
 * circles are joined from the Android app. Only the simulated tutorial
 * keeps anything, in this browser's localStorage.
 */
import {
  address,
  createDefaultRpcTransport,
  createSolanaRpc,
  createSolanaRpcFromTransport,
  type Address,
  type Rpc,
  type SolanaRpcApi,
} from '@solana/kit'
import type { Sha256 } from 'chit-client'

import app from '../app.json'
import type { ChainConfig } from '../core/chain.ts'
import type { Notifications } from '../core/push.ts'
import type { SecureStore } from '../core/session.ts'
import { withFallback } from '../core/transport.ts'

/** The same deployment as the devnet APK: one source, `app.json`. */
export const extra = app.expo.extra as typeof app.expo.extra & { cluster: 'solana:devnet' | 'solana:mainnet' }

/** Nothing on the website signs or sends. */
export const readOnly = true
/** The website always has its deployment: it ships with `app.json`. */
export const configured = true

/** Where the app's source and its Android build workflow are. Its releases page lists the published builds. */
export const sourceUrl = 'https://github.com/Ansh-699/longtail-chit'

const optional = (value: string): Address | null => (value ? address(value) : null)
export const chainConfig: ChainConfig = {
  program: address(extra.programId),
  validator: optional(extra.validator),
  usdcMint: address(extra.usdcMint),
  practiceMint: address(extra.practiceMint),
  cluster: extra.cluster,
}

const transport = (url: string) => createDefaultRpcTransport({ url })
/** Solana: the first endpoint, and the second for a request the first could not serve (`core/transport.ts`). */
export const l1: Rpc<SolanaRpcApi> = createSolanaRpcFromTransport(
  withFallback(transport(extra.l1RpcUrl), transport(extra.l1RpcFallbackUrl)),
)
/** Phone wallets send through the cluster's public endpoint. The website has no wallet, so it has none. */
export const walletL1 = undefined
export const rollupRpc = (url: string): Rpc<SolanaRpcApi> => createSolanaRpc(url)
export const fetcher = (input: string, init?: RequestInit) => fetch(input, init)

// Only the simulated tutorial and its display currency are kept, in this browser.
const memory = new Map<string, string>()
const kept = (key: string) => key.startsWith('chit.practice.')
export const store: SecureStore = {
  getItem: async (key) => (kept(key) ? localStorage.getItem(key) : (memory.get(key) ?? null)),
  setItem: async (key, value) => (kept(key) ? localStorage.setItem(key, value) : void memory.set(key, value)),
  deleteItem: async (key) => (kept(key) ? localStorage.removeItem(key) : void memory.delete(key)),
}
export const practiceStore = store

export const sha256: Sha256 = async (bytes) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
export const notifications: Notifications = { requestPermission: async () => false, deviceToken: async () => '' }
export const untilActive = async () => {}
export const clearDue = async () => {}
export const clearReminders = async () => {}
export const setReminder = async () => {}

export type { Address }
