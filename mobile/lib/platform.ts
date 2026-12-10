/**
 * The platform modules the logic in `core/` is handed: secure storage,
 * hashing, notifications, the phone wallet, and the build's configuration.
 * This is the only file that imports them. Type-checked against the
 * installed packages (`pnpm typecheck` in mobile/); never run on a device.
 */
import "react-native-get-random-values";
import { install } from "@solana/webcrypto-ed25519-polyfill";
import { transact } from "@solana-mobile/mobile-wallet-adapter-protocol";
import { address, createSolanaRpc, type Address } from "@solana/kit";
import type { Sha256 } from "chit-client";
import Constants from "expo-constants";
import * as Crypto from "expo-crypto";
import * as ExpoNotifications from "expo-notifications";
import * as ExpoSecureStore from "expo-secure-store";

import type { ChainConfig } from "../core/chain.ts";
import type { Notifications } from "../core/push.ts";
import type { SecureStore } from "../core/session.ts";
import type { Transact } from "../core/wallet.ts";

// Hermes has no Ed25519 in WebCrypto; @solana/kit needs it for the session key.
install();

export const store: SecureStore = {
  getItem: (key) => ExpoSecureStore.getItemAsync(key),
  setItem: (key, value) => ExpoSecureStore.setItemAsync(key, value),
  deleteItem: (key) => ExpoSecureStore.deleteItemAsync(key),
};

export const sha256: Sha256 = async (bytes) => new Uint8Array(await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes));

export const notifications: Notifications = {
  async requestPermission() {
    const current = await ExpoNotifications.getPermissionsAsync();
    return current.granted || (await ExpoNotifications.requestPermissionsAsync()).granted;
  },
  // The native Firebase token, which is what the Worker sends to.
  deviceToken: async () => (await ExpoNotifications.getDevicePushTokenAsync()).data as string,
};

export const mwa = transact as unknown as Transact;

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
