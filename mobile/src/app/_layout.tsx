import '../global.css'
import { Platform } from 'react-native'

import { PrivyProvider } from '@privy-io/expo'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AppIdentity, createSolanaDevnet, createSolanaMainnet, MobileWalletProvider } from '@wallet-ui/react-native-kit'
import * as Notifications from 'expo-notifications'
import { Stack, useRouter } from 'expo-router'
import { useEffect } from 'react'

import { routeFor } from '../../core/push.ts'
import { NetworkProvider } from '../features/network/network-provider'
import { AppProvider } from '../lib/app.tsx'
import { color } from '../lib/theme.ts'
import { extra, offlineOnly, previewOnly } from '../lib/platform.ts'
import PracticeCircle from '../lib/PracticeCircle.tsx'

// One network: the cluster this build's program and mints live on (app.json `extra`, set per EAS profile).
const networks = [
  extra.cluster === 'solana:mainnet' ? createSolanaMainnet(extra.l1RpcUrl) : createSolanaDevnet(extra.l1RpcUrl),
]
export const identity: AppIdentity = { name: 'Chit', uri: 'https://chit.ansht.in', icon: 'favicon.png' }
const queryClient = new QueryClient()
// A QR invite or notification should open with a route back to the circle list.
export const unstable_settings = { initialRouteName: '(tabs)' }

export default function Layout() {
  if (offlineOnly) {
    if (Platform.OS !== 'android') return <PracticeCircle />
    return (
      <QueryClientProvider client={queryClient}>
        <MobileWalletProvider cluster={networks[0]} identity={identity}>
          <PracticeCircle walletPlans />
        </MobileWalletProvider>
      </QueryClientProvider>
    )
  }
  return <ConnectedLayout />
}

function ConnectedLayout() {
  const router = useRouter()
  // A tapped push message opens the circle it is about.
  useEffect(() => {
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      const route = routeFor(response.notification.request.content.data)
      if (route) router.push(route as never)
    })
    return () => subscription.remove()
  }, [router])

  return (
    <QueryClientProvider client={queryClient}>
      <NetworkProvider
        networks={networks}
        render={({ selectedNetwork }) => (
          <MobileWalletProvider cluster={selectedNetwork} identity={identity}>
            <PrivyProvider appId={extra.privyAppId} clientId={extra.privyClientId}>
              <AppProvider>
                <Stack
                  screenOptions={{
                    headerStyle: { backgroundColor: color.paper },
                    headerTintColor: color.ink,
                    headerShadowVisible: false,
                    contentStyle: { backgroundColor: color.paper },
                  }}
                >
                  <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
                  <Stack.Screen name="circle/[id]" options={{ title: 'Circle' }} />
                  <Stack.Screen name="create" options={{ title: previewOnly ? 'Practice settings' : 'New circle' }} />
                  <Stack.Screen name="join" options={{ title: previewOnly ? 'Practice code' : 'Join a circle' }} />
                  <Stack.Screen name="practice" options={{ title: 'Practice', headerShown: !previewOnly }} />
                </Stack>
              </AppProvider>
            </PrivyProvider>
          </MobileWalletProvider>
        )}
      />
    </QueryClientProvider>
  )
}
