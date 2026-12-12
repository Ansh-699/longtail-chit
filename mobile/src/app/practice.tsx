/** Practice: one tap creates a circle on the valueless practice mint; four bots fill it and the rounds last a minute. */
import { useRouter } from 'expo-router'
import React, { useState } from 'react'
import { Text, View } from 'react-native'

import { useApp } from '../lib/app.tsx'
import { Button, Status } from '../lib/parts.tsx'
import { chainConfig, extra } from '../lib/platform.ts'
import PracticeCircle from '../lib/PracticeCircle.tsx'
import { ui } from '../lib/theme.ts'
import { createSteps, practiceTerms } from '../../core/chain.ts'

export default function Practice() {
  const app = useApp()
  const router = useRouter()
  const [offline, setOffline] = useState(!extra.privyAppId)
  if (offline) return <PracticeCircle />
  const start = async () => {
    if (!app.wallet) return
    const now = Math.floor(Date.now() / 1000)
    const { open } = await app.sessionFor()
    const { circle, steps } = await createSteps(chainConfig, {
      organiser: app.wallet.address,
      terms: practiceTerms(now, BigInt(now)),
      mint: chainConfig.practiceMint,
      deposit: 100_000_000n,
      openSession: open,
    })
    if (await app.act(steps)) {
      await app.remember(circle)
      router.replace(`/circle/${circle}` as never)
    }
  }
  return (
    <View style={ui.screen}>
      <Status />
      <View style={ui.card}>
        <Text style={ui.title}>Try a whole circle in five minutes</Text>
        <Text style={[ui.text, { marginVertical: 10 }]}>
          Five seats: you and four bots. Rounds open every minute. You pay in practice tokens that are worth nothing,
          bid against the bots, and see what winning early or late does to what you take home.
        </Text>
        <Text style={ui.muted}>
          Devnet requires 105 practice tokens from the organiser (5 stake and 100 for dues) and about 0.1 devnet SOL for
          rent and fees. Practice leaves your repayment record unchanged.
        </Text>
      </View>
      <Button label="Try offline without a wallet" onPress={() => setOffline(true)} />
      {extra.cluster === 'solana:devnet' && (
        <View style={{ marginTop: 12 }}>
          <Button
            quiet
            label="Start on devnet"
            disabled={!app.wallet || !!app.busy}
            onPress={() => app.attempt(start)}
          />
        </View>
      )}
    </View>
  )
}
