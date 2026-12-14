/**
 * The website's circle page: one circle as Solana devnet and MagicBlock's
 * rollup have it now. Its round, its seats and the rounds already settled.
 * Read-only: there is no wallet here, so nothing can be joined, paid or bid.
 */
import { isAddress, type Address } from '@solana/kit'
import { CONSTANTS } from 'chit-client'
import { useLocalSearchParams } from 'expo-router'
import React from 'react'
import { ScrollView, Text, View } from 'react-native'

import { isTable } from '../../../core/chain.ts'
import {
  circleCard,
  history,
  memberName,
  organiserName,
  seatChips,
  tableLine,
  TEST_TABLE_NOTE,
  type ChipState,
} from '../../../core/model.ts'
import { extra } from '../../../web/platform.ts'
import { useNow } from '../../lib/app.tsx'
import { Attribution, Button } from '../../lib/parts.tsx'
import { accountUrl, Out, ReadOnly, STAGE, useCircleView, useService } from '../../lib/readonly.web.tsx'
import { color, ui } from '../../lib/theme.ts'

const SEAT: Record<ChipState, string> = {
  vacant: 'Open seat',
  unpaid: 'Not paid for this round yet',
  paid: 'Paid for this round',
  won: 'Has won',
  defaulted: 'Defaulted',
}

export default function CircleScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  if (!id || !isAddress(id))
    return (
      <View style={ui.screen}>
        <Text style={ui.error}>This circle address is invalid.</Text>
      </View>
    )
  return <CirclePage key={id} address={id} />
}

function CirclePage({ address }: { address: Address }) {
  const now = useNow()
  const service = useService()
  const { data: view, isPending, isError, refetch } = useCircleView(address)
  if (isPending || (isError && !view))
    return (
      <View style={ui.screen}>
        {isError ? (
          <>
            <Text style={ui.error}>Could not read Solana devnet.</Text>
            <Button quiet label="Retry" onPress={() => void refetch()} />
          </>
        ) : (
          <Text style={ui.muted}>Reading Solana devnet…</Text>
        )}
      </View>
    )
  if (!view)
    return (
      <View style={[ui.screen, { gap: 10 }]}>
        <Text style={ui.text}>No circle at this address on Solana devnet.</Text>
        <Text style={ui.muted}>
          A hosted table is closed once it has paid everyone, and its account is removed. The home page lists the tables
          that finished.
        </Text>
        <Out href={accountUrl(address)}>This address on Solana Explorer</Out>
      </View>
    )

  const { circle } = view
  const card = circleCard(circle, view.live, view.ref, null, null, now)
  const bots = service.data?.bots ?? []
  const host = service.data?.host?.key ?? extra.hostAddress
  const finished = ['closed', 'done', 'cancelled'].includes(card.stage)
  const rounds = history(circle, null)
  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <View style={ui.hero}>
        <Text style={[ui.light, { color: color.lime }]}>
          {organiserName(circle.organiser, host)} · {card.progress}
        </Text>
        <Text style={ui.figure}>{card.title}</Text>
        <Text style={ui.light}>
          {STAGE[card.stage]}
          {card.stage === 'forming'
            ? ` · open to members for ${card.countdown}`
            : finished
              ? ''
              : ` · ${card.countdownTo.toLowerCase()} in ${card.countdown}`}
        </Text>
        <Text style={ui.light}>
          This round: {card.dueText} · {isTable(circle) ? tableLine(circle) : `${circle.seatsMax} seats`}
        </Text>
        {(circle.flags & CONSTANTS.circleFlags.practice) !== 0 && (
          <Text style={ui.light}>Test tokens with no value · {TEST_TABLE_NOTE}</Text>
        )}
        <Text style={ui.light}>
          {view.delegated
            ? 'Running in MagicBlock’s rollup. Solana devnet holds the last committed round.'
            : 'On Solana devnet.'}
        </Text>
      </View>
      <ReadOnly />

      <View style={[ui.card, { gap: 10, marginTop: 14 }]}>
        <Text style={ui.title}>Members</Text>
        {seatChips(circle, null).map((chip) => (
          <View key={chip.index} style={[ui.row, ui.rule]}>
            <Text style={ui.text}>
              Seat {chip.index + 1}
              {chip.state !== 'vacant' && ` · ${memberName(chip.member, null, bots)}`}
            </Text>
            <Text style={ui.muted}>{chip.state === 'won' ? `Won round ${chip.won}` : SEAT[chip.state]}</Text>
          </View>
        ))}
      </View>

      <View style={[ui.card, { gap: 10 }]}>
        <Text style={ui.title}>Settled rounds</Text>
        {rounds.length === 0 && <Text style={ui.muted}>No round has settled yet.</Text>}
        {rounds.map((row) => (
          <View key={row.round} style={[ui.row, ui.rule]}>
            <Text style={ui.text}>
              Round {row.round} · {memberName(row.winner, null, bots)}
            </Text>
            <Text style={ui.muted}>
              {row.discountBps / 100}% off{row.forced && ' · payment shortfall, payout held'}
            </Text>
          </View>
        ))}
      </View>

      <Out href={accountUrl(address)}>This circle’s account on Solana Explorer</Out>
      <Attribution />
    </ScrollView>
  )
}
