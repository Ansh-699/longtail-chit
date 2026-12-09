/**
 * Push messages on the phone: get the device's FCM token, register it with
 * the Worker under the wallet (signed by the session key), and turn a
 * tapped message into the screen to open. The notification library is
 * passed in (`expo-notifications` in the app).
 */
import type { Address, KeyPairSigner } from "@solana/kit";

import type { SecureStore } from "./session.ts";
import type { WorkerClient } from "./worker.ts";

export interface Notifications {
  /** Asks the user once; true when messages may be shown. */
  requestPermission(): Promise<boolean>;
  /** The device's Firebase Cloud Messaging token. */
  deviceToken(): Promise<string>;
}

const registeredKey = (wallet: string) => `chit.push.${wallet}`;

/**
 * Registers this device for `wallet`'s messages unless it already is.
 * Returns false when the user said no. Needs the session to be open on
 * chain: call it after the transaction that carried `open_session` landed.
 */
export async function enablePush(notifications: Notifications, worker: WorkerClient, store: SecureStore, wallet: Address, session: KeyPairSigner): Promise<boolean> {
  if (!(await notifications.requestPermission())) return false;
  const device = await notifications.deviceToken();
  // The token changes rarely; the session key changes monthly. Register again when either did.
  const mark = `${device}|${session.address}`;
  if ((await store.getItem(registeredKey(wallet))) === mark) return true;
  await worker.registerDevice(wallet, session, device);
  await store.setItem(registeredKey(wallet), mark);
  return true;
}

/** The route a tapped message opens: the circle it is about. */
export function routeFor(data: Record<string, unknown> | null | undefined): string | null {
  const circle = data?.circle;
  return typeof circle === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(circle) ? `/circle/${circle}` : null;
}
