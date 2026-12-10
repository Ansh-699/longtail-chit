/** Create: five steps, then the QR code members scan to join. */
import { MODE, SEALING, CONSTANTS, type Terms } from 'chit-client'
import { useRouter } from 'expo-router'
import { useQuery } from '@tanstack/react-query'
import React, { useState } from 'react'
import { ScrollView, Text, TextInput, View } from 'react-native'
import QRCode from 'react-native-qrcode-svg'

import { useApp, useNow } from '../lib/app.tsx'
import { Attribution, Button, Status } from '../lib/parts.tsx'
import { chainConfig } from '../lib/platform.ts'
import { ui } from '../lib/theme.ts'
import { createSteps, termsProblem } from '../../core/chain.ts'
import { joinLink, UNITS } from '../../core/model.ts'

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
  const app = useApp()
  const router = useRouter()
  const [step, setStep] = useState(0)
  const [unit, setUnit] = useState(1)
  const [contribution, setContribution] = useState('5000')
  const [period, setPeriod] = useState(30 * DAY)
  const [seats, setSeats] = useState('5')
  const [mode, setMode] = useState<number>(MODE.auction)
  const [made, setMade] = useState<string | null>(null)
  const prices = useQuery({ queryKey: ['units'], queryFn: () => app.worker.units() }).data ?? null

  const now = useNow()
  const contributionUnits = BigInt(Math.round((Number(contribution) || 0) * 1_000_000))
  const price = prices?.units.find((u) => u.slot === unit)?.usdcPerUnit
  const inUsdc = price ? (Number(contribution) || 0) * price : null
  const terms: Terms = {
    id: BigInt(now),
    unit,
    seatsMax: Number(seats) || 0,
    mode,
    // Sealed in the private rollup where it is available; commit and reveal works everywhere.
    sealing: SEALING.commitReveal,
    altIndex: CONSTANTS.noAlt,
    contributionUnits,
    // The stake is one contribution, in USDC atoms at today's price.
    stake: BigInt(Math.round((inUsdc ?? 0) * 1_000_000)),
    period,
    window: Math.floor(period / 7),
    onTime: Math.floor(period / 14),
    fillDeadline: now + 14 * DAY,
    maxDiscountBps: 3_000,
    lateBps: 500,
    holdbackBps: 2_000,
    holdbackNewBps: 5_000,
  }
  const problem = termsProblem(terms, now)

  const create = async () => {
    if (!app.wallet) return
    const { open } = await app.sessionFor()
    const { circle, steps } = await createSteps(chainConfig, {
      organiser: app.wallet.address,
      terms,
      mint: chainConfig.usdcMint,
      openSession: open,
    })
    if (await app.act(steps)) {
      await app.remember(circle)
      setMade(circle)
    }
  }

  if (made)
    return (
      <View style={[ui.screen, { alignItems: 'center' }]}>
        <Text style={[ui.title, { marginVertical: 16 }]}>Your circle is open</Text>
        <QRCode value={joinLink(made as never)} size={240} />
        <Text style={[ui.muted, { marginVertical: 16, textAlign: 'center' }]}>
          Members scan this to join. It starts when every seat is taken.
        </Text>
        <Button label="Open the circle" onPress={() => router.replace(`/circle/${made}` as never)} />
      </View>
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
        {inUsdc === null ? 'Price not available right now.' : `About ${inUsdc.toFixed(2)} USDC today.`}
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
      <Text style={ui.muted}>One round per member: {seats || '0'} rounds in all.</Text>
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
      <Text style={ui.muted}>
        Each member posts a stake of one contribution. A winner’s first circle holds back half the pot until they keep
        paying.
      </Text>
      {problem && <Text style={ui.error}>{problem}</Text>}
    </View>,
  ]

  return (
    <ScrollView style={ui.screen}>
      <Status />
      <Text style={ui.muted}>Step {step + 1} of 5</Text>
      <View style={[ui.card, { marginTop: 8 }]}>{pages[step]}</View>
      <View style={[ui.row, { gap: 8 }]}>
        <View style={{ flex: 1 }}>
          <Button label="Back" quiet disabled={step === 0} onPress={() => setStep(step - 1)} />
        </View>
        <View style={{ flex: 1 }}>
          {step < 4 ? (
            <Button label="Next" onPress={() => setStep(step + 1)} />
          ) : (
            <Button label="Create circle" disabled={!!problem || !app.wallet} onPress={() => void create()} />
          )}
        </View>
      </View>
    </ScrollView>
  )
}
