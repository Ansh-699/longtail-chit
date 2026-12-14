/** Plan a weekly circle: choose terms, check them against a budget, and sign them as a message for others to review. */
import React, { useState } from 'react'
import { Text, View } from 'react-native'

import { useNow } from '../lib/app.tsx'
import { Options } from '../lib/controls.tsx'
import { Status } from '../lib/parts.tsx'
import { PracticeRates, usePracticeRates } from '../lib/PracticeRates.tsx'
import { Screen } from '../lib/Screen'
import { ui } from '../lib/theme.ts'
import { WalletPlan } from '../lib/WalletPlan.tsx'
import { DEFAULT, PRACTICE_DUES, PRACTICE_SEATS, type Setup } from '../../core/practice.ts'

/** The plan's terms. Nothing here is simulated: the tutorial has its own card for its own settings. */
function Terms({ setup, change }: { setup: Setup; change: (value: Setup) => void }) {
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
      <Text style={ui.muted}>USDC per person each week</Text>
      <Options
        label="USDC a week"
        value={setup.credits}
        items={PRACTICE_DUES.map((value) => ({ value, label: String(value) }))}
        onChange={(value) => change({ ...setup, credits: value })}
      />
      <Text style={ui.muted}>How the winner is picked</Text>
      <Options
        label="Payout order"
        value={setup.mode}
        items={[
          { value: 'auction', label: 'Highest bid' },
          { value: 'draw', label: 'Random draw' },
        ]}
        onChange={(mode: Setup['mode']) => change({ ...setup, mode })}
      />
    </View>
  )
}

export default function Plan() {
  const [setup, change] = useState(DEFAULT)
  const rates = usePracticeRates(useNow(), null)
  return (
    <Screen>
      <Status />
      <Text style={[ui.text, { marginBottom: 8 }]}>Signs a message with your wallet. Nothing is sent to Solana.</Text>
      <Text style={[ui.muted, { marginBottom: 14 }]}>
        A plan is a proposal for a weekly circle in USDC. This devnet build opens no such circle: its tables use test
        tokens.
      </Text>
      <Terms setup={setup} change={change} />
      <PracticeRates rates={rates} setup={setup} unit="USDC" />
      <WalletPlan setup={setup} change={change} rate={rates.rate} />
    </Screen>
  )
}
