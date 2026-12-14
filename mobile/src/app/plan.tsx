/** Plan a weekly circle: choose terms, check them against a budget, and sign them as a message for others to review. */
import React, { useState } from 'react'
import { Text } from 'react-native'

import { useNow } from '../lib/app.tsx'
import { Status } from '../lib/parts.tsx'
import { PracticeSetup } from '../lib/PracticeCircle.tsx'
import { PracticeRates, usePracticeRates } from '../lib/PracticeRates.tsx'
import { Screen } from '../lib/Screen'
import { ui } from '../lib/theme.ts'
import { WalletPlan } from '../lib/WalletPlan.tsx'
import { DEFAULT } from '../../core/practice.ts'

export default function Plan() {
  const [setup, change] = useState(DEFAULT)
  const rates = usePracticeRates(useNow(), null)
  return (
    <Screen>
      <Status />
      <Text style={[ui.text, { marginBottom: 14 }]}>Signs a message with your wallet. Nothing is sent to Solana.</Text>
      <PracticeSetup setup={setup} change={change} />
      <PracticeRates rates={rates} setup={setup} />
      <WalletPlan setup={setup} change={change} rate={rates.rate} />
    </Screen>
  )
}
