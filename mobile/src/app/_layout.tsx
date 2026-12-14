import '../global.css'

import { PrivyProvider } from '@privy-io/expo'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { AppIdentity, createSolanaDevnet, createSolanaMainnet, MobileWalletProvider } from '@wallet-ui/react-native-kit'
import * as Notifications from 'expo-notifications'
import { Stack, useRouter } from 'expo-router'
import { useEffect } from 'react'
import { Text, View } from 'react-native'
import { KeyboardProvider } from 'react-native-keyboard-controller'

import { routeFor } from '../../core/push.ts'
import { NetworkProvider } from '../features/network/network-provider'
import { AppProvider } from '../lib/app.tsx'
import { configured, extra } from '../lib/platform.ts'
import { PrivyLogin } from '../lib/privy-login.tsx'
import { color, ui } from '../lib/theme.ts'

// One network: the cluster this build's program and mints live on (app.json `extra`).
const networks = [
  extra.cluster === 'solana:mainnet' ? createSolanaMainnet(extra.l1RpcUrl) : createSolanaDevnet(extra.l1RpcUrl),
]
export const identity: AppIdentity = { name: 'Chit', uri: 'https://chit.ansht.in', icon: 'favicon.png' }
const queryClient = new QueryClient()
// A QR invite or notification should open with a route back to the circle list.
export const unstable_settings = { initialRouteName: '(tabs)' }

export default function Layout() {
  // Never the simulation in place of the app: a build that cannot reach a circle says so.
  if (!configured)
    return (
      <View style={[ui.screen, { justifyContent: 'center', gap: 12 }]}>
        <Text style={ui.title}>This build has no devnet configuration</Text>
        <Text style={ui.text}>
          It names no program, validator, test-token mint or service, so it cannot reach a circle. Install a build made
          with the devnet settings.
        </Text>
      </View>
    )
  return <ConnectedLayout />
}

function ConnectedLayout() {
  const router = useRouter()
  // A tapped reminder or push message opens the circle it is about.
  useEffect(() => {
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      const route = routeFor(response.notification.request.content.data)
      if (route) router.push(route as never)
    })
    return () => subscription.remove()
  }, [router])

  const screens = (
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
        <Stack.Screen name="create" options={{ title: 'New circle' }} />
        <Stack.Screen name="join" options={{ title: 'Join a circle' }} />
        <Stack.Screen name="practice" options={{ title: 'Host your own table' }} />
        <Stack.Screen name="tutorial" options={{ title: 'Tutorial' }} />
        <Stack.Screen name="plan" options={{ title: 'Plan a weekly circle' }} />
      </Stack>
    </AppProvider>
  )
  return (
    <QueryClientProvider client={queryClient}>
      <KeyboardProvider>
        <NetworkProvider
          networks={networks}
          render={({ selectedNetwork }) => (
            <MobileWalletProvider cluster={selectedNetwork} identity={identity}>
              {extra.privyAppId && extra.privyClientId ? (
                <PrivyProvider appId={extra.privyAppId} clientId={extra.privyClientId}>
                  <PrivyLogin />
                  {screens}
                </PrivyProvider>
              ) : (
                screens
              )}
            </MobileWalletProvider>
          )}
        />
      </KeyboardProvider>
    </QueryClientProvider>
  )
}
