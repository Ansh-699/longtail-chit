/**
 * One circle: the round and its phase, the seats, your balance with Top up
 * and Withdraw, the bid panel, and the history of settled rounds.
 */
import Slider from '@react-native-community/slider'
import type { Address } from '@solana/kit'
import { CONSTANTS, seatOf } from 'chit-client'
import type { Actor } from 'rollup-kit-web'
import { useLocalSearchParams } from 'expo-router'
import React, { useEffect, useState } from 'react'
import { ScrollView, Text, TextInput, View } from 'react-native'

import { useApp, useCircle, useNow } from '../../lib/app.tsx'
import { Attribution, Bar, Button, short, Status } from '../../lib/parts.tsx'
import { chainConfig, sha256, store } from '../../lib/platform.ts'
import { color, ui } from '../../lib/theme.ts'
import {
  bidSteps,
  payDueSteps,
  payStep,
  revealSteps,
  startSteps,
  topUpSteps,
  withdrawSteps,
  withSession,
  type Step,
} from '../../../core/chain.ts'
import { balanceOf, BID_PRIVACY, bidPanel, circleCard, dueNow, history, money, seatChips } from '../../../core/model.ts'
import { loadBid, saveBid, type PendingBid } from '../../../core/session.ts'

const CHIP: Record<string, string> = {
  vacant: color.line,
  unpaid: color.warn,
  paid: color.accent,
  won: color.ink,
  defaulted: color.bad,
}
const STAGE: Record<string, string> = {
  forming: 'Filling',
  drawn: 'Order drawn',
  waiting: 'Between rounds',
  open: 'Bidding open',
  reveal: 'Revealing bids',
  done: 'All rounds done',
  closed: 'Finished',
  cancelled: 'Cancelled',
}

export default function CircleScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  const address = id as Address
  const app = useApp()
  const { view, missing, refresh } = useCircle(address)
  const now = useNow()
  const [discount, setDiscount] = useState(0)
  const [amount, setAmount] = useState('')
  const [pending, setPending] = useState<PendingBid | null>(null)
  const me = app.wallet?.address ?? null
  const round = view?.circle.round ?? 0

  useEffect(() => {
    if (round) void loadBid(store, address, round).then(setPending)
  }, [address, round])

  if (missing)
    return (
      <View style={ui.screen}>
        <Text style={ui.muted}>This circle no longer exists.</Text>
      </View>
    )
  if (!view)
    return (
      <View style={ui.screen}>
        <Text style={ui.muted}>Loading…</Text>
      </View>
    )

  const { circle, live, ref, receipt } = view
  const card = circleCard(circle, live, ref, receipt, me, now)
  const index = me ? seatOf(circle, me) : -1
  const seat = index >= 0 ? circle.seat[index] : null
  const { due } = dueNow(circle, live, ref)
  const balance = seat ? balanceOf(circle, seat, receipt, due) : null
  const panel = seat ? bidPanel(circle, live, index, discount, now) : null
  const atoms = BigInt(Math.round((Number(amount) || 0) * 1_000_000))
  const commitReveal = circle.sealing === CONSTANTS.sealing.commitReveal
  const after = async (ok: boolean) => ok && refresh()

  const topUp = async () => {
    if (!me || atoms <= 0n) return
    const { open } = await app.sessionFor()
    await after(
      await app.act(
        await topUpSteps(chainConfig, view, { wallet: me, mint: circle.mint, k: 0, amount: atoms, openSession: open }),
      ),
    )
    setAmount('')
  }
  // Rollup steps are signed by the session key alone: one that ran out is
  // renewed first, in a step the wallet approves.
  const rollupAct = async (build: (who: Actor) => Promise<Step[]>) => {
    if (!me) return false
    const ensured = await app.sessionFor()
    return app.act(await withSession(me, ensured, now, build), ensured.session)
  }
  const withdraw = async () => {
    if (!me || atoms <= 0n) return
    await after(await rollupAct((who) => withdrawSteps(chainConfig, view, who, circle.mint, 0, atoms)))
    setAmount('')
  }
  const collect = async () => me && after(await app.act([await payStep(chainConfig, address, me, circle.mint, 0)]))
  const payNow = async () =>
    due && after(await rollupAct((who) => payDueSteps(chainConfig, view, who, 0, due + due / 5n)))
  const bid = async () => {
    if (index < 0) return
    const salt = crypto.getRandomValues(new Uint8Array(32))
    const kept: { bid?: PendingBid } = {}
    const sent = await rollupAct(async (who) => {
      const made = await bidSteps(chainConfig, view, who, index, Math.round(discount), salt, sha256)
      // Stored before it is sent: nobody can read a bid back from the chain,
      // and a committed one can never be revealed without its salt.
      await saveBid(store, address, made.pending)
      kept.bid = made.pending
      return made.steps
    })
    if (sent && kept.bid) {
      setPending(kept.bid)
      refresh()
    }
  }
  const reveal = async () => pending && after(await rollupAct((who) => revealSteps(chainConfig, view, who, pending)))
  const advance = async () => {
    if (!me) return
    const seed = crypto.getRandomValues(new Uint8Array(32))
    // Only opening the circle's accounts is a rollup step, for the session key.
    const ok =
      view.committed.status === CONSTANTS.status.active
        ? await rollupAct((who) => startSteps(chainConfig, view, me, seed, who.signer))
        : await app.act(await startSteps(chainConfig, view, me, seed))
    await after(ok)
  }

  return (
    <ScrollView style={ui.screen} contentContainerStyle={{ paddingBottom: 40 }}>
      <Status />
      <View style={ui.card}>
        <View style={ui.row}>
          <Text style={ui.title}>{card.title}</Text>
          <Text style={ui.muted}>{STAGE[card.stage]}</Text>
        </View>
        <Text style={[ui.text, { marginTop: 6 }]}>
          {card.progress} · {card.countdownTo}: {card.countdown}
        </Text>
        <Text style={ui.muted}>This round: {card.dueText}</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 12 }}>
          {seatChips(circle, me).map((chip) => (
            <View
              key={chip.index}
              accessibilityLabel={`Seat ${chip.index + 1}: ${chip.state}${chip.mine ? ', yours' : ''}`}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: 16,
                borderWidth: chip.mine ? 2 : 1,
                borderColor: CHIP[chip.state],
              }}
            >
              <Text style={{ color: CHIP[chip.state], fontSize: 13 }}>
                {chip.index + 1} {chip.state === 'won' ? `won R${chip.won}` : chip.state}
              </Text>
            </View>
          ))}
        </View>
        {(card.stage === 'forming' || card.stage === 'drawn' || (card.stage === 'waiting' && !live)) && (
          <View style={{ marginTop: 12 }}>
            <Button
              label={card.stage === 'forming' ? 'Draw the order' : 'Start the circle'}
              quiet
              onPress={() => void advance()}
            />
          </View>
        )}
      </View>

      {balance && (
        <View style={ui.card}>
          <Text style={ui.title}>Your balance</Text>
          <Text style={[ui.text, { marginTop: 6 }]}>{money(balance.free)} USDC free</Text>
          <Text style={ui.muted}>
            {money(balance.held)} held back · {money(balance.stake)} stake
            {balance.arriving > 0n ? ` · ${money(balance.arriving)} arriving` : ''}
          </Text>
          <Bar value={balance.cover} label="Rounds your balance covers" />
          {card.needsTopUp && <Button label="Pay this round now" onPress={() => void payNow()} />}
          {balance.leaving > 0n && (
            <View style={{ marginTop: 10 }}>
              <Button label={`Collect ${money(balance.leaving)} USDC`} onPress={() => void collect()} />
            </View>
          )}
          <TextInput
            style={[ui.input, { marginTop: 12 }]}
            accessibilityLabel="Amount in USDC"
            placeholder="Amount in USDC"
            keyboardType="decimal-pad"
            value={amount}
            onChangeText={setAmount}
          />
          <View style={[ui.row, { gap: 8, marginTop: 8 }]}>
            <View style={{ flex: 1 }}>
              <Button label="Top up" disabled={atoms <= 0n} onPress={() => void topUp()} />
            </View>
            <View style={{ flex: 1 }}>
              <Button
                label="Withdraw"
                quiet
                disabled={atoms <= 0n || atoms > balance.free}
                onPress={() => void withdraw()}
              />
            </View>
          </View>
        </View>
      )}

      {panel && (
        <View style={ui.card}>
          <Text style={ui.title}>Bid for the pot</Text>
          {panel.reason ? (
            <Text style={[ui.muted, { marginTop: 6 }]}>{panel.reason}</Text>
          ) : (
            <>
              <Text style={[ui.text, { marginTop: 6 }]}>Give up {(discount / 100).toFixed(1)}% of the pot</Text>
              <View style={{ overflow: 'hidden' }}>
                <Slider
                  accessibilityLabel="Discount"
                  minimumValue={0}
                  maximumValue={panel.maxDiscountBps}
                  step={10}
                  value={discount}
                  onValueChange={setDiscount}
                  minimumTrackTintColor={color.accent}
                />
              </View>
              {panel.summary && <Text style={ui.text}>{panel.summary}</Text>}
              <View style={{ height: 10 }} />
              <Button label={pending ? 'Change my bid' : 'Place bid'} onPress={() => void bid()} />
              <Text style={[ui.muted, { marginTop: 8 }]}>
                {commitReveal ? BID_PRIVACY.commitReveal : BID_PRIVACY.sealed}
              </Text>
            </>
          )}
          {pending && (
            <View style={{ marginTop: 10 }}>
              <Text style={ui.muted}>
                Your bid this round, kept on this phone: {(pending.discountBps / 100).toFixed(1)}%
              </Text>
              {commitReveal && card.stage === 'reveal' && (
                <Button label="Reveal my bid" onPress={() => void reveal()} />
              )}
            </View>
          )}
        </View>
      )}

      <View style={ui.card}>
        <Text style={ui.title}>Rounds so far</Text>
        {history(circle, me).map((row) => (
          <Text key={row.round} style={[ui.text, { marginTop: 6 }]}>
            Round {row.round}: {row.mine ? 'you' : short(row.winner)} at {(row.discountBps / 100).toFixed(1)}%
            {row.forced ? ' (could not pay; payout held)' : ''}
          </Text>
        ))}
        {history(circle, me).length === 0 && (
          <Text style={[ui.muted, { marginTop: 6 }]}>No round has settled yet.</Text>
        )}
      </View>
      <Attribution />
    </ScrollView>
  )
}
