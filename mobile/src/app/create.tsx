/** Create: five steps, then the QR code members scan to join. */
import { MODE, SEALING, CONSTANTS, type Terms } from 'chit-client'
import { useRouter } from 'expo-router'
import { useQuery } from '@tanstack/react-query'
import React, { useState } from 'react'
import { ScrollView, Text, TextInput, View } from 'react-native'
import { Screen } from '../lib/Screen'
import { Invite, Options } from '../lib/controls.tsx'
import type { Address } from '@solana/kit'

import { useApp, useNow, useRecord } from '../lib/app.tsx'
import { Attribution, Button, Status } from '../lib/parts.tsx'
import { chainConfig, extra } from '../lib/platform.ts'
import { ui } from '../lib/theme.ts'
import { createSteps, termsProblem } from '../../core/chain.ts'
import { estimate, money, parseAmount, recordSummary, UNITS, units, unitOf } from '../../core/model.ts'

const DAY = 86_400
const PERIODS = [
  { label: 'Weekly', seconds: 7 * DAY },
  { label: 'Every two weeks', seconds: 14 * DAY },
  { label: 'Monthly', seconds: 30 * DAY },
]

function Choice<T>({
  options,
  value,
  onChange,
  label,
}: {
  options: { label: string; value: T }[]
  value: T
  onChange: (v: T) => void
  label: string
}) {
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={{ gap: 8, marginVertical: 8 }}>
      {options.map((option) => (
        <Button
          key={option.label}
          label={`${option.value === value ? '● ' : '○ '}${option.label}`}
          quiet
          onPress={() => onChange(option.value)}
        />
      ))}
    </View>
  )
}

export default function Create() {
  // A circle in USDC admits only Seeker-verified wallets, which this build cannot verify.
  if (!extra.features.seekerCircles)
    return (
      <View style={[ui.screen, { gap: 12 }]}>
        <Text style={ui.title}>Seeker-verified circles are switched off in this devnet build</Text>
        <Text style={ui.text}>
          A test-token table needs no Seeker check: join the open table, or host your own, from the home screen.
        </Text>
      </View>
    )
  return <NewCircle />
}

function NewCircle() {
  const app = useApp()
  const router = useRouter()
  const [step, setStep] = useState(0)
  const [unit, setUnit] = useState(1)
  const [contribution, setContribution] = useState('5000')
  const [period, setPeriod] = useState(30 * DAY)
  const [seats, setSeats] = useState('5')
  const [mode, setMode] = useState<number>(MODE.auction)
  const [made, setMade] = useState<Address | null>(null)
  const [sealing, setSealing] = useState<number>(SEALING.commitReveal)
  const prices = useQuery({ queryKey: ['units'], queryFn: () => app.worker.units(), refetchInterval: 60_000 }).data
  const record = useRecord()

  const now = useNow()
  const contributionUnits = parseAmount(contribution)
  const stake = estimate(prices, unit, contributionUnits, now) ?? 0n
  const terms: Terms = {
    id: BigInt(now),
    unit,
    seatsMax: Number(seats) || 0,
    mode,
    // Sealed in the private rollup where it is available; commit and reveal works everywhere.
    sealing,
    altIndex: CONSTANTS.noAlt,
    contributionUnits,
    // The stake is one contribution, in USDC atoms at today's price.
    stake,
    period,
    window: Math.floor(period / 7),
    onTime: Math.floor(period / 14),
    fillDeadline: now + 14 * DAY,
    maxDiscountBps: 3_000,
    lateBps: 500,
    holdbackBps: 2_000,
    holdbackNewBps: 5_000,
  }
  const problem =
    termsProblem(terms, now) ??
    (!stake
      ? 'A fresh price and a valid contribution are required.'
      : !recordSummary(record.data ?? null).canJoin
        ? 'Your wallet must be eligible. Check the Record tab.'
        : null)

  const pageProblem =
    step === 1
      ? !contributionUnits
        ? 'Enter a positive amount with up to six decimal places.'
        : !stake
          ? 'Waiting for a fresh unit price.'
          : null
      : step === 3 && (!/^\d+$/.test(seats) || Number(seats) < CONSTANTS.minSeats || Number(seats) > CONSTANTS.maxSeats)
        ? 'Choose 3 to 32 members.'
        : null
  const create = async () => {
    if (!app.wallet || problem) return
    const { open } = await app.sessionFor()
    const { circle, steps } = await createSteps(chainConfig, {
      organiser: app.wallet.address,
      terms,
      mint: chainConfig.usdcMint,
      deposit: stake,
      openSession: open,
    })
    if (await app.act(steps, undefined, circle)) {
      await app.remember(circle)
      setMade(circle)
    }
  }

  if (made)
    return (
      <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
        <Text style={[ui.headline, { marginBottom: 16 }]}>Your circle is open</Text>
        <Invite circle={made} />
        <Button label="Open the circle" onPress={() => router.replace(`/circle/${made}` as never)} />
      </ScrollView>
    )

  const pages = [
    <View key="unit">
      <Text style={ui.title}>What do you save in?</Text>
      <Choice
        label="Unit"
        value={unit}
        onChange={setUnit}
        options={UNITS.map((u) => ({ label: `${u.name} (${u.code})`, value: u.slot as number }))}
      />
      <Text style={ui.muted}>
        Contributions are counted in this unit and paid in USDC at the price when each round opens.
      </Text>
    </View>,
    <View key="amount">
      <Text style={ui.title}>How much each round?</Text>
      <TextInput
        style={[ui.input, { marginVertical: 12 }]}
        accessibilityLabel="Contribution"
        keyboardType="decimal-pad"
        value={contribution}
        onChangeText={setContribution}
      />
      <Text style={ui.text}>
        {!stake ? 'Enter an amount with a current price.' : `About ${money(stake)} USDC today.`}
      </Text>
      <Attribution />
    </View>,
    <View key="period">
      <Text style={ui.title}>How often?</Text>
      <Choice
        label="Period"
        value={period}
        onChange={setPeriod}
        options={PERIODS.map((p) => ({ label: p.label, value: p.seconds }))}
      />
    </View>,
    <View key="seats">
      <Text style={ui.title}>How many members?</Text>
      <TextInput
        style={[ui.input, { marginVertical: 12 }]}
        accessibilityLabel="Seats"
        keyboardType="number-pad"
        value={seats}
        onChangeText={setSeats}
      />
      <Text style={ui.muted}>Choose 3 to 32 members. Each member wins once.</Text>
    </View>,
    <View key="mode">
      <Text style={ui.title}>Who takes the pot?</Text>
      <Choice
        label="Mode"
        value={mode}
        onChange={setMode}
        options={[
          { label: 'Whoever bids to take the least (auction)', value: MODE.auction as number },
          { label: 'A drawn order (lottery)', value: MODE.lottery as number },
        ]}
      />
      {mode === MODE.auction && extra.rollupLogin && !!chainConfig.validator && (
        <View style={{ gap: 10, marginVertical: 8 }}>
          <Options
            label="Bid privacy"
            items={[
              { value: SEALING.commitReveal, label: 'Commit and reveal' },
              { value: SEALING.tee, label: 'Sealed bids' },
            ]}
            value={sealing}
            onChange={setSealing}
          />
          <Text style={ui.muted}>
            {sealing === SEALING.tee
              ? 'Only the program reads the bid amount. Sending a bid remains visible.'
              : 'Reveal in the last quarter of the bidding window for your bid to count.'}
          </Text>
        </View>
      )}
      <Text style={[ui.number, { marginVertical: 10 }]}>
        {units(contributionUnits)} {unitOf(unit).code} · {PERIODS.find((p) => p.seconds === period)?.label} · {seats}{' '}
        seats
      </Text>
      <Text style={ui.muted}>
        The first deposit covers one estimated round. New winners have 50% held back, returning winners 20%. A late
        contribution costs 5% extra. After 14 days the circle can start with at least three members.
      </Text>
      {!!stake && (
        <Text style={ui.text}>
          You pay {money(stake)} USDC for the stake and {money(stake)} for the first deposit, plus rent and fees.
        </Text>
      )}
      <Attribution />
      {problem && <Text style={ui.error}>{problem}</Text>}
    </View>,
  ]

  return (
    <Screen>
      <Status />
      <Text style={ui.muted}>Step {step + 1} of 5</Text>
      <View style={[ui.card, { marginTop: 8 }]}>
        {pages[step]}
        {pageProblem && <Text style={ui.error}>{pageProblem}</Text>}
      </View>
      <View style={[ui.row, { gap: 8 }]}>
        <View style={{ flex: 1 }}>
          <Button label="Back" quiet disabled={step === 0} onPress={() => setStep(step - 1)} />
        </View>
        <View style={{ flex: 1 }}>
          {step < 4 ? (
            <Button label="Next" disabled={!!pageProblem} onPress={() => setStep(step + 1)} />
          ) : (
            <Button
              label="Create circle"
              disabled={!!problem || !!app.busy || !app.wallet}
              onPress={() => app.attempt(create)}
            />
          )}
        </View>
      </View>
    </Screen>
  )
}
