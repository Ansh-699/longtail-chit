/**
 * The phone wallet's part in what the app sends. Mobile Wallet Adapter is
 * the template's `@wallet-ui/react-native-kit` (`useMobileWallet()`); its
 * functions are passed in, so nothing here needs a device to type-check.
 * The wallet signs mainnet transactions only: creating and joining a
 * circle, deposits, opening a session.
 *
 * Signing in is Privy's Sign-In-With-Solana: Privy writes the message (it
 * carries Privy's nonce) and the wallet signs it as a message.
 */
import { getTransactionDecoder, getTransactionEncoder, type Address, type Transaction } from "@solana/kit";
import type { SigningWallet } from "rollup-kit-web";

/** Where Privy's sign-in message says it comes from: the app's own scheme, as sample-expo-kit-privy does. */
export const SIWS = { domain: "chit", uri: "chit://privy-login" };

/** `signTransactions` of `useMobileWallet()`, for one transaction. */
export type SignTransactions = (transaction: Transaction) => Promise<Transaction>;

/**
 * The wallet as rollup-kit's signer for mainnet: wire bytes in, the same
 * transaction with the wallet's signature out. rollup-kit's `execute`
 * then sends it, sends it again while unconfirmed, and explains a failure.
 */
export function walletSigner(address: Address, signTransactions: SignTransactions): SigningWallet {
  return {
    address,
    signTransaction: async (bytes) => new Uint8Array(getTransactionEncoder().encode(await signTransactions(getTransactionDecoder().decode(bytes)))),
  };
}

/** A signed message as a wallet returns it, the message followed by its 64-byte signature (some return the signature alone): the signature. */
export const signatureOf = (signed: Uint8Array) => signed.slice(-64);
