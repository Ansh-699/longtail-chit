/**
 * The web demo's stand-in for @wallet-ui/react-native-kit: the fixture's
 * organiser is connected (its second member with `?bidding`, as
 * demo/platform.ts sets the round up), and nothing signs.
 */
import React from "react";

import fixture from "../../clients/chit/fixtures/chit.json";

const bidding = new URLSearchParams(globalThis.location?.search ?? "").has("bidding");
const account = { address: bidding ? fixture.inputs.member1 : fixture.inputs.organiser };
const refuse = async () => {
  throw new Error("The web demo has no wallet.");
};
const wallet = { account, connect: refuse, disconnect: async () => {}, signMessages: refuse, signTransactions: refuse };

export const MobileWalletProvider = ({ children }: { children: React.ReactNode }) => <>{children}</>;
export const useMobileWallet = () => wallet;
export const createSolanaDevnet = (url: string) => ({ id: "solana:devnet", label: "Devnet", url });
export const createSolanaMainnet = (url: string) => ({ id: "solana:mainnet", label: "Mainnet", url });
export const fromUint8Array = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
