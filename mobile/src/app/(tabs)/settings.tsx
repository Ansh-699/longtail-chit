/** Settings: the wallet, one-tap grants and push messages. */
import { useQuery } from '@tanstack/react-query'
import { useRouter } from 'expo-router'
import React, { useState } from 'react'
import { ScrollView, Text, View } from 'react-native'

import { useApp, useNow } from '../../lib/app.tsx'
import { Attribution, Button, short, Status } from '../../lib/parts.tsx'
import { chainConfig, extra, l1, previewOnly } from '../../lib/platform.ts'
import { ui } from '../../lib/theme.ts'
import { countdown } from '../../../core/model.ts'
import { walletGrants } from '../../../core/chain.ts'

export default function Settings() {
  const { wallet, session, login, logout, turnOnPush, attempt, busy, revoke } = useApp()
  const router = useRouter()
  const now = useNow()
  const [push, setPush] = useState('')
  const grants = useQuery({
    queryKey: ['grants', wallet?.address, session?.key.address],
    enabled: !!wallet && !previewOnly,
    queryFn: () => walletGrants(l1, chainConfig.program, wallet!.address),
    retry: false,
  })
  const current = grants.data?.some((g) => g.key === session?.key.address && g.expiresAt > BigInt(now))
  if (previewOnly)
    return (
      <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
        <View style={ui.hero}>
          <Text style={ui.light}>Device mode</Text>
          <Text style={ui.figure}>Practice circles</Text>
          <Text style={ui.light}>
            The sample wallet and record are read-only. This browser saves your practice rounds and display currency.
          </Text>
        </View>
        <View style={[ui.card, { gap: 12 }]}>
          <Text style={ui.title}>Practice settings</Text>
          <Text style={ui.text}>
            Choose the number of seats, contribution and payout order, or enter a friend’s code. An existing game
            resumes first.
          </Text>
          <Button label="Open practice" onPress={() => router.push('/create' as never)} />
        </View>
        <Text style={ui.muted}>
          A configured Android build adds wallet sign-in, one-tap keys, home screen widgets and round reminders.
        </Text>
        <Attribution />
      </ScrollView>
    )
  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <Status />
      <View style={[ui.card, { gap: 10 }]}>
        <Text style={ui.title}>Wallet</Text>
        <Text selectable style={ui.text}>
          {wallet ? wallet.address : 'Not connected'}
        </Text>
        {wallet ? (
          <>
            <Text style={ui.muted}>Signing out clears the key on this phone. Revoke any grants separately below.</Text>
            <Button label="Sign out" quiet disabled={!!busy} onPress={() => attempt(logout)} />
          </>
        ) : (
          <Button label="Connect wallet" disabled={!!busy} onPress={() => void login()} />
        )}
      </View>
      {wallet && (
        <View style={[ui.card, { gap: 10 }]}>
          <Text style={ui.title}>One-tap keys</Text>
          <Text style={ui.text}>
            These keys can pay dues, bid and request withdrawals to your own wallet. Revoke a key on Solana to stop its
            use and recover its rent.
          </Text>
          {grants.isError ? (
            <Text style={ui.error}>Could not check the current grants.</Text>
          ) : (
            grants.data?.length === 0 && (
              <Text style={ui.muted}>No grants. A key opens the next time you join a circle.</Text>
            )
          )}
          {grants.data?.map(({ key, expiresAt }) => (
            <View key={key} style={[ui.rule, { gap: 8 }]}>
              <Text selectable style={ui.number}>
                {key === session?.key.address ? 'This phone · ' : ''}
                {short(key)}
              </Text>
              <Text style={ui.muted}>
                {expiresAt > BigInt(now) ? 'Expires in ' + countdown(Number(expiresAt) - now) : 'Expired'}
              </Text>
              <Button
                quiet
                label={expiresAt > BigInt(now) ? 'Revoke key' : 'Recover rent'}
                disabled={!!busy || grants.isError}
                onPress={() =>
                  attempt(async () => {
                    if (await revoke(key)) await grants.refetch()
                  })
                }
              />
            </View>
          ))}
          <Button
            quiet
            disabled={grants.isFetching}
            label={grants.isFetching ? 'Checking…' : 'Refresh keys'}
            onPress={() => void grants.refetch()}
          />
        </View>
      )}
      <View style={[ui.card, { gap: 10 }]}>
        <Text style={ui.title}>Notifications</Text>
        <Text style={ui.text}>Round opened, balance short, you won, a dividend arrived.</Text>
        <Button
          label="Turn on notifications"
          quiet
          disabled={!current || grants.isError || !!busy}
          onPress={() =>
            attempt(async () =>
              setPush((await turnOnPush()) ? 'On for this phone.' : 'Not allowed in system settings.'),
            )
          }
        />
        {push && current && <Text style={ui.muted}>{push}</Text>}
        {!current && <Text style={ui.muted}>An active one-tap key registers this phone.</Text>}
      </View>
      <Text style={ui.muted}>
        {extra.cluster === 'solana:devnet' ? 'Devnet build' : 'Mainnet'} · unit prices from CoinGecko
      </Text>
      <Attribution />
    </ScrollView>
  )
}
