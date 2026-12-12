import { useQuery } from '@tanstack/react-query'
import { isAddress, type Address } from '@solana/kit'
import { CONSTANTS, MODE, seatOf } from 'chit-client'
import { CameraView, useCameraPermissions } from 'expo-camera'
import { useLocalSearchParams, useRouter } from 'expo-router'
import React, { useState } from 'react'
import { ScrollView, Text, TextInput, View } from 'react-native'

import { useApp, useCircle, useNow, useRecord } from '../lib/app.tsx'
import { Attribution, Button, Status, short } from '../lib/parts.tsx'
import { chainConfig, previewOnly } from '../lib/platform.ts'
import PracticeCircle from '../lib/PracticeCircle.tsx'
import { ui } from '../lib/theme.ts'
import { joinSteps } from '../../core/chain.ts'
import {
  dueNow,
  estimate,
  paymentUnit,
  parseJoinLink,
  recordSummary,
  roundActions,
  unitOf,
  units,
} from '../../core/model.ts'

export default function Join() {
  return previewOnly ? <PracticeCircle intent="join" /> : <JoinCircle />
}

function JoinCircle() {
  const params = useLocalSearchParams<{ c?: string }>()
  const app = useApp()
  const router = useRouter()
  const [permission, requestPermission] = useCameraPermissions()
  const [scan, setScan] = useState(false)
  const [input, setInput] = useState('')
  const [error, setError] = useState('')
  const [circle, setCircle] = useState<Address | null>(
    typeof params.c === 'string' && isAddress(params.c) ? params.c : null,
  )
  const { view, missing, failed, refresh } = useCircle(circle)
  const now = useNow()
  const prices = useQuery({
    queryKey: ['units'],
    queryFn: () => app.worker.units(),
    enabled: !!view,
    refetchInterval: 60_000,
  }).data
  const record = useRecord()
  const eligibility = recordSummary(record.data ?? null)
  function accept(text: string) {
    const value = text.trim()
    const next = parseJoinLink(value) ?? (isAddress(value) ? value : null)
    if (!next) {
      setError('Use a Chit invite link or circle address.')
      return
    }
    setError('')
    setScan(false)
    setCircle(next)
  }
  const reset = (
    <Button
      label="Use another invite"
      quiet
      onPress={() => {
        setInput('')
        setCircle(null)
      }}
    />
  )
  if (!circle)
    return (
      <ScrollView style={ui.screen} contentContainerStyle={ui.content} keyboardShouldPersistTaps="handled">
        <Status />
        <View style={[ui.card, { gap: 12 }]}>
          <Text style={ui.title}>Open an invitation</Text>
          <Text style={ui.text}>
            Paste the invite from a member or scan their QR code. You can review the terms before paying.
          </Text>
          <TextInput
            autoCorrect={false}
            autoCapitalize="none"
            accessibilityLabel="Invite link or circle address"
            placeholder="chit://join?c=…"
            value={input}
            onChangeText={(value) => {
              setInput(value)
              setError('')
            }}
            style={ui.input}
          />
          <Button label="Review terms" disabled={!input.trim()} onPress={() => accept(input)} />
          {error && <Text style={ui.error}>{error}</Text>}
        </View>
        {scan && permission?.granted && (
          <CameraView
            style={{ height: 280, marginBottom: 12 }}
            barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
            onBarcodeScanned={({ data }) => accept(data)}
          />
        )}
        <Button
          quiet
          label={scan ? 'Stop scanning' : 'Scan QR code'}
          onPress={() =>
            app.attempt(async () => {
              if (scan) {
                setScan(false)
                return
              }
              if (permission?.granted || (await requestPermission()).granted) setScan(true)
              else setError('Camera access is off. Paste a link above or allow access in Android settings.')
            })
          }
        />
      </ScrollView>
    )
  if (!view)
    return (
      <View style={[ui.screen, { gap: 14 }]}>
        <Text style={ui.text}>
          {missing
            ? 'No circle found at this address.'
            : failed
              ? 'Could not reach the circle.'
              : 'Looking up the circle…'}
        </Text>
        {(missing || failed) && <Button label="Retry" onPress={refresh} />}
        {reset}
      </View>
    )
  const c = view.circle
  const unit = unitOf(c.unit)
  const due = dueNow(c, view.live, view.ref, now).due ?? estimate(prices, c.unit, c.contributionUnits, now)
  const practice = (c.flags & CONSTANTS.circleFlags.practice) !== 0
  const open = roundActions(c, view.live, now, app.wallet?.address ?? null).join
  const member = !!app.wallet && seatOf(c, app.wallet.address) !== -1
  const token = paymentUnit(c)
  const mintOk = c.mint === (practice ? chainConfig.practiceMint : chainConfig.usdcMint)
  async function openCircle() {
    if (!circle) return
    await app.remember(circle)
    router.replace(`/circle/${circle}` as never)
  }
  async function join() {
    if (!app.wallet || !circle || !due || !open || !mintOk || (!practice && !eligibility.canJoin)) return
    const session = await app.sessionFor()
    const steps = await joinSteps(chainConfig, {
      wallet: app.wallet.address,
      circle,
      mint: c.mint,
      deposit: due,
      openSession: session.open,
    })
    if (await app.act(steps)) await openCircle()
  }
  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <Status />
      <View style={ui.hero}>
        <Text style={ui.light}>
          Organiser {short(c.organiser)} · {c.mode === MODE.auction ? 'Auction' : 'Draw'}
        </Text>
        <Text style={ui.figure}>
          {units(c.contributionUnits)} {unit.code}
        </Text>
        <Text style={ui.light}>
          Per round · {c.seats} of {c.seatsMax} seats taken
        </Text>
      </View>
      <View style={[ui.card, { gap: 10 }]}>
        <Text style={ui.title}>What you’ll pay</Text>
        <Text style={ui.text}>
          Stake of {units(c.stake)} {token}, returned at the end unless used for a shortfall.
        </Text>
        <Text style={ui.text}>
          First deposit {due ? units(due) + ' ' + token : 'awaiting a fresh price'}. Contributions can change each
          round.
        </Text>
        <Text style={ui.text}>
          Late fee {c.lateBps / 100}% · new winner holdback {c.holdbackNewBps / 100}%
        </Text>
        {c.mode === MODE.auction && (
          <Text style={ui.text}>
            Maximum bid {c.maxDiscountBps / 100}% ·{' '}
            {c.sealing === CONSTANTS.sealing.tee ? 'sealed' : 'commit and reveal'}
          </Text>
        )}
        <Text style={ui.muted}>
          An unpaid seat can be forced to take a discounted pot with its payout held. Default after winning affects your
          record. Rent and network fees also apply.
        </Text>
        <Attribution />
      </View>
      <View style={{ gap: 10 }}>
        {member || view.receipt ? (
          <Button label="Open my circle" onPress={() => app.attempt(openCircle)} />
        ) : !open ? (
          <Text style={ui.error}>This circle is no longer taking members.</Text>
        ) : !mintOk ? (
          <Text style={ui.error}>This circle uses a different mint from this build.</Text>
        ) : !app.wallet ? (
          <Button label="Connect wallet to join" disabled={!!app.busy} onPress={() => void app.login()} />
        ) : !practice && !eligibility.canJoin ? (
          <View style={{ gap: 10 }}>
            <Text style={ui.text}>
              {eligibility.verified
                ? 'A default on this wallet prevents joining.'
                : 'Verify your Seeker on the Record tab before joining.'}
            </Text>
            <Button label="Check my record" quiet onPress={() => router.push('/record' as never)} />
          </View>
        ) : (
          <Button
            label={due ? `Join and pay ${units(c.stake + due)} ${token}` : 'Waiting for a fresh price'}
            disabled={!due || !!app.busy || failed}
            onPress={() => app.attempt(join)}
          />
        )}
        {reset}
      </View>
    </ScrollView>
  )
}
