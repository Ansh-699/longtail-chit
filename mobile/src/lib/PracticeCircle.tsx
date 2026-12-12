import Slider from '@react-native-community/slider'
import React, { useEffect, useRef, useState } from 'react'
import { ScrollView, Text, TextInput, useWindowDimensions, View } from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'

import {
  advance,
  begin,
  credits,
  DEFAULT,
  earnings,
  parsePracticeCode,
  PERIOD,
  potOf,
  practiceCode,
  PRACTICE_DUES,
  PRACTICE_SEATS,
  preview,
  restorePractice,
  SEATS,
  type Practice,
  type Setup,
} from '../../core/practice.ts'
import { countdown } from '../../core/model.ts'
import { Bar, Button } from './parts.tsx'
import { Options, Seats, ShareCode } from './controls.tsx'
import { store } from './platform.ts'
import { color, ui } from './theme.ts'

const KEY = 'chit.practice.v1'
const clock = () => Math.floor(Date.now() / 1000)

function PracticeSetup({ setup, change }: { setup: Setup; change: (value: Setup) => void }) {
  const [code, setCode] = useState('')
  const [feedback, setFeedback] = useState('')
  return (
    <View style={[ui.card, { gap: 10 }]}>
      <Text style={ui.title}>Set up your circle</Text>
      <Text style={ui.muted}>Members, including you</Text>
      <Options
        label="Member count"
        value={setup.seats}
        items={PRACTICE_SEATS.map((value) => ({ value, label: value + ' members' }))}
        onChange={(seats) => change({ ...setup, seats })}
      />
      <Text style={ui.muted}>Credits per person each round</Text>
      <Options
        label="Credits"
        value={setup.credits}
        items={PRACTICE_DUES.map((value) => ({ value, label: String(value) }))}
        onChange={(credits) => change({ ...setup, credits })}
      />
      <Text style={ui.muted}>How to pick a winner</Text>
      <Options
        label="Payout order"
        value={setup.mode}
        items={[
          { value: 'auction', label: 'Highest bid' },
          { value: 'draw', label: 'Random draw' },
        ]}
        onChange={(mode: Setup['mode']) => change({ ...setup, mode })}
      />

      <Text style={[ui.title, ui.rule]}>Practice code</Text>
      <Text style={ui.muted}>Share these settings or enter a friend’s code. You each play separately with bots.</Text>
      <ShareCode label="practice code" value={practiceCode(setup)} />
      <TextInput
        autoCapitalize="characters"
        autoCorrect={false}
        style={ui.input}
        accessibilityLabel="Practice code"
        value={code}
        onChangeText={(text) => {
          setFeedback('')
          setCode(text)
        }}
        placeholder="CHIT-5-10-AUCTION"
      />
      <Button
        label="Apply code"
        quiet
        disabled={!code.trim()}
        onPress={() => {
          const parsed = parsePracticeCode(code)
          if (!parsed) return setFeedback('Check the practice code and try again.')
          change(parsed)
          setCode('')
          setFeedback('Circle settings updated.')
        }}
      />
      {feedback && (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {feedback}
        </Text>
      )}
    </View>
  )
}

function PracticeLedger({ game }: { game: Practice }) {
  const { setup, results } = game
  const [section, select] = useState<'Rounds' | 'Members'>('Rounds')
  return (
    <View style={[ui.card, { gap: 12 }]}>
      <Options
        label="Circle details"
        value={section}
        onChange={select}
        items={[
          { value: 'Rounds', label: 'Rounds' },
          { value: 'Members', label: 'Members' },
        ]}
      />
      {section === 'Rounds' ? (
        <>
          {results.length === 0 ? (
            <Text style={ui.muted}>Each round will show a winner, payout and your share.</Text>
          ) : (
            <Text style={ui.title}>Round history</Text>
          )}
          {results.map((row, i) => {
            const payout = preview(row.discount, i, setup)
            return (
              <View key={i} style={[ui.rule, { gap: 4 }]}>
                <View style={ui.row}>
                  <Text style={ui.number}>
                    {i + 1}. {SEATS[row.winner]} · {row.discount / 100}%
                  </Text>
                  <Text style={ui.number}>{credits(payout.payout)} payout</Text>
                </View>
                <Text style={ui.muted}>
                  {row.winner === 0
                    ? `You received ${credits(payout.now)} · ${credits(payout.held)} held`
                    : `Your dividend +${credits(payout.share)} credits`}
                </Text>
              </View>
            )
          })}
        </>
      ) : (
        <>
          <Text style={ui.muted}>All dues prepaid · available credits and holdbacks</Text>
          {SEATS.slice(0, setup.seats).map((name, id) => {
            const won = results.findIndex((row) => row.winner === id)
            const receipts = earnings(results, id, setup)
            return (
              <View key={name} style={[ui.row, ui.rule]}>
                <View>
                  <Text style={ui.number}>
                    {name}
                    {id ? ' · bot' : ''}
                  </Text>
                  <Text style={ui.muted}>
                    {won >= 0
                      ? `Won round ${won + 1}`
                      : setup.mode === 'draw'
                        ? `Drawn for round ${game.order.indexOf(id) + 1}`
                        : 'Waiting to win'}
                  </Text>
                </View>
                <View style={{ alignItems: 'flex-end' }}>
                  <Text style={ui.number}>{credits(receipts.available)} free</Text>
                  <Text style={ui.muted}>{credits(receipts.held)} held</Text>
                </View>
              </View>
            )
          })}
          <ShareCode value={practiceCode(setup)} label="practice code" />
          <Text style={ui.muted}>A code shares the settings only. Each person plays separately.</Text>
        </>
      )}
    </View>
  )
}

export default function PracticeCircle({ intent = 'start' }: { intent?: 'start' | 'create' | 'join' }) {
  const { width } = useWindowDimensions()
  const [game, setGame] = useState<Practice | null>(null)
  const [setup, change] = useState(DEFAULT)
  const [custom, customize] = useState(intent !== 'start')
  const [loaded, setLoaded] = useState(false)
  const [now, setNow] = useState(clock)
  const [discount, setDiscount] = useState(1000)
  const [warning, setWarning] = useState('')
  const [reset, confirmReset] = useState(false)
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null)
  const writes = useRef(Promise.resolve())
  useEffect(() => {
    let active = true
    void store
      .getItem(KEY)
      .then((saved) => {
        if (saved && active) {
          const restored = advance(restorePractice(saved), clock())
          setGame(restored)
          change(restored.setup)
          setDiscount(restored.bid ?? 1000)
        }
      })
      .catch(() => setWarning('Saved practice could not be loaded. Start a new circle.'))
      .finally(() => {
        if (active) setLoaded(true)
      })
    const timer = setInterval(() => {
      const current = clock()
      setNow(current)
      setGame((last) => (last ? advance(last, current) : null))
    }, 1000)
    return () => {
      active = false
      clearInterval(timer)
    }
  }, [])
  useEffect(() => {
    if (!loaded || warning) return
    writes.current = writes.current
      .then(() => (game ? store.setItem(KEY, JSON.stringify(game)) : store.deleteItem(KEY)))
      .catch(() => setWarning('Unable to save on this device. Keep the app open to finish.'))
  }, [game, loaded, warning])

  const results = game?.results ?? []
  const round = results.length
  const finished = round === setup.seats
  const won = results.some((r) => r.winner === 0)
  const { available, held, total } = earnings(results, 0, setup)
  const bid = preview(discount, round, setup)
  const remaining = (game?.deadline ?? now) - now
  const pot = potOf(setup)
  const start = () => {
    const current = clock()
    setWarning('')
    setNow(current)
    setDiscount(1000)
    confirmReset(false)
    setGame(begin(current, setup))
    scroll.current?.scrollTo({ y: 0 })
  }
  const settings = (
    <Button
      quiet
      label={custom ? 'Hide settings' : 'Customize or enter code'}
      onPress={() => {
        customize(!custom)
        scroll.current?.scrollTo({ y: 0 })
      }}
    />
  )
  return (
    <SafeAreaView
      style={{ flex: 1, backgroundColor: color.paper }}
      edges={['bottom', 'left', 'right', ...(intent === 'start' ? ['top' as const] : [])]}
    >
      <ScrollView
        ref={scroll}
        style={ui.screen}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[ui.content, { maxWidth: 540, width: '100%', alignSelf: 'center' }]}
      >
        <View style={[ui.row, { marginBottom: 16 }]}>
          <Text style={ui.title}>Chit</Text>
          <Text style={ui.muted}>Offline practice · simulated credits</Text>
        </View>
        {warning ? <Text style={ui.error}>{warning}</Text> : null}
        {!loaded ? (
          <Text style={ui.text}>Restoring practice…</Text>
        ) : (
          <>
            <View style={ui.hero}>
              <View style={ui.row}>
                <View style={{ gap: 3, flex: 1 }}>
                  <Text style={ui.light}>
                    {!game
                      ? `${setup.seats} members · ${setup.seats} rounds`
                      : finished
                        ? 'Circle complete · your total'
                        : `Round ${round + 1} of ${setup.seats} · ${countdown(remaining)} left`}
                  </Text>
                  <Text adjustsFontSizeToFit numberOfLines={1} style={[ui.figure, width < 350 && { fontSize: 26 }]}>
                    {finished ? credits(total) : credits(pot) + ' pot'}
                  </Text>
                </View>
                <Seats dark count={setup.seats} wins={round} />
              </View>
              {!game ? (
                <Text style={ui.light}>
                  You and {setup.seats - 1} bots each pay {setup.credits} credits per minute.{' '}
                  {setup.mode === 'auction'
                    ? 'Offer the biggest discount to win early. The others split the discount.'
                    : 'The draw sets the payout order.'}{' '}
                  Each member wins once.
                </Text>
              ) : finished ? (
                <Text
                  style={ui.light}
                >{`You paid ${credits(pot)} and received ${credits(total)} including dividends. Net change ${credits(total - pot)}.`}</Text>
              ) : (
                <>
                  <Text style={ui.light}>
                    {credits(available)} available · {credits(held)} held back
                  </Text>
                  <Bar dark value={1 - remaining / PERIOD} label="Time elapsed this round" />
                </>
              )}
            </View>
            {!game && custom && <PracticeSetup setup={setup} change={change} />}
            {(!game || finished) && (
              <View style={{ gap: 8, marginBottom: 14 }}>
                <Button label={game ? 'Practice again' : 'Start offline practice'} onPress={start} />
                {game ? (
                  <Button
                    label="New settings"
                    quiet
                    onPress={() => {
                      setGame(null)
                      customize(true)
                    }}
                  />
                ) : (
                  settings
                )}
              </View>
            )}
            {game && !finished && (
              <View style={[ui.card, { gap: 12 }]}>
                {setup.mode === 'draw' ? (
                  <Text style={ui.text}>
                    {SEATS[game.order[round]]} will receive the full pot this round. Your turn is round{' '}
                    {game.order.indexOf(0) + 1}.
                  </Text>
                ) : won || round === setup.seats - 1 ? (
                  <Text style={ui.text}>
                    {won
                      ? 'You already won. Each prepaid round releases part of your holdback.'
                      : 'The last pot is yours, with no discount or holdback.'}
                  </Text>
                ) : (
                  <>
                    <View style={ui.row}>
                      <Text style={ui.title}>Your discount</Text>
                      <Text style={[ui.title, { color: color.accent }]}>{discount / 100}%</Text>
                    </View>
                    <Slider
                      accessibilityLabel="Practice discount"
                      minimumValue={0}
                      maximumValue={3000}
                      step={100}
                      value={discount}
                      onValueChange={setDiscount}
                      minimumTrackTintColor={color.accent}
                      thumbTintColor={color.accent}
                    />
                    <View style={ui.row}>
                      <Text style={ui.muted}>Take now if you win</Text>
                      <Text style={ui.number}>{credits(bid.now)}</Text>
                    </View>
                    <View style={ui.row}>
                      <Text style={ui.muted}>Released as you pay</Text>
                      <Text style={ui.number}>{credits(bid.held)}</Text>
                    </View>
                    <View style={ui.row}>
                      <Text style={ui.muted}>Each other member gets</Text>
                      <Text style={ui.number}>{credits(bid.share)}</Text>
                    </View>
                    <Button
                      label={game.bid === null ? 'Place practice bid' : 'Update bid'}
                      disabled={remaining <= 0 || discount === game.bid}
                      onPress={() => {
                        if (clock() < game.deadline)
                          setGame((current) => (current === game ? { ...game, bid: discount } : current))
                      }}
                    />
                    {game.bid !== null && (
                      <Text accessibilityLiveRegion="polite" style={[ui.muted, { textAlign: 'center' }]}>
                        Your bid is {game.bid / 100}%
                      </Text>
                    )}
                  </>
                )}
                <Button
                  label="Settle round now"
                  quiet
                  onPress={() => setGame((current) => (current === game ? advance(game, clock(), true) : current))}
                />
              </View>
            )}
            {game && <PracticeLedger game={game} />}
            <Text style={ui.muted}>
              All dues are prepaid in this simulation. No wallet, real funds or repayment record.
            </Text>
            {game && !finished && (
              <View style={{ marginTop: 16, gap: 8 }}>
                {reset && <Text style={ui.text}>Discard all practice bids and results on this device?</Text>}
                <Button
                  quiet
                  label={reset ? 'Keep playing' : 'Change practice settings'}
                  onPress={() => confirmReset(!reset)}
                />
                {reset && (
                  <Button
                    label="Discard and configure"
                    onPress={() => {
                      setGame(null)
                      confirmReset(false)
                      customize(true)
                      scroll.current?.scrollTo({ y: 0 })
                    }}
                  />
                )}
              </View>
            )}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  )
}
