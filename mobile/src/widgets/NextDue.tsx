/**
 * Home screen widget: the next contribution and when it is due. Rendered
 * by `react-native-android-widget` from what the app last saved for it;
 * the widget itself reads nothing from the network.
 */
import React from 'react'
import { Platform } from 'react-native'
import * as SecureStore from 'expo-secure-store'
import type { Circle } from 'chit-client'
import {
  FlexWidget,
  TextWidget,
  registerWidgetTaskHandler,
  requestWidgetUpdate,
  requestPinWidget,
  getWidgetInfo,
} from 'react-native-android-widget'

import { ATTRIBUTION, unitOf, units } from '../../core/model.ts'

export interface NextDueProps {
  /** "Chit · round 2 of 5" */
  title: string
  /** "5,000 INR" */
  due: string
  /** Scheduled local date. */
  when: string
}

export function NextDue({ title, due, when }: NextDueProps) {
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
      <TextWidget text={due} style={{ fontSize: 18, color: '#0b6e4f' }} />
      <TextWidget text={when} style={{ fontSize: 12, color: '#6b705c' }} />
      <TextWidget
        text={ATTRIBUTION.coingecko.text}
        clickAction="OPEN_URI"
        clickActionData={{ uri: ATTRIBUTION.coingecko.url }}
        style={{ fontSize: 9, color: '#6b705c' }}
      />
    </FlexWidget>
  )
}

// Only store the member's chosen schedule. Prices, bids and balances stay out.
const KEY = 'chit.widget.schedule'
const widgetName = 'NextDue'
type Schedule = { start: number; period: number; rounds: number; amount: string }

async function render() {
  const data = await SecureStore.getItemAsync(KEY)
  if (data) {
    const { start, period, rounds, amount }: Schedule = JSON.parse(data)
    const index = Math.max(0, Math.ceil((Date.now() / 1000 - start) / period))
    if (index < rounds) {
      const when = new Date((start + index * period) * 1000).toLocaleString()
      return <NextDue title={`Chit · round ${index + 1} of ${rounds}`} due={amount} when={`Scheduled ${when}`} />
    }
  }
  return <NextDue title="Chit" due="Open your circles" when="Select a schedule in a circle" />
}

if (Platform.OS === 'android') {
  registerWidgetTaskHandler(async ({ widgetInfo, widgetAction, renderWidget }) => {
    if (widgetInfo.widgetName === widgetName && widgetAction !== 'WIDGET_DELETED') renderWidget(await render())
  })
}

export async function pinDue(circle: Circle) {
  const schedule: Schedule = {
    start: Number(circle.startAt),
    period: Number(circle.period),
    rounds: circle.rounds,
    amount: `${units(circle.contributionUnits)} ${unitOf(circle.unit).code}`,
  }
  await SecureStore.setItemAsync(KEY, JSON.stringify(schedule))
  if ((await getWidgetInfo(widgetName)).length) await requestWidgetUpdate({ widgetName, renderWidget: render })
  else if (!(await requestPinWidget({ widgetName }))) throw new Error('Add Chit from your home screen’s Widgets menu.')
}

export async function clearDue() {
  if (Platform.OS !== 'android') return
  await SecureStore.deleteItemAsync(KEY)
  await requestWidgetUpdate({ widgetName, renderWidget: render })
}
