/** The simulated circle, kept as a tutorial: it runs on the phone and sends nothing anywhere. */
import React from 'react'
import { Text, View } from 'react-native'

import PracticeCircle from '../lib/PracticeCircle.tsx'
import { color } from '../lib/theme.ts'

export default function Tutorial() {
  return (
    <View style={{ flex: 1, backgroundColor: color.paper }}>
      <Text
        accessibilityRole="header"
        style={{
          backgroundColor: color.ink,
          color: color.lime,
          fontSize: 14,
          fontWeight: '600',
          paddingHorizontal: 18,
          paddingVertical: 10,
          textAlign: 'center',
        }}
      >
        Tutorial · simulated on this device · nothing is sent to Solana
      </Text>
      <PracticeCircle />
    </View>
  )
}
