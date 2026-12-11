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
 * wallet to sign and send (`sendWithWallet`), and signs only (rollup-kit's
 * `execute` then sends) just where a wallet answers that it has no
 * sign-and-send method.
 *
 * Signing in is Privy's Sign-In-With-Solana: Privy writes the message (it
 * carries Privy's nonce) and the wallet signs it as a message.
 */
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getBase58Decoder,
  getTransactionDecoder,
  getTransactionEncoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type Rpc,
  type SignatureBytes,
  type SolanaRpcApi,
  type Transaction,
} from "@solana/kit";
import { execute, TxFailure, type Executed, type ExecuteOptions, type SigningWallet } from "rollup-kit-web";

/** Where Privy's sign-in message says it comes from: the app's own scheme, as sample-expo-kit-privy does. */
export const SIWS = { domain: "chit", uri: "chit://privy-login" };

/** `signTransactions` of `useMobileWallet()`, for one transaction. */
export type SignTransactions = (transaction: Transaction) => Promise<Transaction>;

/** `signAndSendTransactions` of `useMobileWallet()`, for one transaction: the wallet signs it, sends it and returns its signature. */
export type SignAndSendTransactions = (transaction: Transaction, minContextSlot: bigint) => Promise<SignatureBytes>;

/** The phone wallet for mainnet: it signs and sends; `signOnly` is only for a wallet without sign-and-send. */
export interface PhoneWallet {
  address: Address;
  signAndSend: SignAndSendTransactions;
  signOnly?: SigningWallet;
}

/**
 * JSON-RPC's "method not found": what a wallet that does not implement
 * `sign_and_send_transactions` answers (Mobile Wallet Adapter 1.x allowed
 * that). The protocol library throws it as an error with this `code`.
 */
export const METHOD_NOT_FOUND = -32601;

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

type KitRpc = Rpc<SolanaRpcApi>;

/**
 * Sends `instructions` as one mainnet transaction through the wallet's
 * sign-and-send, then waits on `rpc` until the cluster confirms it. The
 * wallet sends it with its own connection, no earlier than the slot the
 * blockhash was read at. Only a wallet that answers that it has no such
 * method (`METHOD_NOT_FOUND`) and offers `signOnly` signs instead, for
 * rollup-kit's `execute` to send.
 */
export async function sendWithWallet(rpc: KitRpc, wallet: PhoneWallet, instructions: readonly Instruction[], options: ExecuteOptions = {}): Promise<Executed> {
  const { context, value: blockhash } = await rpc.getLatestBlockhash().send();
  const message = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(wallet.address, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(blockhash, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
  );
  const started = performance.now();
  let signature: string;
  try {
    signature = getBase58Decoder().decode(await wallet.signAndSend(compileTransaction(message), context.slot));
  } catch (error) {
    if (!wallet.signOnly || (error as { code?: unknown })?.code !== METHOD_NOT_FOUND) throw error;
    return execute(rpc, wallet.signOnly, instructions, options);
  }
  return confirmed(rpc, signature, started, options);
}

/**
 * Polls until the cluster confirms `signature`, a transaction the wallet
 * sent; a failure is explained in the program's words. rollup-kit's
 * `sendSigned` does this only for bytes it sends itself, and the app never
 * holds the bytes the wallet sent (a kit gap, carried here).
 */
export async function confirmed(rpc: KitRpc, signature: string, started: number, options: Omit<ExecuteOptions, "chain" | "resendEvery"> = {}): Promise<Executed> {
  const { explain, pollMs = 250, timeoutMs = 60_000 } = options;
  for (let i = 0; i < Math.ceil(timeoutMs / pollMs); i++) {
    const { value } = await rpc.getSignatureStatuses([signature as never]).send();
    const status = value[0];
    if (status?.err) {
      const tx = await rpc
        .getTransaction(signature as never, { encoding: "json", maxSupportedTransactionVersion: 0, commitment: "confirmed" })
        .send()
        .catch(() => null);
      const why = explain?.(status.err) ?? explain?.((tx?.meta?.logMessages ?? []).join("\n")) ?? `The transaction failed: ${JSON.stringify(status.err, (_, v) => (typeof v === "bigint" ? v.toString() : v))}`;
      throw new TxFailure(why, signature);
    }
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return { signature, ms: Math.round(performance.now() - started) };
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  throw new TxFailure(`The wallet sent the transaction, but it was not confirmed within ${Math.round(timeoutMs / 1000)} seconds.`, signature);
}

/** A signed message as a wallet returns it, the message followed by its 64-byte signature (some return the signature alone): the signature. */
export const signatureOf = (signed: Uint8Array) => signed.slice(-64);
