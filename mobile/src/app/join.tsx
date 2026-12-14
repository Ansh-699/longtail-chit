import { useQuery } from '@tanstack/react-query'
import { isAddress, type Address } from '@solana/kit'
import { CONSTANTS, MODE, seatOf, U64_MAX } from 'chit-client'
import { CameraView, useCameraPermissions } from 'expo-camera'
import { useLocalSearchParams, useRouter } from 'expo-router'
import React, { useState } from 'react'
import { Text, TextInput, View } from 'react-native'

import { useApp, useCircle, useFunds, useNow, useRecord } from '../lib/app.tsx'
import { Attribution, Button, Status, short } from '../lib/parts.tsx'
import { chainConfig, extra } from '../lib/platform.ts'
import { Screen } from '../lib/Screen'
import { ui } from '../lib/theme.ts'
import { firstGuaranteeStep, guaranteeTargets, joinDeposit, joinSteps, type CircleView } from '../../core/chain.ts'
import { Options } from '../lib/controls.tsx'
import {
  dueNow,
  estimate,
  organiserName,
  paymentUnit,
  parseAmount,
  parseJoinLink,
  recordSummary,
  roundActions,
  TEST_TABLE_NOTE,
  unitOf,
  units,
} from '../../core/model.ts'

function Guarantee({
  view,
  wallet,
  failed,
  done,
  cancel,
  refresh,
}: {
  view: CircleView
  wallet: Address
  failed: boolean
  done: () => Promise<void>
  cancel: () => void
  refresh: () => void
}) {
  const app = useApp()
  const [choice, setChoice] = useState<{ member: Address; seat: number } | null>(null)
  const [value, setValue] = useState('')
  const [review, setReview] = useState(false)
  const targets = guaranteeTargets(chainConfig, view, wallet)
  if (!targets.length)
    return (
      <View style={[ui.card, { gap: 10 }]}>
        <Text style={ui.text}>No seats are currently available to guarantee.</Text>
        <Button quiet label="Back to invitation" onPress={cancel} />
      </View>
    )
  const disabled = !!app.busy || failed
  const selected = targets.find((t) => t.seat === choice?.seat && t.member === choice.member)
  const amount = parseAmount(value)
  const valid = amount > 0n && amount <= U64_MAX - view.committed.guaranteed
  const token = paymentUnit(view.committed)
  const fund = async () => {
    if (!review || !selected || !valid || disabled || app.wallet?.address !== wallet) return
    setReview(false)
    const step = await firstGuaranteeStep(chainConfig, view, wallet, { ...selected, amount })
    if (await app.act([step], undefined, view.address)) await done()
    else refresh()
  }
  return (
    <View style={[ui.card, { gap: 12 }]}>
      <Text style={ui.title}>Guarantee a member</Text>
      <Text style={ui.text}>
        You cover unpaid contributions and late fees after the member’s stake and held payout run out. You cannot join
        this circle, win the pot or earn interest.
      </Text>
      <Text style={ui.muted}>Choose a seat and check the full wallet address with the member.</Text>
      {!review || !selected ? (
        <>
          <Options
            label="Member to guarantee"
            value={selected?.member ?? ''}
            items={targets.map((t) => ({ value: t.member, label: `Seat ${t.seat + 1} · ${short(t.member)}` }))}
            onChange={(member) => {
              setChoice(targets.find((t) => t.member === member) ?? null)
              setReview(false)
            }}
          />
          {choice && !selected && <Text style={ui.error}>This seat changed. Choose a member again.</Text>}
          {selected && (
            <Text selectable style={ui.text}>
              {selected.member}
            </Text>
          )}
          <Text style={ui.muted}>Maximum amount at risk in {token}</Text>
          <TextInput
            accessibilityLabel={`Guarantee amount in ${token}`}
            keyboardType="decimal-pad"
            placeholder="0.00"
            value={value}
            onChangeText={setValue}
            style={ui.input}
          />
          {!!value && !valid && (
            <Text style={ui.error}>Use a positive amount within the token limit, up to six decimal places.</Text>
          )}
          <Button label="Review guarantee" disabled={disabled || !selected || !valid} onPress={() => setReview(true)} />
          <Button label="Cancel guarantee" quiet disabled={disabled} onPress={cancel} />
        </>
      ) : (
        <>
          <Text style={ui.number}>
            Seat {selected.seat + 1} · {units(amount)} {token}
          </Text>
          <Text selectable style={ui.text}>
            {selected.member}
          </Text>
          <Text style={ui.error}>
            You could lose the full {units(amount)} {token}. The member owes you no repayment through Chit.
          </Text>
          <Text style={ui.text}>
            Your wallet sends these funds to the circle vault now. You cannot withdraw early. Collect any unused balance
            when the circle ends, is cancelled or the member leaves. Receipt rent and network fees also apply.
          </Text>
          <Button
            label={`Confirm guarantee of ${units(amount)} ${token}`}
            disabled={disabled || !valid}
            onPress={() => app.attempt(fund)}
          />
          <Button quiet label="Edit guarantee" disabled={disabled} onPress={() => setReview(false)} />
        </>
      )}
    </View>
  )
}

export default function Join() {
  const params = useLocalSearchParams<{ c?: string }>()
  const app = useApp()
  const router = useRouter()
  const [permission, requestPermission] = useCameraPermissions()
  const [scan, setScan] = useState(false)
  const [guarantor, setGuarantor] = useState<Address | null>(null)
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
  const funds = useFunds()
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
        setGuarantor(null)
        setInput('')
        setCircle(null)
      }}
    />
  )
  if (!circle)
    return (
      <Screen>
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
      </Screen>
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
  const backing = guarantor && guarantor === app.wallet?.address
  const mintOk = c.mint === (practice ? chainConfig.practiceMint : chainConfig.usdcMint)
  // A test-token circle is prepaid at join; any other takes its first round.
  const deposit = due ? joinDeposit(c, due) : null
  const cost = deposit === null ? null : c.stake + deposit
  const lacking = practice && cost !== null && !!funds.data && funds.data.tokens < cost
  const admitted = practice || (extra.features.seekerCircles && eligibility.canJoin)
  async function openCircle() {
    if (!circle) return
    await app.remember(circle)
    router.replace(`/circle/${circle}` as never)
  }
  async function join() {
    if (backing || failed || !app.wallet || !circle || deposit === null || !open || !mintOk || !admitted || lacking)
      return
    const session = await app.sessionFor()
    const steps = await joinSteps(chainConfig, {
      wallet: app.wallet.address,
      circle,
      mint: c.mint,
      deposit,
      openSession: session.open,
    })
    if (await app.act(steps, undefined, circle)) await openCircle()
  }
  return (
    <Screen>
      <Status />
      <View style={ui.hero}>
        <Text style={ui.light}>
          {organiserName(c.organiser, extra.hostAddress)} · {c.mode === MODE.auction ? 'Auction' : 'Draw'}
        </Text>
        <Text style={ui.figure}>
          {units(c.contributionUnits)} {unit.code}
        </Text>
        <Text style={ui.light}>
          Per round · {c.seats} of {c.seatsMax} seats taken
        </Text>
      </View>
      <View style={[ui.card, { gap: 10 }]}>
        <Text style={ui.title}>Member terms</Text>
        {due !== null && (
          <Text style={ui.text}>
            Each round is {units(c.contributionUnits)} {unit.code}, paid in {token} at CoinGecko’s price when the round
            opens. Now that is about {units(due)} {token}.
          </Text>
        )}
        <Text style={ui.text}>
          Stake of {units(c.stake)} {token}, returned at the end unless used for a shortfall.
        </Text>
        {practice ? (
          <Text style={ui.text}>
            Deposit of {deposit === null ? 'an amount awaiting a fresh price' : `${units(deposit)} ${token}`}. Prepays
            all rounds; what is unused returns at the end.
          </Text>
        ) : (
          <Text style={ui.text}>
            First deposit {due ? units(due) + ' ' + token : 'awaiting a fresh price'}. Contributions can change each
            round.
          </Text>
        )}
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
          An unpaid seat can be forced to take a discounted pot with its payout held. Default after winning affects the
          member’s record. Rent and network fees also apply.
        </Text>
        {practice && <Text style={ui.muted}>{TEST_TABLE_NOTE}. Test tokens have no value.</Text>}
        <Text style={ui.muted}>
          Joining also authorises a one-tap key on this phone for 24 hours. It can pay your contributions, bid, and
          withdraw to your own token account, and nothing else.
        </Text>
        <Attribution />
      </View>
      <View style={{ gap: 10 }}>
        {backing ? (
          <Guarantee
            key={circle + guarantor}
            view={view}
            wallet={guarantor}
            failed={failed}
            done={openCircle}
            cancel={() => setGuarantor(null)}
            refresh={refresh}
          />
        ) : member || view.receipt ? (
          <Button label="Open my circle" onPress={() => app.attempt(openCircle)} />
        ) : !open ? (
          <Text style={ui.error}>This circle is no longer taking members.</Text>
        ) : !mintOk ? (
          <Text style={ui.error}>This circle uses a different mint from this build.</Text>
        ) : !app.wallet ? (
          <Button label="Connect wallet to join" disabled={!!app.busy} onPress={() => void app.login()} />
        ) : !practice && !extra.features.seekerCircles ? (
          <Text style={ui.text}>Seeker-verified circles are switched off in this devnet build.</Text>
        ) : !admitted ? (
          <View style={{ gap: 10 }}>
            <Text style={ui.text}>
              {eligibility.verified
                ? 'A default on this wallet prevents joining.'
                : 'Verify your Seeker on the Record tab before joining.'}
            </Text>
            <Button label="Check my record" quiet onPress={() => router.push('/record' as never)} />
          </View>
        ) : (
          <>
            <Button
              label={cost === null ? 'Waiting for a fresh price' : `Join and pay ${units(cost)} ${token}`}
              disabled={cost === null || lacking || !!app.busy || failed}
              onPress={() => app.attempt(join)}
            />
            {lacking && (
              <Text style={ui.error}>
                Your wallet holds {units(funds.data?.tokens ?? 0n)} {token}. Get devnet test funds on the home screen
                first.
              </Text>
            )}
          </>
        )}
        {!app.wallet && !open && c.status === CONSTANTS.status.forming && mintOk && (
          <Button label="Connect to review guarantees" disabled={!!app.busy} onPress={() => void app.login()} />
        )}
        {!backing && app.wallet && guaranteeTargets(chainConfig, view, app.wallet.address).length > 0 && (
          <Button
            label="Guarantee a member"
            quiet
            disabled={!!app.busy || failed}
            onPress={() => setGuarantor(app.wallet?.address ?? null)}
          />
        )}
        {failed && <Button quiet label="Retry loading terms" onPress={refresh} />}
        {reset}
      </View>
    </Screen>
  )
}
