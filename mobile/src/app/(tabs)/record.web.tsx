/** The website's record page: any wallet's repayment record, read from Solana devnet by address. No wallet is connected. */
import { Link, Tabs } from 'expo-router'
import React from 'react'
import { ScrollView, Text } from 'react-native'

import { Attribution } from '../../lib/parts.tsx'
import { ReadOnly, RecordLookup } from '../../lib/readonly.web.tsx'
import { color, ui } from '../../lib/theme.ts'

export default function RecordPage() {
  return (
    <ScrollView style={ui.screen} contentContainerStyle={[ui.content, { gap: 12 }]}>
      <Tabs.Screen options={{ tabBarStyle: { display: 'none' } }} />
      <Text accessibilityRole="header" style={ui.headline}>
        Repayment records
      </Text>
      <ReadOnly />
      <RecordLookup />
      <Link href={'/' as never} style={{ color: color.accent, fontSize: 15, textDecorationLine: 'underline' }}>
        Circles on devnet now
      </Link>
      {/* The site's data credit, on every page. */}
      <Attribution />
    </ScrollView>
  )
}
