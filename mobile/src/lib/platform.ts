/**
 * The platform modules the logic in `core/` is handed: secure storage,
 * hashing, notifications, and the build's configuration. This is the only
 * file that imports them. The phone wallet is the template's
 * `@wallet-ui/react-native-kit`, used through `useMobileWallet()` in
 * `app.tsx`; `polyfill.js` (the template's, with the Privy sample's text
 * encoding) installs react-native-quick-crypto as `crypto` before anything
 * else loads.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import { install } from '@solana/webcrypto-ed25519-polyfill'
import {
  address,
  createDefaultRpcTransport,
  createSolanaRpc,
  createSolanaRpcFromTransport,
  type Address,
} from '@solana/kit'
import type { Sha256 } from 'chit-client'
import Constants from 'expo-constants'
import * as Crypto from 'expo-crypto'
import * as ExpoNotifications from 'expo-notifications'
import { AndroidImportance } from 'expo-notifications'
import * as ExpoSecureStore from 'expo-secure-store'
import { AppState } from 'react-native'

import type { ChainConfig } from '../../core/chain.ts'
import type { Notifications } from '../../core/push.ts'
import type { SecureStore } from '../../core/session.ts'
import { withFallback } from '../../core/transport.ts'

// The session key is an Ed25519 key made on the phone; this guarantees
// WebCrypto can make and use one whatever the crypto module provides.
install()

export const store: SecureStore = {
  getItem: (key) => ExpoSecureStore.getItemAsync(key),
  setItem: (key, value) => ExpoSecureStore.setItemAsync(key, value),
  deleteItem: (key) => ExpoSecureStore.deleteItemAsync(key),
}

// Only the simulated tutorial and its display preference may leave SecureStore.
const practiceKey = (key: string) => key === 'chit.practice.v1' || key === 'chit.practice.currency'
export const practiceStore: SecureStore = {
  async getItem(key) {
    if (!practiceKey(key)) throw new Error('Invalid practice key')
    return (await AsyncStorage.getItem(key)) ?? store.getItem(key)
  },
  async setItem(key, value) {
    if (!practiceKey(key)) throw new Error('Invalid practice key')
    await AsyncStorage.setItem(key, value)
    if ((await AsyncStorage.getItem(key)) !== value) throw new Error('Practice save failed')
  },
  async deleteItem(key) {
    if (!practiceKey(key)) throw new Error('Invalid practice key')
    await store.deleteItem(key)
    await AsyncStorage.removeItem(key)
  },
}

// Copied into its own ArrayBuffer: TypeScript 6 types `digest` for those only.
export const sha256: Sha256 = async (bytes) =>
  new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, new Uint8Array(bytes)))

export const notifications: Notifications = {
  async requestPermission() {
    const current = await ExpoNotifications.getPermissionsAsync()
    return current.granted || (await ExpoNotifications.requestPermissionsAsync()).granted
  },
  // The native Firebase token, which is what the Worker sends to.
  deviceToken: async () => (await ExpoNotifications.getDevicePushTokenAsync()).data as string,
}

/**
 * Resolves once this app is in front again. From the template: Android
 * blocks the app's network access while the wallet is in front, so
 * nothing is sent until the wallet has handed back.
 */
export function untilActive(): Promise<void> {
  if (AppState.currentState === 'active') return Promise.resolve()
  return new Promise((resolve) => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return
      subscription.remove()
      resolve()
    })
  })
}

/** The build's configuration (`app.json` `extra`). All of it is public. */
interface Extra {
  cluster: 'solana:devnet' | 'solana:mainnet'
  programId: string
  validator: string
  l1RpcUrl: string
  /** Asked when `l1RpcUrl` cannot answer. Also the cluster's public endpoint, which phone wallets send through. */
  l1RpcFallbackUrl: string
  rollupRpcUrl: string
  rollupLogin: boolean
  /** Unit prices and the devnet faucet. */
  workerUrl: string
  /** `chitd`: the open table, its bots and the price feed's state. */
  serviceUrl: string
  usdcMint: string
  practiceMint: string
  /** The service key: a table it organises is "hosted by Chit's devnet service". */
  hostAddress: string
  /** Where "Return test funds" sends the test tokens and the SOL. */
  faucetAddress: string
  privyAppId: string
  privyClientId: string
  features: { seekerCircles: boolean; push: boolean }
}
export const extra = Constants.expoConfig?.extra as Extra

/** True when the build names everything a circle on this cluster needs. Without it the app shows one screen that says so. */
export const configured = [
  extra.programId,
  extra.validator,
  extra.practiceMint,
  extra.l1RpcUrl,
  extra.rollupRpcUrl,
  extra.workerUrl,
  extra.serviceUrl,
].every(Boolean)
const unavailable = '11111111111111111111111111111111'
const optional = (value: string): Address | null => (value ? address(value) : null)

/** The program and mints this build talks to. */
export const chainConfig: ChainConfig = {
  program: address(extra.programId || unavailable),
  validator: optional(extra.validator),
  usdcMint: address(extra.usdcMint || unavailable),
  practiceMint: address(extra.practiceMint || unavailable),
  cluster: extra.cluster,
}

const transport = (url: string) => createDefaultRpcTransport({ url })
/** Solana: the first endpoint, and the second for a request the first could not serve. */
export const l1 = createSolanaRpcFromTransport(
  extra.l1RpcFallbackUrl
    ? withFallback(transport(extra.l1RpcUrl), transport(extra.l1RpcFallbackUrl))
    : transport(extra.l1RpcUrl),
)
/**
 * Where a phone wallet sends: the cluster's public endpoint (Solana Mobile's
 * Fake Wallet uses exactly this one). A transaction the wallet sends takes
 * its blockhash and minimum slot from here (`run`, `forWalletSend`).
 */
export const walletL1 = extra.l1RpcFallbackUrl ? createSolanaRpc(extra.l1RpcFallbackUrl) : undefined
export const rollupRpc = (url: string) => createSolanaRpc(url)
export const fetcher = (input: string, init?: RequestInit) => fetch(input, init)

export { clearDue } from '../widgets/NextDue.tsx'

const reminderPrefix = 'chit.next.'
const channelId = 'chit-reminders'
export async function setReminder(circle: Address, reminder: { at: number; text: string } | null) {
  const identifier = reminderPrefix + circle
  if (!reminder) return ExpoNotifications.cancelScheduledNotificationAsync(identifier)
  await ExpoNotifications.setNotificationChannelAsync(channelId, {
    name: 'Circle reminders',
    importance: AndroidImportance.DEFAULT,
  })
  if (!(await notifications.requestPermission())) throw new Error('Allow Chit notifications in Android settings first.')
  if (reminder.at <= Date.now() / 1000) throw new Error('This reminder time has passed. Refresh the schedule.')
  await ExpoNotifications.scheduleNotificationAsync({
    identifier,
    content: { title: 'Chit', body: reminder.text, data: { circle } },
    trigger: {
      type: ExpoNotifications.SchedulableTriggerInputTypes.DATE,
      date: new Date(reminder.at * 1000),
      channelId,
    },
  })
}

export async function clearReminders() {
  const pending = await ExpoNotifications.getAllScheduledNotificationsAsync()
  await Promise.all(
    pending
      .filter((item) => item.identifier.startsWith(reminderPrefix))
      .map((item) => ExpoNotifications.cancelScheduledNotificationAsync(item.identifier)),
  )
}
