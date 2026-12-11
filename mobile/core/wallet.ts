/**
 * The phone wallet's part in what the app sends. Mobile Wallet Adapter is
 * the template's `@wallet-ui/react-native-kit` (`useMobileWallet()`); its
 * functions are passed in, so nothing here needs a device to type-check.
 * The wallet signs and sends mainnet transactions only: creating and
 * joining a circle, deposits, opening a session.
 *
 * Mobile Wallet Adapter 2.0 makes `sign_and_send_transactions` the method
 * every wallet must offer; signing alone is optional, and the Seeker's
 * wallet may refuse it. So the app hands each mainnet transaction to the
 * wallet to sign and send (rollup-kit's `sendWithWallet`, through
 * `sender`), and signs only (rollup-kit's `execute` then sends) just where
 * a wallet answers that it has no sign-and-send method.
 *
 * Signing in is Privy's Sign-In-With-Solana: Privy writes the message (it
 * carries Privy's nonce) and the wallet signs it as a message.
 */
import { getTransactionDecoder, getTransactionEncoder, type Address, type SignatureBytes, type Transaction } from "@solana/kit";
import type { SendingWallet, SigningWallet } from "rollup-kit-web";

/** Where Privy's sign-in message says it comes from: the app's own scheme, as sample-expo-kit-privy does. */
export const SIWS = { domain: "chit", uri: "chit://privy-login" };

/** `signTransactions` of `useMobileWallet()`, for one transaction. */
export type SignTransactions = (transaction: Transaction) => Promise<Transaction>;

/** The phone wallet for mainnet: it signs and sends; `signOnly` is only for a wallet without sign-and-send. */
export interface PhoneWallet {
  address: Address;
  /** `signAndSendTransactions` of `useMobileWallet()`, for one transaction: the wallet signs it, sends it no earlier than `minContextSlot` and returns its signature. */
  signAndSend: (transaction: Transaction, minContextSlot: bigint) => Promise<SignatureBytes>;
  signOnly?: SigningWallet;
}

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

/** The phone wallet as rollup-kit's `SendingWallet`, for its `sendWithWallet`: the wire bytes go to the wallet's sign-and-send. */
export const sender = (wallet: PhoneWallet): SendingWallet => ({
  address: wallet.address,
  signAndSendTransaction: async (bytes, { minContextSlot }) => wallet.signAndSend(getTransactionDecoder().decode(bytes), minContextSlot),
});

/** A signed message as a wallet returns it, the message followed by its 64-byte signature (some return the signature alone): the signature. */
export const signatureOf = (signed: Uint8Array) => signed.slice(-64);
