/**
 * Home screen widget: the next contribution and when it is due. Rendered
 * by `react-native-android-widget` from what the app last saved for it;
 * the widget itself reads nothing from the network.
 */
import React from 'react'
import { FlexWidget, TextWidget } from 'react-native-android-widget'

import { ATTRIBUTION } from '../../core/model.ts'

export interface NextDueProps {
  /** "5,000 INR a round" */
  title: string
  /** "About 54.00 USDC" */
  due: string
  /** "Round opens in 2d 4h" */
  when: string
  needsTopUp: boolean
}

export function NextDue({ title, due, when, needsTopUp }: NextDueProps) {
  return (
    <FlexWidget
      clickAction="OPEN_APP"
      style={{
        height: 'match_parent',
        width: 'match_parent',
        backgroundColor: '#ffffff',
        borderRadius: 16,
        padding: 12,
        justifyContent: 'center',
      }}
    >
      <TextWidget text={title} style={{ fontSize: 14, color: '#14213d', fontWeight: '700' }} />
      <TextWidget text={due} style={{ fontSize: 18, color: needsTopUp ? '#b3541e' : '#0b6e4f' }} />
      <TextWidget text={needsTopUp ? `${when} · top up` : when} style={{ fontSize: 12, color: '#6b705c' }} />
      <TextWidget
        text={ATTRIBUTION.coingecko.text}
        clickAction="OPEN_URI"
        clickActionData={{ uri: ATTRIBUTION.coingecko.url }}
        style={{ fontSize: 9, color: '#6b705c' }}
      />
    </FlexWidget>
  )
}
