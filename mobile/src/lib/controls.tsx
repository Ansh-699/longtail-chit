import * as Clipboard from 'expo-clipboard'
import React, { useState } from 'react'
import { Platform, Pressable, Share, Text, View } from 'react-native'
import QRCode from 'react-native-qrcode-svg'
import Svg, { Circle } from 'react-native-svg'
import type { Address } from '@solana/kit'

import { joinLink } from '../../core/model.ts'
import { Button } from './parts.tsx'
import { color, ui } from './theme.ts'

/** Each dot is a seat. A filled dot has already won. */
export function Seats({ count, wins, dark = false }: { count: number; wins: number; dark?: boolean }) {
  const stroke = dark ? color.lime : color.accent
  return (
    <Svg width={62} height={62} viewBox="0 0 64 64" accessibilityLabel={`${wins} of ${count} seats have won`}>
      <Circle cx={32} cy={32} r={23} stroke={stroke} strokeOpacity={0.5} strokeWidth={1.5} fill="none" />
      {Array.from({ length: count }, (_, i) => {
        const angle = (i * 2 * Math.PI) / count
        return (
          <Circle
            key={i}
            cx={32 + 23 * Math.sin(angle)}
            cy={32 - 23 * Math.cos(angle)}
            r={Math.min(6, 48 / count)}
            stroke={stroke}
            strokeWidth={2}
            fill={i < wins ? stroke : dark ? color.ink : color.card}
          />
        )
      })}
    </Svg>
  )
}

export function Options<T extends string | number>({
  label,
  value,
  onChange,
  items,
}: {
  label: string
  value: T
  onChange: (v: T) => void
  items: { value: T; label: string }[]
}) {
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap' }}
    >
      {items.map((item) => (
        <Pressable
          accessibilityRole="radio"
          key={item.label}
          accessibilityState={{ checked: item.value === value }}
          accessibilityLabel={item.label}
          onPress={() => onChange(item.value)}
          style={({ pressed }) => ({
            flexGrow: 1,
            minHeight: 44,
            paddingHorizontal: 10,
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: 12,
            backgroundColor: value === item.value ? color.tint : color.card,
            borderWidth: 1,
            borderColor: value === item.value ? color.accent : color.line,
            opacity: pressed ? 0.7 : 1,
          })}
        >
          <Text style={[ui.text, { fontWeight: value === item.value ? '600' : '400' }]}>{item.label}</Text>
        </Pressable>
      ))}
    </View>
  )
}

export function ShareCode({ value, label }: { value: string; label: string }) {
  const [notice, setNotice] = useState('')
  async function share() {
    try {
      if (Platform.OS === 'web') {
        if (!(await Clipboard.setStringAsync(value))) throw new Error()
        setNotice('Copied.')
      } else await Share.share({ message: value })
    } catch {
      setNotice('Select the code above to copy it manually.')
    }
  }
  return (
    <View style={{ gap: 6 }}>
      <Text selectable style={[ui.text, { textAlign: 'center', fontVariant: ['tabular-nums'] }]}>
        {value}
      </Text>
      <Button quiet label={(Platform.OS === 'web' ? 'Copy ' : 'Share ') + label} onPress={() => void share()} />
      {!!notice && (
        <Text accessibilityLiveRegion="polite" style={ui.muted}>
          {notice}
        </Text>
      )}
    </View>
  )
}

export function Invite({ circle }: { circle: Address }) {
  const value = joinLink(circle)
  return (
    <View style={[ui.card, { gap: 14 }]}>
      <Text style={ui.title}>Invite members</Text>
      <Text style={ui.muted}>Scan in Chit or paste the link to review terms before joining.</Text>
      <View style={{ alignSelf: 'center', padding: 8 }}>
        <QRCode value={value} size={176} />
      </View>
      <ShareCode value={value} label="invite link" />
    </View>
  )
}
