/**
 * The website's stand-in for @wallet-ui/react-native-kit (Mobile Wallet
 * Adapter is Android only): no wallet is ever connected, and nothing signs.
 */
import React from 'react'

const refuse = async () => {
  throw new Error('The website is read-only. Connect a wallet in the Android app.')
}
const wallet = {
  account: null,
  connect: refuse,
  disconnect: async () => {},
  signMessages: refuse,
  signTransactions: refuse,
  signAndSendTransactions: refuse,
}

export const MobileWalletProvider = ({ children }: { children: React.ReactNode }) => <>{children}</>
export const useMobileWallet = () => wallet
export const createSolanaDevnet = (url: string) => ({ id: 'solana:devnet', label: 'Devnet', url })
export const createSolanaMainnet = (url: string) => ({ id: 'solana:mainnet', label: 'Mainnet', url })
export const fromUint8Array = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
