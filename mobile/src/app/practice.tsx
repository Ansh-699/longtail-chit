/** Practice: one tap creates a circle on the valueless practice mint; four bots fill it and the rounds last a minute. */
import { useRouter } from 'expo-router'
import React from 'react'
import { Text, View } from 'react-native'

import { useApp } from '../lib/app.tsx'
import { Button, Status } from '../lib/parts.tsx'
import { chainConfig } from '../lib/platform.ts'
import { ui } from '../lib/theme.ts'
import { createSteps, practiceTerms } from '../../core/chain.ts'

export default function Practice() {
  const app = useApp()
  const router = useRouter()
  const start = async () => {
    if (!app.wallet) return
    const now = Math.floor(Date.now() / 1000)
    const { open } = await app.sessionFor()
    const { circle, steps } = await createSteps(chainConfig, {
      organiser: app.wallet.address,
      terms: practiceTerms(now, BigInt(now)),
      mint: chainConfig.practiceMint,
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
          Nothing here touches your record or real money. Your wallet needs practice tokens: ask for them in Settings on
          a devnet build.
        </Text>
      </View>
      <Button label="Start a practice circle" disabled={!app.wallet} onPress={() => void start()} />
    </View>
  )
}
