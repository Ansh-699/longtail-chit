/**
 * The web demo's stand-in for `src/lib/platform.ts`, used only when the app is
 * bundled for the web with CHIT_DEMO=1 (see metro.config.js), to take the
 * README's screenshots without a phone, a wallet or a cluster.
 *
 * Every account it serves is one the Chit program wrote in its LiteSVM run
 * (clients/chit/fixtures/chit.json), unchanged except that its times are
 * moved to the present so countdowns read sensibly. The connected wallet
 * is the fixture's organiser; it signs nothing.
 *
 * `?bidding` in the URL shows round 2 open instead, as the fixture's second
 * member (who has not won) sees it: the round's phase, open time, pot,
 * paid rounds and `Live.round` are set as `tick` would set them.
 */
import { address, type Address, type Rpc, type SolanaRpcApi } from '@solana/kit'
import { fromHex, LAYOUTS, type Sha256 } from 'chit-client'

import fixture from '../../clients/chit/fixtures/chit.json'
import type { ChainConfig } from '../core/chain.ts'
import type { Notifications } from '../core/push.ts'
import type { SecureStore } from '../core/session.ts'

const now = Math.floor(Date.now() / 1000)
const { inputs, pdas } = fixture
/** The fixture's clock started at 1,000,000: round 2 opens about 100 s from now. */
const shift = BigInt(now - 1_000_000 - 500)

function shifted(hex: string, offsets: number[], by: bigint): Uint8Array {
  const bytes = fromHex(hex)
  const view = new DataView(bytes.buffer)
  for (const at of offsets) view.setBigInt64(at, view.getBigInt64(at, true) + by, true)
  return bytes
}
const c = LAYOUTS.Circle.fields
const circle = shifted(fixture.samples.circle.hex, [c.start_at, c.round_open_at, c.fill_deadline], shift)
const live = fromHex(fixture.samples.live.hex)
const bidding = new URLSearchParams(globalThis.location?.search ?? '').has('bidding')
if (bidding) {
  const view = new DataView(circle.buffer)
  circle[c.phase] = 1
  view.setBigInt64(c.round_open_at, BigInt(now - 60), true)
  view.setBigUint64(c.pot, 300_000_000n, true)
  for (let seat = 0; seat < 3; seat++) circle[c.seat + seat * LAYOUTS.Seat.size + LAYOUTS.Seat.fields.paid_round] = 2
  live[LAYOUTS.Live.fields.round] = 2
}
// Reference values posted 30 s ago: fresh, as chitd keeps them.
const slots = Array.from({ length: 16 }, (_, i) => LAYOUTS.Ref.fields.slots + i * LAYOUTS.RefSlot.size + 16)
const ref = shifted(fixture.samples.ref.hex, slots, BigInt(now - 30 - 1_000_000))

const accounts = new Map<string, Uint8Array>([
  [pdas.circle, circle],
  [pdas.sponsor, fromHex(fixture.samples.sponsor.hex)],
  [pdas.receipt, fromHex(fixture.samples.receipt.hex)],
  [pdas.record, fromHex(fixture.samples.record.hex)],
  [pdas.live, live],
  [pdas.ref, ref],
])
const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(''))

/** Local mode, one layer: `getMultipleAccounts` from the map above. */
export const offlineOnly = false
export const l1 = {
  getMultipleAccounts: (keys: string[]) => ({
    send: async () => ({
      value: keys.map((key) =>
        accounts.has(key)
          ? { data: [toBase64(accounts.get(key)!), 'base64'], lamports: 1_000_000n, owner: fixture.programId }
          : null,
      ),
    }),
  }),
} as unknown as Rpc<SolanaRpcApi>
export const rollupRpc = (_url: string) => l1

// The connected wallet is demo/wallet-ui.tsx's.
const memory = new Map<string, string>([
  ['chit.circles.' + (bidding ? inputs.member1 : inputs.organiser), JSON.stringify([pdas.circle])],
])
export const store: SecureStore = {
  getItem: async (key) => (key.startsWith('chit.practice.') ? localStorage.getItem(key) : (memory.get(key) ?? null)),
  setItem: async (key, value) =>
    key.startsWith('chit.practice.') ? localStorage.setItem(key, value) : void memory.set(key, value),
  deleteItem: async (key) =>
    key.startsWith('chit.practice.') ? localStorage.removeItem(key) : void memory.delete(key),
}

export const practiceStore = store

export const sha256: Sha256 = async (bytes) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
export const notifications: Notifications = { requestPermission: async () => false, deviceToken: async () => '' }
export const untilActive = async () => {}

export const extra = {
  cluster: 'solana:devnet' as const,
  programId: fixture.programId,
  validator: '',
  l1RpcUrl: '',
  rollupRpcUrl: '',
  rollupLogin: false,
  workerUrl: '',
  usdcMint: inputs.usdcMint,
  practiceMint: inputs.practiceMint,
  privyAppId: '',
  privyClientId: '',
}

export const chainConfig: ChainConfig = {
  program: address(fixture.programId),
  validator: null,
  usdcMint: address(inputs.usdcMint),
  practiceMint: address(inputs.practiceMint),
  cluster: extra.cluster,
}

/** The Worker is not part of the demo. */
export const fetcher = async (_input: string, _init?: RequestInit) =>
  new Response(JSON.stringify({ error: 'the web demo has no Worker' }), { status: 503 })

export type { Address }

export const clearDue = async () => {}
export const previewOnly = true
export const clearReminders = async () => {}
export const setReminder = async () => {}
