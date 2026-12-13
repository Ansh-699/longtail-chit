import { useMobileWallet } from '@wallet-ui/react-native-kit'
import React, { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { readRecord } from '../../core/chain.ts'
import { chainConfig, l1 } from './platform.ts'
import { Share, Text, TextInput, View } from 'react-native'
import { encodePlan, planMessage, verifyPlan, weeklyBudget, PLAN_LIFETIME } from '../../core/plan.ts'
import { equivalent, practiceCode, type Setup } from '../../core/practice.ts'
import { signatureOf } from '../../core/wallet.ts'
import type { UnitPrice } from '../../core/worker.ts'
import { Attribution, Button } from './parts.tsx'
import { color, ui } from './theme.ts'

const clock = () => Math.floor(Date.now() / 1000)

export function WalletPlan({
  setup,
  change,
  rate,
}: {
  setup: Setup
  change: (setup: Setup) => void
  rate?: UnitPrice
}) {
  const { account, connect, disconnect, signMessages } = useMobileWallet()
  const [busy, setBusy] = useState(false)
  const [budget, setBudget] = useState({ code: '', value: '' })
  const [input, setInput] = useState('')
  const [error, setError] = useState('')
  const [signed, setSigned] = useState<{ code: string; plan: Awaited<ReturnType<typeof verifyPlan>> } | null>(null)
  const [review, setReview] = useState(false)
  const value = budget.code === rate?.code ? budget.value : ''
  const limit = rate && weeklyBudget(value, rate)
  const expires = signed ? signed.plan.issued + PLAN_LIFETIME : 0
  const valid = !!signed && clock() < expires && practiceCode(signed.plan.setup) === practiceCode(setup)
  const own = valid && signed.plan.owner === account?.address
  const organizer = valid ? signed.plan.owner : account?.address
  const record = useQuery({
    queryKey: ['proposal-record', chainConfig.program, organizer],
    enabled: !!organizer,
    retry: false,
    queryFn: async () => {
      if (!organizer || (await l1.getGenesisHash().send()) !== 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG')
        throw new Error('Expected devnet')
      return readRecord({ l1, rollup: l1 }, chainConfig, organizer)
    },
  })
  const run = async (action: () => Promise<unknown>, message: string) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action()
    } catch {
      setError(message)
    } finally {
      setBusy(false)
    }
  }
  const sign = async () => {
    if (!account) return
    const proposal = { owner: account.address, setup, issued: clock() }
    const signature = signatureOf(await signMessages(planMessage(proposal)))
    const code = encodePlan(proposal, signature)
    const plan = await verifyPlan(code, clock())
    setSigned({ code, plan })
  }
  const verify = async () => {
    setSigned(null)
    const plan = await verifyPlan(input, clock())
    change(plan.setup)
    setSigned({ code: input.trim(), plan })
  }
  return (
    <View style={[ui.card, { gap: 12, padding: 16, marginTop: 16 }]}>
      <Text accessibilityRole="header" style={ui.title}>
        Plan a weekly circle
      </Text>
      <Text style={ui.text}>
        {setup.seats} people · {setup.mode} · {setup.seats} weeks
      </Text>
      <Text style={ui.number}>
        {setup.credits} USDC a week · {setup.credits * setup.seats} total each
      </Text>
      {rate ? (
        <>
          <Text style={ui.muted}>
            Today that’s about {equivalent(BigInt(setup.credits) * 1_000_000n, rate)} a week. Rates can change.
          </Text>
          <TextInput
            accessibilityLabel="Weekly budget"
            style={ui.input}
            placeholder={'Your weekly budget in ' + rate.code}
            placeholderTextColor={color.muted}
            keyboardType="decimal-pad"
            value={value}
            maxLength={19}
            onChangeText={(v) => setBudget({ code: rate.code, value: v.replace(',', '.') })}
          />
          {value !== '' && (
            <Text accessibilityLiveRegion="polite" style={ui.text}>
              {limit == null
                ? 'Enter a positive amount.'
                : limit < setup.credits
                  ? 'Over budget by ' + (setup.credits - limit).toFixed(2) + ' USDC a week. Try a smaller contribution.'
                  : 'Fits today with ' + (limit - setup.credits).toFixed(2) + ' USDC left per week.'}
            </Text>
          )}
          <Attribution />
        </>
      ) : (
        <Text style={ui.muted}>The budget check needs a live rate. Retry rates above.</Text>
      )}
      <Text style={ui.muted}>
        Sign these terms for others to review for seven days. No payment, login or deposit. Practice rounds run
        separately.
      </Text>
      {organizer && (
        <View style={{ gap: 5 }}>
          <Text style={ui.number}>Organizer history · Solana devnet</Text>
          {record.isError ? (
            <Button quiet label="Retry record lookup" onPress={() => void record.refetch()} />
          ) : (
            <Text style={ui.muted}>
              {record.isPending
                ? 'Checking repayment history…'
                : record.data
                  ? record.data.roundsOnTime +
                    ' on time · ' +
                    record.data.roundsLate +
                    ' late · ' +
                    record.data.defaults +
                    ' defaults'
                  : 'No verified record found. Practice rounds never count toward repayment history.'}
            </Text>
          )}
        </View>
      )}
      {account ? (
        <>
          <Text selectable style={ui.muted}>
            {account.address}
          </Text>
          <Button
            label="Sign proposal"
            disabled={busy}
            onPress={() => run(sign, 'Signature not verified. Try signing again in your wallet.')}
          />
          <Button
            label="Disconnect"
            quiet
            disabled={busy}
            onPress={() =>
              run(async () => {
                await disconnect()
                setSigned(null)
              }, 'Could not disconnect.')
            }
          />
        </>
      ) : (
        <Button
          label="Connect Solana wallet"
          disabled={busy}
          onPress={() => run(() => connect(), 'Open a Mobile Wallet Adapter wallet on this phone and try again.')}
        />
      )}
      {valid && (
        <View style={{ gap: 8 }}>
          <Text accessibilityLiveRegion="polite" style={ui.number}>
            Signature verified
          </Text>
          <Text selectable style={ui.text}>
            Organizer · {signed.plan.owner}
          </Text>
          <Text style={ui.muted}>
            Compare the address directly with your organizer. Review by {new Date(expires * 1000).toLocaleDateString()}.
          </Text>
          <Text selectable style={ui.muted}>
            {signed.code}
          </Text>
          {own && (
            <Button
              label="Share proposal"
              disabled={busy}
              onPress={() => run(() => Share.share({ message: signed.code }), 'Select and copy the code above.')}
            />
          )}
        </View>
      )}
      <Button label={review ? 'Hide verifier' : 'Verify an invitation'} quiet onPress={() => setReview(!review)} />
      {review && (
        <>
          <TextInput
            accessibilityLabel="Signed invitation"
            style={ui.input}
            placeholder="Paste the chit1 code"
            autoCapitalize="none"
            autoCorrect={false}
            value={input}
            onChangeText={(v) => {
              setInput(v)
              setSigned(null)
            }}
          />
          <Button
            label="Verify and preview terms"
            disabled={busy || !input.trim()}
            onPress={() => run(verify, 'Invalid or expired proposal. Ask the organizer for a fresh code.')}
          />
        </>
      )}
      {busy && <Text style={ui.muted}>Waiting for confirmation…</Text>}
      {error && (
        <Text accessibilityRole="alert" style={ui.error}>
          {error}
        </Text>
      )}
    </View>
  )
}
