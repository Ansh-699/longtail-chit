/**
 * Privy sign-in, for a build that names a Privy app (`extra.privyAppId` and
 * `extra.privyClientId`). The devnet build names none, so this never mounts
 * there and connecting the wallet is the whole sign-in. As in
 * sample-expo-kit-privy: once the wallet is connected it signs Privy's own
 * Sign-In-With-Solana message, and disconnecting it signs out of Privy.
 */
import { useLoginWithSiws, usePrivy } from '@privy-io/expo'
import { fromUint8Array, useMobileWallet } from '@wallet-ui/react-native-kit'
import { useEffect, useRef } from 'react'

import { signatureOf, SIWS } from '../../core/wallet.ts'
import { untilActive } from './platform.ts'

export function PrivyLogin() {
  const { account, signMessages } = useMobileWallet()
  const { user, isReady, logout } = usePrivy()
  const { generateMessage, login } = useLoginWithSiws()
  const address = account?.address ?? null
  const asked = useRef<string | null>(null)
  useEffect(() => {
    if (!isReady) return
    if (!address) {
      asked.current = null
      if (user) void logout()
      return
    }
    // Once per connection: a refused prompt is not asked again until the wallet reconnects.
    if (user || asked.current === address) return
    asked.current = address
    void (async () => {
      try {
        // Privy keeps the signed-in user: it takes a message of its own making.
        const { message } = await generateMessage({ wallet: { address }, from: SIWS })
        const signature = signatureOf(await signMessages(new TextEncoder().encode(message)))
        await untilActive()
        await login({
          message,
          signature: fromUint8Array(signature),
          wallet: { walletClientType: 'mobile_wallet_adapter', connectorType: 'mobile_wallet_adapter' },
        })
      } catch {
        // The wallet stays connected; nothing in the app waits on Privy.
      }
    })()
  }, [address, user, isReady, logout, generateMessage, signMessages, login])
  return null
}
