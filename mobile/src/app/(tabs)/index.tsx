import { useQuery } from '@tanstack/react-query'
import { closeReceipt, receiptPda, decodeReceipt } from 'chit-client'
import { fetchAccounts, tryDecode } from 'rollup-kit-web'
import type { Address } from '@solana/kit'
import { useRouter } from 'expo-router'
import React from 'react'
import { ScrollView, Pressable, Text, View } from 'react-native'

import { useApp, useCircle, useNow } from '../../lib/app.tsx'
import { Attribution, Bar, Button, Status, short } from '../../lib/parts.tsx'
import { Seats } from '../../lib/controls.tsx'
import { previewOnly, chainConfig, l1 } from '../../lib/platform.ts'
import { color, ui } from '../../lib/theme.ts'
import { circleCard, history, money, paymentUnit } from '../../../core/model.ts'

// A closed circle can disappear before a member has reclaimed their own receipt.
function Retired({ address, owner }: { address: Address; owner: Address }) {
  const app = useApp()
  const receipt = useQuery({
    queryKey: ['retired', address, owner],
    queryFn: async () => {
      const [circle, account] = await fetchAccounts(l1, [
        address,
        await receiptPda(chainConfig.program, address, owner),
      ])
      const saved = tryDecode(account, decodeReceipt)
      return (
        !circle?.data.length &&
        account?.owner === chainConfig.program &&
        saved?.circle === address &&
        saved.wallet === owner
      )
    },
  })
  if (!receipt.data) return null
  return (
    <View style={[ui.card, { gap: 10 }]}>
      <Text style={ui.title}>Retired circle · {short(address)}</Text>
      <Text style={ui.muted}>This circle has closed. Your receipt still holds account rent.</Text>
      <Button
        label="Reclaim receipt rent"
        quiet
        disabled={!!app.busy || receipt.isError}
        onPress={() =>
          app.attempt(async () => {
            const ix = await closeReceipt(chainConfig.program, { wallet: owner, circle: address })
            if (await app.act([{ layer: 'l1', label: 'Reclaim receipt rent', instructions: [ix] }]))
              await receipt.refetch()
          })
        }
      />
    </View>
  )
}

function Card({ address }: { address: Address }) {
  const { wallet } = useApp()
  const { view, missing, failed, refresh } = useCircle(address, 8_000)
  const now = useNow()
  const router = useRouter()
  if (!view)
    return missing ? (
      wallet && !previewOnly && <Retired address={address} owner={wallet.address} />
    ) : (
      <View style={ui.card}>
        {failed ? (
          <Button label="Retry loading circle" quiet onPress={refresh} />
        ) : (
          <Text style={ui.muted}>Loading circle…</Text>
        )}
      </View>
    )
  const card = circleCard(view.circle, view.live, view.ref, view.receipt, wallet?.address ?? null, now)
  const finished = ['closed', 'done', 'cancelled'].includes(card.stage)
  return (
    <Pressable
      style={({ pressed }) => [ui.hero, { opacity: pressed ? 0.88 : 1 }]}
      accessibilityRole="button"
      accessibilityLabel={card.title + ', ' + card.progress}
      onPress={() => router.push(`/circle/${address}` as never)}
    >
      <View style={ui.row}>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={[ui.light, { color: color.lime }]}>{card.progress}</Text>
          <Text style={[ui.title, { fontSize: 23, lineHeight: 28, color: color.card }]}>{card.title}</Text>
        </View>
        <Seats dark count={view.circle.rounds || view.circle.seatsMax} wins={history(view.circle, null).length} />
      </View>
      {!finished && (
        <Text style={ui.light}>
          {card.dueText} · {card.countdownTo.toLowerCase()} in {card.countdown}
        </Text>
      )}
      {card.balance && (
        <>
          <Bar dark value={card.balance.cover} label="Rounds your balance covers" />
          <Text style={ui.light}>
            {money(card.balance.free)} {paymentUnit(view.circle)} free
            {!finished && ` · covers ${card.balance.roundsCovered} round${card.balance.roundsCovered === 1 ? '' : 's'}`}
          </Text>
        </>
      )}
      {card.needsTopUp && <Text style={[ui.light, { color: color.lime }]}>Top up for the next contribution.</Text>}
      <View style={[ui.row, ui.rule, { borderColor: color.inkLine }]}>
        <Text style={[ui.number, { color: color.card }]}>{finished ? card.countdownTo : 'View circle'}</Text>
        <Text style={[ui.title, { color: color.lime }]}>→</Text>
      </View>
    </Pressable>
  )
}

export default function Circles() {
  const { wallet, circles, login, busy, restoreCircles, attempt } = useApp()
  const [scan, setScan] = React.useState('')
  const router = useRouter()
  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <Status />
      {!wallet ? (
        <View style={{ gap: 14, marginBottom: 16 }}>
          <Seats count={5} wins={2} />
          <Text style={ui.headline}>Save together, in turns</Text>
          <Text style={ui.text}>
            Everyone contributes each round. The member offering the biggest discount takes the pot. The others share
            the discount.
          </Text>
          <Button label="Connect wallet" disabled={!!busy} onPress={() => void login()} />
        </View>
      ) : (
        <>
          <View style={[ui.row, { marginBottom: 16 }]}>
            <Text style={ui.headline}>Your circles</Text>
            {previewOnly && <Text style={ui.muted}>Sample account</Text>}
          </View>
          {circles.map((address) => (
            <Card key={address} address={address} />
          ))}
          {!circles.length && (
            <Text style={[ui.muted, { marginBottom: 16 }]}>Create a circle or use a member’s invite to join one.</Text>
          )}
        </>
      )}
      {previewOnly && (
        <Text style={[ui.muted, { marginBottom: 14 }]}>
          This example is read-only. Create a practice circle below to try every round with simulated credits.
        </Text>
      )}
      {wallet && (
        <View style={[ui.row, { marginBottom: 22 }]}>
          <View style={{ flex: 1 }}>
            <Button
              quiet
              label={previewOnly ? 'Set up practice' : 'Create circle'}
              onPress={() => router.push('/create' as never)}
            />
          </View>
          <View style={{ flex: 1 }}>
            <Button
              quiet
              label={previewOnly ? 'Use a code' : 'Join circle'}
              onPress={() => router.push('/join' as never)}
            />
          </View>
        </View>
      )}
      <View style={[ui.card, { gap: 12 }]}>
        <Text style={ui.title}>Practice at your own pace</Text>
        <Text style={ui.text}>
          Play five rounds in five minutes. Try a bid and follow each member’s payout without using a wallet.
        </Text>
        <Button label="Try a practice circle with bots" onPress={() => router.push('/practice' as never)} />
      </View>
      {wallet && !previewOnly && (
        <>
          <Button
            quiet
            label="Find circles on Solana"
            disabled={!!busy}
            onPress={() =>
              attempt(async () => {
                const count = await restoreCircles()
                setScan(
                  count === 0
                    ? 'No receipts found for this wallet.'
                    : `Found ${count} circle receipt${count === 1 ? '' : 's'} for this wallet.`,
                )
              })
            }
          />
          {!!scan && <Text style={ui.muted}>{scan}</Text>}
        </>
      )}
      {circles.length > 0 && <Attribution />}
    </ScrollView>
  )
}
