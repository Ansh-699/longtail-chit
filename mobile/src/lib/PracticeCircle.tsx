import { WalletPlan } from './WalletPlan.tsx'
import React, { useEffect, useRef, useState } from 'react'
import { ScrollView, Text, TextInput, useWindowDimensions, View } from 'react-native'
import Svg, { Path } from 'react-native-svg'
import { SafeAreaView } from 'react-native-safe-area-context'

import {
  advance,
  begin,
  credits,
  DEFAULT,
  earnings,
  equivalent,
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
import type { UnitPrice } from '../../core/worker.ts'
import { PracticeRates, usePracticeRates } from './PracticeRates.tsx'
import { countdown } from '../../core/model.ts'
import { Bar, Button } from './parts.tsx'
import { DiscountSlider, Options, Seats, ShareCode } from './controls.tsx'
import CircleScene from './CircleScene'
import { store } from './platform.ts'
import { color, ui, seatsPalette } from './theme.ts'

const KEY = 'chit.practice.v1'
const clock = () => Math.floor(Date.now() / 1000)

function PracticeHeader({ compact }: { compact: boolean }) {
  return (
    <View style={[ui.row, { paddingVertical: compact ? 14 : 20, borderBottomColor: color.line, borderBottomWidth: 1 }]}>
      <View style={[ui.row, { gap: 8 }]}>
        <Svg width={compact ? 34 : 42} height={compact ? 34 : 42} viewBox="0 0 42 42">
          <Path d="M35 18A16 16 0 1 1 21 5" fill="none" stroke={color.accent} strokeWidth={8} strokeLinecap="round" />
          <Path d="M33 0Q34 8 42 9Q34 10 33 18Q32 10 24 9Q32 8 33 0" fill="#FFB72E" />
          <Path d="M14 21Q20 29 26 21" fill="none" stroke={color.accent} strokeWidth={3} strokeLinecap="round" />
        </Svg>
        <Text style={[ui.headline, { fontSize: compact ? 27 : 33, letterSpacing: -1.1 }]}>Chit</Text>
      </View>
      <View style={[ui.row, { gap: 16 }]}>
        {!compact && <Text style={ui.muted}>No real funds</Text>}
        <View
          style={[
            ui.row,
            { gap: 7, backgroundColor: color.tint, borderRadius: 40, paddingHorizontal: 14, paddingVertical: 8 },
          ]}
        >
          <Svg
            width={17}
            height={17}
            viewBox="0 0 20 20"
            fill="none"
            stroke={color.accent}
            strokeWidth={1.7}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <Path d="M10 1.5Q14 4 17 4V9Q17 15 10 18.5Q3 15 3 9V4Q6 4 10 1.5Z M7.2 9.6L9.3 11.6L13.2 7.8" />
          </Svg>
          <Text style={[ui.muted, { fontWeight: '600', color: '#5027BB' }]}>Practice credits</Text>
        </View>
      </View>
    </View>
  )
}

function CircleRules({ setup, wide }: { setup: Setup; wide: boolean }) {
  const rules = [
    {
      title: 'Build the pot',
      text: `Each member puts in ${setup.credits} credits per round. That makes ${setup.seats * setup.credits} credits in the pot.`,
      path: 'M4 8A8 3 0 1 0 20 8A8 3 0 1 0 4 8M4 8V17A8 3 0 0 0 20 17V8M4 12.5A8 3 0 0 0 20 12.5',
      ink: '#6F37D8',
      fill: '#EEE6FF',
    },
    {
      title: setup.mode === 'auction' ? 'Bid in private' : 'Draw the order',
      text:
        setup.mode === 'auction'
          ? 'Offer the biggest discount to win early. The others split your discount.'
          : 'The draw sets a random order. Each winner takes the full pot.',
      path: 'M5 10H19V21H5ZM8 10V7A4 4 0 0 1 16 7V10M12 14V17',
      ink: '#AB590A',
      fill: '#FFF2CD',
    },
    {
      title: 'Take turns',
      text: `Each round lasts a minute. After ${setup.seats} rounds, everyone has won once.`,
      path: 'M20 11A8 8 0 0 0 5 8M5 4V8H9M4 13A8 8 0 0 0 19 16M19 20V16H15',
      ink: '#147965',
      fill: '#D7F8EF',
    },
  ]
  return (
    <View style={[ui.card, { padding: wide ? 32 : 22, gap: wide ? 28 : 22 }]}>
      <Text accessibilityRole="header" style={[ui.title, { fontSize: wide ? 27 : 23, lineHeight: 32 }]}>
        How the circle works
      </Text>
      <View style={{ flexDirection: wide ? 'row' : 'column', gap: wide ? 32 : 24 }}>
        {rules.map(({ title, text, path, ink, fill }) => (
          <View key={title} style={[{ flexDirection: 'row', gap: 14 }, wide && { flex: 1 }]}>
            <View
              style={{
                backgroundColor: fill,
                width: 42,
                height: 42,
                borderRadius: 16,
                alignItems: 'center',
                justifyContent: 'center',
              }}
            >
              <Svg
                width={24}
                height={24}
                viewBox="0 0 24 24"
                fill="none"
                stroke={ink}
                strokeWidth={1.8}
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <Path d={path} />
              </Svg>
            </View>
            <View style={{ flex: 1, gap: 5 }}>
              <Text style={[ui.number, { fontSize: 18 }]}>{title}</Text>
              <Text style={[ui.muted, { fontSize: 15, lineHeight: 22 }]}>{text}</Text>
            </View>
          </View>
        ))}
      </View>
    </View>
  )
}

function PracticeSetup({ setup, change }: { setup: Setup; change: (value: Setup) => void }) {
  const [code, setCode] = useState('')
  const [feedback, setFeedback] = useState('')
  return (
    <View style={[ui.card, { gap: 10, padding: useWindowDimensions().width >= 860 ? 24 : 16 }]}>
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
        placeholder="Enter a practice code"
        placeholderTextColor={color.muted}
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

function SeatMarker({ id }: { id: number }) {
  return <View style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: seatsPalette[id] }} />
}

function PracticeLedger({ game, rate }: { game: Practice; rate?: UnitPrice }) {
  const { setup, results } = game
  const [section, select] = useState<'Rounds' | 'Members'>('Rounds')
  return (
    <View style={[ui.card, { gap: 12, padding: useWindowDimensions().width >= 860 ? 24 : 16 }]}>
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
            <>
              <Text style={ui.title}>Round history</Text>
              {rate && <Text style={ui.muted}>Estimates use the displayed rate for all rounds.</Text>}
            </>
          )}
          {results.map((row, i) => {
            const payout = preview(row.discount, i, setup)
            return (
              <View key={i} style={[ui.rule, { gap: 4 }]}>
                <View style={ui.row}>
                  <View style={ui.row}>
                    <SeatMarker id={row.winner} />
                    <Text style={ui.number}>
                      {i + 1}. {SEATS[row.winner]} · {row.discount / 100}%
                    </Text>
                  </View>
                  <Text style={ui.number}>{credits(payout.payout)} payout</Text>
                </View>
                <Text style={ui.muted}>
                  {row.winner === 0
                    ? `You received ${credits(payout.now)} · ${credits(payout.held)} held`
                    : `Your dividend +${credits(payout.share)} credits`}
                </Text>
                {rate && (
                  <Text style={ui.muted}>
                    Payout ≈ {equivalent(payout.payout, rate)} · Your share ≈{' '}
                    {equivalent(row.winner === 0 ? payout.now : payout.share, rate)}
                  </Text>
                )}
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
                  <View style={[ui.row, { justifyContent: 'flex-start' }]}>
                    <SeatMarker id={id} />
                    <Text style={ui.number}>
                      {name}
                      {id ? ' · bot' : ''}
                    </Text>
                  </View>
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

export default function PracticeCircle({
  intent = 'start',
  walletPlans = false,
}: {
  walletPlans?: boolean
  intent?: 'start' | 'create' | 'join'
}) {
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
  const [savedGame, setSavedGame] = useState<Practice | null>(null)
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
      .then(() => setSavedGame(game))
      .catch(() => setWarning('Unable to save on this device. Keep the app open to finish.'))
  }, [game, loaded, warning])

  const results = game?.results ?? []
  const round = results.length
  const finished = round === setup.seats
  const rates = usePracticeRates(now, game && !finished ? round : null)
  const { rate } = rates
  const panel = <PracticeRates rates={rates} setup={setup} />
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
      icon={
        <Svg
          width={18}
          height={18}
          viewBox="0 0 24 24"
          fill="none"
          stroke={color.ink}
          strokeWidth={1.8}
          strokeLinecap="round"
        >
          <Path d="M3 7H7M13 7H21M3 17H12M18 17H21M7 7A3 3 0 1 0 13 7A3 3 0 1 0 7 7 M12 17A3 3 0 1 0 18 17A3 3 0 1 0 12 17" />
        </Svg>
      }
      label={custom ? 'Hide settings' : 'Customize or enter code'}
      onPress={() => {
        customize(!custom)
        scroll.current?.scrollTo({ y: 0 })
      }}
    />
  )
  const wide = width >= 860
  const landing = !game && !custom
  const fontSize = wide ? Math.min(82, width * 0.061) : Math.min(56, width * 0.13)
  const winner = results.at(-1)?.winner
  const actionBar = (
    <View style={{ gap: 12, flexDirection: width >= 1070 && landing ? 'row' : 'column', flexWrap: 'wrap' }}>
      <Button
        label={game ? 'Practice again' : 'Start practice'}
        onPress={start}
        icon={
          <Svg width={17} height={17} viewBox="0 0 18 18">
            <Path d="M4 3Q4 1 6 2L16 8Q17.5 9 16 10L6 16Q4 17 4 15Z" fill="white" />
          </Svg>
        }
      />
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
  )
  const scene = (
    <View
      style={[
        { width: '100%', aspectRatio: 660 / 500, alignSelf: 'center' },
        !wide && { maxWidth: landing ? 420 : 270 },
      ]}
    >
      <CircleScene seats={setup.seats} winner={winner} />
    </View>
  )
  return (
    <SafeAreaView
      style={{ flex: 1, backgroundColor: color.paper }}
      edges={['bottom', 'left', 'right', ...(intent === 'start' ? ['top' as const] : [])]}
    >
      <ScrollView
        ref={scroll}
        style={{ flex: 1 }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{
          width: '100%',
          maxWidth: wide ? 1280 : 610,
          paddingHorizontal: wide ? Math.min(50, width * 0.04) : 18,
          paddingBottom: 36,
          alignSelf: 'center',
        }}
      >
        <PracticeHeader compact={!wide} />
        {warning ? <Text style={ui.error}>{warning}</Text> : null}
        {!loaded ? (
          <Text style={ui.text}>Restoring practice…</Text>
        ) : (
          <>
            {landing ? (
              <View
                style={{
                  flexDirection: wide ? 'row' : 'column-reverse',
                  alignItems: 'center',
                  paddingTop: wide ? 42 : 0,
                  paddingBottom: wide ? 54 : 28,
                  gap: wide ? 0 : 6,
                }}
              >
                <View style={[wide ? { width: '47%' } : { width: '100%' }, { gap: wide ? 24 : 17 }]}>
                  <Text
                    accessibilityRole="header"
                    style={{
                      fontSize,
                      lineHeight: fontSize * 1.06,
                      fontWeight: '700',
                      color: color.ink,
                      letterSpacing: -fontSize * 0.028,
                    }}
                  >
                    {'Save together.\nTake turns.'}
                  </Text>
                  <Text
                    style={{ color: color.muted, fontSize: wide ? 20 : 17, lineHeight: wide ? 30 : 24, maxWidth: 465 }}
                  >
                    Try a circle with {setup.seats - 1} bots. Each credit represents one simulated USDC. Everyone wins
                    once.
                  </Text>
                  {panel}
                  {actionBar}
                </View>
                <View style={{ width: wide ? '53%' : '100%' }}>{scene}</View>
              </View>
            ) : (
              <View
                style={{
                  flexDirection: wide ? 'row' : 'column',
                  alignItems: 'flex-start',
                  gap: wide ? 38 : 12,
                  paddingTop: wide ? 36 : 16,
                }}
              >
                <View style={[wide ? { flex: 1 } : { width: '100%' }, { gap: wide ? 16 : 12 }]}>
                  {game ? (
                    <>
                      <View style={[ui.hero, { padding: wide ? 28 : 18, marginBottom: 0, gap: 8 }]}>
                        <View style={[ui.row, { flexWrap: 'nowrap' }]}>
                          <View style={{ gap: 4, flex: 1 }}>
                            <Text style={[ui.light, { color: color.lime, fontWeight: '600' }]}>
                              {finished
                                ? 'Circle complete · your total'
                                : `Round ${round + 1} of ${setup.seats} · ${countdown(remaining)} left`}
                            </Text>
                            <Text
                              accessibilityRole="header"
                              adjustsFontSizeToFit
                              numberOfLines={1}
                              style={[
                                ui.figure,
                                wide && { fontSize: 48, lineHeight: 58 },
                                width < 350 && { fontSize: 26 },
                              ]}
                            >
                              {finished ? credits(total) : credits(pot) + ' pot'}
                            </Text>
                          </View>
                          <Seats dark count={setup.seats} wins={round} />
                        </View>
                        {finished ? (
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
                        {rate && (
                          <Text style={ui.light}>
                            {finished
                              ? `Received ≈ ${equivalent(total, rate)} · Net ≈ ${equivalent(total - pot, rate)}`
                              : `Pot ≈ ${equivalent(pot, rate)} · Free ≈ ${equivalent(available, rate)}`}
                          </Text>
                        )}
                      </View>
                      {scene}
                      {winner !== undefined && (
                        <View style={[ui.row, { justifyContent: 'center' }]}>
                          <SeatMarker id={winner} />
                          <Text accessibilityLiveRegion="polite" style={ui.number}>
                            {SEATS[winner]} won round {round}
                          </Text>
                        </View>
                      )}
                      {(wide || finished) && panel}
                      {finished && actionBar}
                    </>
                  ) : wide ? (
                    <>
                      <Text style={ui.headline}>Your practice circle</Text>
                      <Text style={[ui.text, { color: color.muted }]}>
                        {setup.seats} members · {setup.seats} rounds · {setup.seats * setup.credits} credits per pot
                      </Text>
                      {scene}
                    </>
                  ) : null}
                </View>
                <View style={wide ? { flex: 1 } : { width: '100%' }}>
                  {!game && (
                    <>
                      <PracticeSetup setup={setup} change={change} />
                      <View style={{ gap: 14 }}>
                        {panel}
                        {actionBar}
                      </View>
                    </>
                  )}
                  {game && !finished && (
                    <View style={[ui.card, { gap: wide ? 18 : 12, padding: wide ? 26 : 16 }]}>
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
                          <DiscountSlider
                            label="Practice discount"
                            max={3000}
                            step={100}
                            value={discount}
                            onChange={setDiscount}
                          />
                          <View style={ui.row}>
                            <Text style={ui.muted}>Take now if you win</Text>
                            <Text style={ui.number}>{credits(bid.now)}</Text>
                          </View>
                          <View style={ui.row}>
                            <Text style={ui.muted}>Released over later rounds</Text>
                            <Text style={ui.number}>{credits(bid.held)}</Text>
                          </View>
                          <View style={ui.row}>
                            <Text style={ui.muted}>Each other member gets</Text>
                            <Text style={ui.number}>{credits(bid.share)}</Text>
                          </View>
                          {rate && (
                            <View style={[ui.rule, { gap: 4 }]}>
                              <Text style={ui.muted}>Discount ≈ {equivalent(pot - bid.payout, rate)}</Text>
                              <Text style={ui.number}>Take now ≈ {equivalent(bid.now, rate)}</Text>
                              <Text style={ui.muted}>
                                Held ≈ {equivalent(bid.held, rate)} · Each share ≈ {equivalent(bid.share, rate)}
                              </Text>
                            </View>
                          )}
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
                              {savedGame === game
                                ? `Your bid is ${game.bid / 100}%`
                                : warning
                                  ? 'Bid not saved'
                                  : 'Saving your bid…'}
                            </Text>
                          )}
                        </>
                      )}
                      <Button
                        label="Settle round now"
                        quiet
                        onPress={() =>
                          setGame((current) => (current === game ? advance(game, clock(), true) : current))
                        }
                      />
                    </View>
                  )}
                  {game && !wide && !finished && <View style={{ marginBottom: 14 }}>{panel}</View>}
                  {game && <PracticeLedger game={game} rate={rate} />}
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
                </View>
              </View>
            )}
            {!game && walletPlans && <WalletPlan setup={setup} change={change} rate={rate} />}
            {!game && (
              <View style={!landing && { marginTop: 26 }}>
                <CircleRules setup={setup} wide={wide} />
              </View>
            )}
            <Text style={[ui.muted, { textAlign: 'center', marginTop: 16 }]}>
              Each credit represents one simulated USDC. Practice results stay on this device.
            </Text>
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  )
}
