/** Small shared pieces of the screens. */
import React from 'react'
import { ActivityIndicator, Linking, Pressable, Text, View } from 'react-native'

import { explorerUrl } from '../../core/chain.ts'
import { layerName, sentLabel, type Sent } from '../../core/log.ts'
import { ATTRIBUTION, shortAddress } from '../../core/model.ts'
import { useApp } from './app.tsx'
import { extra } from './platform.ts'
import { color, ui } from './theme.ts'

export function Button({
  label,
  onPress,
  quiet,
  disabled,
  icon,
}: {
  label: string
  onPress: () => void
  quiet?: boolean
  disabled?: boolean
  icon?: React.ReactElement
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        quiet ? ui.buttonQuiet : ui.button,
        icon && { flexDirection: 'row', gap: 9 },
        { opacity: disabled ? 0.52 : pressed ? 0.75 : 1 },
      ]}
    >
      {icon}
      <Text style={quiet ? ui.buttonQuietText : ui.buttonText}>{label}</Text>
    </Pressable>
  )
}

/** What the app is doing, or what went wrong, above whatever screen is open. */
export function Status() {
  const { busy, error, clearError } = useApp()
  if (busy)
    return (
      <View style={[ui.card, ui.row]} accessibilityLiveRegion="polite">
        <Text style={ui.text}>{busy}…</Text>
        <ActivityIndicator color={color.accent} />
      </View>
    )
  if (error)
    return (
      <Pressable onPress={clearError} style={[ui.card, { borderColor: color.bad }]} accessibilityRole="alert">
        <Text style={ui.error}>{error}</Text>
        <Text style={ui.muted}>Tap to dismiss</Text>
      </Pressable>
    )
  return null
}

/** A bar from 0 to 1. */
export function Bar({ value, label, dark }: { value: number; label: string; dark?: boolean }) {
  const share = Math.max(0, Math.min(1, value))
  return (
    <View
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(share * 100)}
      style={{
        height: 8,
        borderRadius: 4,
        backgroundColor: dark ? color.inkLine : color.line,
        overflow: 'hidden',
        marginTop: 8,
      }}
    >
      <View
        style={{
          width: `${share * 100}%`,
          height: 8,
          backgroundColor: dark ? color.lime : share === 0 ? color.bad : share < 1 ? color.warn : color.accent,
        }}
      />
    </View>
  )
}

/**
 * CoinGecko's credit, linked: on every screen that shows a price or an
 * amount worked out from one. `onchain` adds GeckoTerminal's, for pool and
 * token data.
 */
export function Attribution({ onchain }: { onchain?: boolean }) {
  const credits = onchain ? [ATTRIBUTION.coingecko, ATTRIBUTION.geckoterminal] : [ATTRIBUTION.coingecko]
  return (
    <View>
      {credits.map(({ text, url }) => (
        <Text key={url} accessibilityRole="link" onPress={() => void Linking.openURL(url)} style={ui.attribution}>
          {text}
        </Text>
      ))}
    </View>
  )
}

export const short = shortAddress

/** Transactions this phone sent, newest first, each linked to an explorer on its own layer. */
export function SentList({ rows }: { rows: Sent[] }) {
  return (
    <>
      {rows.map((row) => (
        <View key={row.signature} style={[ui.rule, { gap: 2 }]}>
          <View style={ui.row}>
            <Text style={ui.number}>{row.label}</Text>
            <Text style={ui.muted}>{layerName(row.layer, extra.cluster)}</Text>
          </View>
          <Text
            accessibilityRole="link"
            accessibilityLabel={sentLabel(row, extra.cluster)}
            onPress={() =>
              void Linking.openURL(explorerUrl(row.layer, row.signature, extra.cluster, extra.rollupRpcUrl))
            }
            style={[ui.attribution, { textAlign: 'left', paddingHorizontal: 0 }]}
          >
            {short(row.signature)} · open in Solana Explorer
          </Text>
        </View>
      ))}
    </>
  )
}
