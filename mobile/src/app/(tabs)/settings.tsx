/** Settings: the wallet, the session key, push messages. */
import React, { useState } from 'react'
import { Text, View } from 'react-native'

import { useApp, useNow } from '../../lib/app.tsx'
import { Attribution, Button, short, Status } from '../../lib/parts.tsx'
import { extra } from '../../lib/platform.ts'
import { ui } from '../../lib/theme.ts'
import { countdown } from '../../../core/model.ts'

export default function Settings() {
  const { wallet, session, login, logout, turnOnPush } = useApp()
  const now = useNow()
  const [push, setPush] = useState<string | null>(null)
  return (
    <View style={ui.screen}>
      <Status />
      <View style={ui.card}>
        <Text style={ui.title}>Wallet</Text>
        <Text style={[ui.text, { marginVertical: 8 }]}>{wallet ? short(wallet.address) : 'Not connected'}</Text>
        {wallet ? (
          <Button label="Sign out" quiet onPress={() => void logout()} />
        ) : (
          <Button label="Connect wallet" onPress={() => void login()} />
        )}
      </View>
      <View style={ui.card}>
        <Text style={ui.title}>One-tap key</Text>
        <Text style={[ui.text, { marginVertical: 8 }]}>
          {session
            ? `Pays, bids and asks for withdrawals without a wallet prompt for another ${countdown(session.expiresAt - now)}. Withdrawals only ever reach your own wallet.`
            : 'Created the next time your wallet signs for a circle.'}
        </Text>
      </View>
      <View style={ui.card}>
        <Text style={ui.title}>Notifications</Text>
        <Text style={[ui.text, { marginVertical: 8 }]}>Round opened, balance short, you won, a dividend arrived.</Text>
        <Button
          label="Turn on notifications"
          quiet
          disabled={!session}
          onPress={() =>
            void turnOnPush()
              .then((on) => setPush(on ? 'On for this phone.' : 'Not allowed in system settings.'))
              .catch((e) => setPush(e instanceof Error ? e.message : 'Could not register.'))
          }
        />
        {push && <Text style={[ui.muted, { marginTop: 8 }]}>{push}</Text>}
        {!session && (
          <Text style={[ui.muted, { marginTop: 8 }]}>Join a circle first: the one-tap key registers this phone.</Text>
        )}
      </View>
      <Text style={ui.muted}>
        {extra.cluster === 'solana:devnet' ? 'Devnet build' : 'Mainnet'} · unit prices from CoinGecko
      </Text>
      <Attribution />
    </View>
  )
}
