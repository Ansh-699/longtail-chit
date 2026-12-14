/** Repayment history across circles, from the connected wallet's record. */
import React, { useState } from 'react'
import { ScrollView, Text, View } from 'react-native'

import { useApp, useRecord } from '../../lib/app.tsx'
import { Button, Status } from '../../lib/parts.tsx'
import { extra } from '../../lib/platform.ts'
import { color, ui } from '../../lib/theme.ts'
import { recordSummary, TEST_TABLE_NOTE } from '../../../core/model.ts'

export default function RecordTab() {
  const { wallet, worker, signText, attempt, busy } = useApp()
  const { data: record = null, refetch, isPending, isError } = useRecord()
  const [note, setNote] = useState('')
  if (!wallet)
    return (
      <View style={ui.screen}>
        <Text style={ui.muted}>Connect your wallet to see your record.</Text>
      </View>
    )
  if (isPending)
    return (
      <View style={ui.screen}>
        <Text style={ui.muted}>Checking your record…</Text>
      </View>
    )
  if (isError)
    return (
      <View style={ui.screen}>
        <Button label="Retry loading record" onPress={() => void refetch()} />
      </View>
    )
  const summary = recordSummary(record)
  const verify = async () => {
    setNote('')
    await worker.verifySeeker(wallet.address, signText)
    const result = await refetch()
    setNote(
      recordSummary(result.data ?? null).verified
        ? 'Genesis Token verified.'
        : 'Verification sent. Waiting for your record to update.',
    )
  }
  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <Status />
      <View style={ui.hero}>
        <Text style={[ui.light, { color: color.lime }]}>Repayment history</Text>
        <Text style={ui.figure}>
          {summary.onTimeShare === null ? 'No rounds yet' : `${Math.round(summary.onTimeShare * 100)}% on time`}
        </Text>
        <Text style={ui.light}>{record || extra.features.seekerCircles ? summary.lines[0] : 'No record yet.'}</Text>
      </View>
      {record && (
        <View style={[ui.card, { gap: 14 }]}>
          <Text style={ui.title}>Contributions</Text>
          {(
            [
              ['Paid on time', record.roundsOnTime],
              ['Paid late', record.roundsLate],
              ['Covered by security', record.covered],
              ['Defaults', record.defaults],
            ] as const
          ).map(([label, count]) => (
            <View key={label} style={[ui.row, ui.rule]}>
              <Text style={ui.text}>{label}</Text>
              <Text style={ui.number}>{count}</Text>
            </View>
          ))}
          <Text style={ui.muted}>Covered rounds used a stake, a held payout or a guarantee.</Text>
        </View>
      )}
      {extra.features.seekerCircles ? (
        <View style={[ui.card, { gap: 12 }]}>
          <Text style={ui.title}>{summary.verified ? 'Verified Seeker' : 'Verify your Seeker'}</Text>
          <Text style={ui.text}>
            {summary.canJoin
              ? 'This record is eligible to join real circles.'
              : record?.defaults
                ? 'A default on this record prevents joining real circles.'
                : 'Real circles require a verified Seeker Genesis Token.'}
          </Text>
          {!summary.verified && <Button disabled={!!busy} label="Verify my Seeker" onPress={() => attempt(verify)} />}
          {!!note && <Text style={ui.muted}>{note}</Text>}
          <Button quiet label="Refresh record" onPress={() => void refetch()} />
        </View>
      ) : (
        <View style={[ui.card, { gap: 12 }]}>
          <Text style={ui.title}>Seeker-verified circles are switched off in this devnet build</Text>
          <Text style={ui.text}>
            This is the record Solana devnet holds for your wallet. Only a Seeker-verified circle writes to it, and this
            build can neither verify a Seeker nor open one.
          </Text>
          <Button quiet label="Refresh record" onPress={() => void refetch()} />
        </View>
      )}
      <Text style={ui.muted}>Test-token tables · {TEST_TABLE_NOTE}</Text>
    </ScrollView>
  )
}
