/** Circles: a card per circle, with Create, Scan and Practice. */
import type { Address } from '@solana/kit'
import { Link, useRouter } from 'expo-router'
import React from 'react'
import { FlatList, Pressable, Text, View } from 'react-native'

import { useApp, useCircle, useNow } from '../../lib/app.tsx'
import { Attribution, Bar, Button, Status } from '../../lib/parts.tsx'
import { color, ui } from '../../lib/theme.ts'
import { circleCard, money } from '../../../core/model.ts'

function Card({ address }: { address: Address }) {
  const { wallet } = useApp()
  const { view, missing } = useCircle(address, 8_000)
  const now = useNow()
  const router = useRouter()
  if (missing) return null
  if (!view)
    return (
      <View style={ui.card}>
        <Text style={ui.muted}>Loading…</Text>
      </View>
    )
  const card = circleCard(view.circle, view.live, view.ref, view.receipt, wallet?.address ?? null, now)
  return (
    <Pressable
      style={ui.card}
      accessibilityRole="button"
      accessibilityLabel={`${card.title}, ${card.progress}`}
      onPress={() => router.push(`/circle/${address}` as never)}
    >
      <View style={ui.row}>
        <Text style={ui.title}>{card.title}</Text>
        <Text style={ui.muted}>{card.progress}</Text>
      </View>
      <Text style={[ui.text, { marginTop: 6 }]}>Next contribution: {card.dueText}</Text>
      <Text style={ui.muted}>
        {card.countdownTo}: {card.countdown}
      </Text>
      {card.balance && (
        <>
          <Bar value={card.balance.cover} label="Rounds your balance covers" />
          <Text style={[ui.muted, { marginTop: 4 }]}>
            {money(card.balance.free)} USDC free · covers {card.balance.roundsCovered} round
            {card.balance.roundsCovered === 1 ? '' : 's'}
          </Text>
        </>
      )}
      {card.needsTopUp && <Text style={{ color: color.warn, marginTop: 6 }}>Top up to pay this round.</Text>}
    </Pressable>
  )
}

export default function Circles() {
  const { wallet, circles, login } = useApp()
  const router = useRouter()
  return (
    <View style={ui.screen}>
      <Status />
      {!wallet ? (
        <View style={ui.card}>
          <Text style={ui.title}>Save together, in turns</Text>
          <Text style={[ui.text, { marginVertical: 10 }]}>
            Everyone pays in each round. Whoever bids to take the least takes the pot, and the rest share what was left
            on the table.
          </Text>
          <Button label="Connect wallet" onPress={() => void login()} />
        </View>
      ) : (
        <FlatList
          data={circles}
          keyExtractor={(item) => item}
          renderItem={({ item }) => <Card address={item} />}
          ListEmptyComponent={
            <Text style={[ui.muted, { marginVertical: 24, textAlign: 'center' }]}>
              No circles yet. Create one, scan a friend’s code, or try a practice circle.
            </Text>
          }
          ListFooterComponent={circles.length > 0 ? <Attribution /> : undefined}
        />
      )}
      {wallet && (
        <View style={{ gap: 8 }}>
          <View style={[ui.row, { gap: 8 }]}>
            <View style={{ flex: 1 }}>
              <Button label="Create" onPress={() => router.push('/create' as never)} />
            </View>
            <View style={{ flex: 1 }}>
              <Button label="Scan" quiet onPress={() => router.push('/join' as never)} />
            </View>
          </View>
          <Link href={'/practice' as never} style={[ui.muted, { textAlign: 'center', padding: 12 }]}>
            Try a practice circle with bots
          </Link>
        </View>
      )}
    </View>
  )
}
