import React, { useEffect, useRef, useState } from 'react'
import { Platform, Text, View } from 'react-native'
import { UNITS } from '../../core/model.ts'
import { equivalent, freshRates, potOf, type Setup } from '../../core/practice.ts'
import { workerClient, type Units } from '../../core/worker.ts'
import { Options } from './controls.tsx'
import { Attribution, Button } from './parts.tsx'
import { extra, practiceStore as store } from './platform.ts'
import { color, ui } from './theme.ts'

const key = 'chit.practice.currency'
const origin = Platform.OS === 'web' ? '' : extra.workerUrl || 'https://chit.ansht.in'
const currencies = UNITS.map(({ slot, code }) => ({ value: Number(slot), label: code === 'XAU-G' ? 'Gold' : code }))

export function usePracticeRates(now: number, round: number | null) {
  const [slot, select] = useState(1)
  const [data, setData] = useState<Units | null>(null)
  const loadedAt = useRef(0)
  const [loading, setLoading] = useState(true)
  const [retry, refresh] = useState(0)
  useEffect(() => {
    void store
      .getItem(key)
      .then((code) => {
        const unit = UNITS.find((u) => u.code === code)
        if (unit) select(unit.slot)
      })
      .catch(() => {})
  }, [])
  function choose(next: number) {
    select(next)
    void store.setItem(key, UNITS[next].code).catch(() => {})
  }
  useEffect(() => {
    let active = true
    let controller: AbortController
    async function load() {
      controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 10000)
      setLoading(true)
      try {
        const snapshot = await workerClient(origin, (url) => fetch(url, { signal: controller.signal })).units()
        if (!freshRates(snapshot, Math.floor(Date.now() / 1000))) throw new Error('Invalid rate')
        if (active) {
          loadedAt.current = snapshot.asOf
          setData(snapshot)
        }
      } catch {
        if (active) {
          loadedAt.current = 0
          setData(null)
        }
      } finally {
        clearTimeout(timeout)
        if (active) setLoading(false)
      }
    }
    // Keep using the same fresh snapshot through a full one-minute round.
    if (round !== null && Date.now() / 1000 - loadedAt.current < 120) return
    void load()
    // Idle screens keep refreshing.
    const timer = round === null ? setInterval(load, 120000) : undefined
    return () => {
      active = false
      controller.abort()
      clearInterval(timer)
    }
  }, [round, retry])
  const snapshot = freshRates(data, now) ? data : null
  const rate = snapshot?.units[slot]
  return { slot, choose, rate, asOf: snapshot?.asOf, loading, reload: () => refresh(retry + 1) }
}

/**
 * The rates card of the planner and of the tutorial. `unit` is what the caller counts in ("USDC" in the planner),
 * and `offline` what it adds when no rate is fresh.
 */
export function PracticeRates({
  setup,
  rates,
  unit,
  offline,
}: {
  setup: Setup
  rates: ReturnType<typeof usePracticeRates>
  unit: string
  offline?: string
}) {
  const { slot, choose, rate, asOf, loading, reload } = rates
  const due = BigInt(setup.credits) * 1_000_000n
  return (
    <View style={[ui.card, { gap: 10, padding: 14, marginBottom: 0 }]}>
      <View style={ui.row}>
        <Text style={[ui.number, { color: color.accent }]}>{rate ? 'Live rates' : 'USDC rates'}</Text>
        <Attribution />
      </View>
      <Options label="Display currency" items={currencies} value={slot} onChange={choose} />
      {rate && asOf ? (
        <>
          <View style={ui.row}>
            <View>
              <Text style={ui.muted}>
                Per person · {setup.credits} {unit}
              </Text>
              <Text style={ui.number}>{equivalent(due, rate)}</Text>
            </View>
            <View>
              <Text style={ui.muted}>
                Pot · {setup.credits * setup.seats} {unit}
              </Text>
              <Text style={ui.number}>{equivalent(potOf(setup), rate)}</Text>
            </View>
          </View>
          <Text style={ui.muted}>
            1 USDC ≈ {equivalent(1_000_000n, rate, true)} · {new Date(asOf * 1000).toISOString().slice(11, 19)} UTC
          </Text>
        </>
      ) : loading ? (
        <Text style={ui.muted}>Checking exchange rates…</Text>
      ) : (
        <>
          <Text accessibilityLiveRegion="polite" style={ui.muted}>
            Live rates unavailable.{offline ? ' ' + offline : ''}
          </Text>
          <Button quiet label="Retry rates" onPress={reload} />
        </>
      )}
    </View>
  )
}
