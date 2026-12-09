/**
 * The phone wallet, over Mobile Wallet Adapter. It signs mainnet
 * transactions only: creating and joining a circle, deposits, opening a
 * session. `transact` is passed in (`@solana-mobile/mobile-wallet-adapter-protocol-web3js`
 * in the app), so nothing here needs a device to type-check.
 *
 * Signing in is Sign-In-With-Solana inside the wallet's authorize step;
 * the signed message is what Privy takes to issue its session.
 */
import { getAddressDecoder, type Address } from "@solana/kit";
import { mobileWalletSigner, type MobileTransact, type MobileWallet, type SigningWallet } from "rollup-kit-web";

export const APP_IDENTITY = { name: "Chit", uri: "https://chit.ansht.in", icon: "favicon.png" };

/** What the wallet hands back when it authorises with a sign-in payload. */
interface SignInResult {
  address: string;
  signed_message: string;
  signature: string;
}
interface SignInWallet extends MobileWallet {
  authorize(input: Parameters<MobileWallet["authorize"]>[0] & { sign_in_payload?: { domain: string; statement: string; uri: string } }): Promise<Awaited<ReturnType<MobileWallet["authorize"]>> & { sign_in_result?: SignInResult }>;
  signMessages?(input: { addresses: string[]; payloads: string[] }): Promise<{ signed_payloads: string[] }>;
}
export type Transact = <T>(callback: (wallet: SignInWallet) => Promise<T>) => Promise<T>;

const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const toBase64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));

export interface Connected {
  address: Address;
  /** Lets the wallet skip its prompt next time. */
  authToken: string;
  /** Base64, as the wallet returned them; Privy's `loginWithSiws` takes both. */
  signIn: { message: string; signature: string } | null;
}

/** Mobile Wallet Adapter returns the account as base64 of its 32 bytes. */
export const accountAddress = (base64: string): Address => getAddressDecoder().decode(fromBase64(base64));

export const SIGN_IN = { domain: "chit.ansht.in", statement: "Sign in to Chit", uri: APP_IDENTITY.uri };

/**
 * Connects the wallet. With `signIn` the same prompt also signs a
 * Sign-In-With-Solana message of the wallet's making; a login that needs
 * its own message (Privy's carries a server nonce) connects without it and
 * asks for `signMessage` next.
 */
export async function connect(transact: Transact, chain: "solana:devnet" | "solana:mainnet", authToken?: string, signIn?: typeof SIGN_IN): Promise<Connected> {
  return transact(async (wallet) => {
    const result = await wallet.authorize({ identity: APP_IDENTITY, chain, auth_token: authToken, ...(signIn ? { sign_in_payload: signIn } : {}) });
    const account = result.accounts[0];
    if (!account) throw new Error("The wallet returned no account.");
    const signed = result.sign_in_result;
    return { address: accountAddress(account.address), authToken: result.auth_token, signIn: signed ? { message: signed.signed_message, signature: signed.signature } : null };
  });
}

/** The wallet as a transaction signer for mainnet. */
export function walletSigner(transact: Transact, connected: Connected, onAuthToken: (token: string) => void): SigningWallet {
  return mobileWalletSigner({ transact: transact as MobileTransact, address: connected.address, identity: APP_IDENTITY, authToken: connected.authToken, onAuthToken });
}

/** Has the wallet sign a text message (the Genesis Token check). One prompt. */
export async function signMessage(transact: Transact, connected: Connected, chain: "solana:devnet" | "solana:mainnet", text: string): Promise<Uint8Array> {
  return transact(async (wallet) => {
    const authorized = await wallet.authorize({ identity: APP_IDENTITY, chain, auth_token: connected.authToken });
    if (!wallet.signMessages) throw new Error("This wallet cannot sign messages.");
    const { signed_payloads } = await wallet.signMessages({ addresses: [authorized.accounts[0].address], payloads: [toBase64(new TextEncoder().encode(text))] });
    // The wallet returns the message followed by its 64-byte signature.
    return fromBase64(signed_payloads[0]).slice(-64);
  });
}
