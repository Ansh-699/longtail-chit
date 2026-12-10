/**
 * The platform modules the logic in `core/` is handed: secure storage,
 * hashing, notifications, and the build's configuration. This is the only
 * file that imports them. The phone wallet is the template's
 * `@wallet-ui/react-native-kit`, used through `useMobileWallet()` in
 * `app.tsx`; `polyfill.js` (the template's, with the Privy sample's text
 * encoding) installs react-native-quick-crypto as `crypto` before anything
 * else loads.
 */
import { install } from "@solana/webcrypto-ed25519-polyfill";
import { address, createSolanaRpc, type Address } from "@solana/kit";
import type { Sha256 } from "chit-client";
import Constants from "expo-constants";
import * as Crypto from "expo-crypto";
import * as ExpoNotifications from "expo-notifications";
import * as ExpoSecureStore from "expo-secure-store";
import { AppState } from "react-native";

import type { ChainConfig } from "../../core/chain.ts";
import type { Notifications } from "../../core/push.ts";
import type { SecureStore } from "../../core/session.ts";

// The session key is an Ed25519 key made on the phone; this guarantees
// WebCrypto can make and use one whatever the crypto module provides.
install();

export const store: SecureStore = {
  getItem: (key) => ExpoSecureStore.getItemAsync(key),
  setItem: (key, value) => ExpoSecureStore.setItemAsync(key, value),
  deleteItem: (key) => ExpoSecureStore.deleteItemAsync(key),
};

// Copied into its own ArrayBuffer: TypeScript 6 types `digest` for those only.
export const sha256: Sha256 = async (bytes) => new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, new Uint8Array(bytes)));

export const notifications: Notifications = {
  async requestPermission() {
    const current = await ExpoNotifications.getPermissionsAsync();
    return current.granted || (await ExpoNotifications.requestPermissionsAsync()).granted;
  },
  // The native Firebase token, which is what the Worker sends to.
  deviceToken: async () => (await ExpoNotifications.getDevicePushTokenAsync()).data as string,
};

/**
 * Resolves once this app is in front again. From the template: Android
 * blocks the app's network access while the wallet is in front, so
 * nothing is sent until the wallet has handed back.
 */
export function untilActive(): Promise<void> {
  if (AppState.currentState === "active") return Promise.resolve();
  return new Promise((resolve) => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      subscription.remove();
      resolve();
    });
  });
}

interface Extra {
  cluster: "solana:devnet" | "solana:mainnet";
  programId: string;
  validator: string;
  l1RpcUrl: string;
  rollupRpcUrl: string;
  rollupLogin: boolean;
  workerUrl: string;
  usdcMint: string;
  practiceMint: string;
  privyAppId: string;
  privyClientId: string;
}
export const extra = Constants.expoConfig?.extra as Extra;

const optional = (value: string): Address | null => (value ? address(value) : null);

/** The program and mints this build talks to (`app.json` `extra`, set per EAS profile). */
export const chainConfig: ChainConfig = {
  program: address(extra.programId),
  validator: optional(extra.validator),
  usdcMint: address(extra.usdcMint),
  practiceMint: address(extra.practiceMint),
  cluster: extra.cluster,
};

export const l1 = createSolanaRpc(extra.l1RpcUrl);
export const rollupRpc = (url: string) => createSolanaRpc(url);
export const fetcher = (input: string, init?: RequestInit) => fetch(input, init);
