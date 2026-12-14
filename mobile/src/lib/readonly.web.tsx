/**
 * The website's shared pieces. The website is read-only: it reads Solana
 * devnet, MagicBlock's rollup and Chit's devnet service from the browser
 * and shows what is there. Nothing here signs or sends, and no wallet is
 * ever connected; circles are joined from the Android app.
 */
import { isAddress, type Address } from '@solana/kit'
import { useQuery } from '@tanstack/react-query'
import { Link } from 'expo-router'
import React, { useState } from 'react'
import { Text, TextInput, View } from 'react-native'

import { listCircles, readCircle, readRecord, type Rpcs } from '../../core/chain.ts'
import { recordSummary, shortAddress, type Stage } from '../../core/model.ts'
import { status, type ServiceStatus } from '../../core/service.ts'
import { chainConfig, extra, fetcher, l1, rollupRpc } from '../../web/platform.ts'
import { Button } from './parts.tsx'
import { color, ui } from './theme.ts'

const rpcs: Rpcs = { l1, rollup: rollupRpc(extra.rollupRpcUrl) }

/** Chit's devnet service as it says it is, asked again every 15 s. It never fails: a service that is down is `healthy: false`. */
export const useService = () =>
  useQuery({ queryKey: ['web', 'service'], queryFn: () => status(fetcher, extra.serviceUrl), refetchInterval: 15_000 })

/** The circles on Solana devnet now (`listCircles`: at most ten), read again every 30 s. */
export const useCircles = () =>
  useQuery({ queryKey: ['web', 'circles'], queryFn: () => listCircles(rpcs, chainConfig), refetchInterval: 30_000 })

/** One circle from both layers, with no wallet's receipt, read again every 5 s. `null`: no circle at the address. Without an address nothing is read. */
export const useCircleView = (address: Address | null) =>
  useQuery({
    queryKey: ['web', 'circle', address],
    queryFn: () => readCircle(rpcs, chainConfig, address!, null),
    enabled: !!address,
    refetchInterval: 5_000,
  })

/** The service's state in a line. `service` is undefined until the first answer. */
export function serviceLine(service: ServiceStatus | undefined, now: number): string {
  if (!service) return 'Checking Chit’s devnet service…'
  if (!service.healthy) return 'Chit’s devnet service is not responding'
  if (service.lastPostAt === null) return 'Chit’s devnet service is running. No price has landed since it started.'
  return `Price feed updated ${Math.max(0, now - service.lastPostAt)} s ago`
}

export const STAGE: Record<Stage, string> = {
  forming: 'Filling',
  drawn: 'Order drawn',
  waiting: 'Between rounds',
  open: 'Bidding open',
  reveal: 'Revealing bids',
  done: 'All rounds done',
  closed: 'Finished',
  cancelled: 'Cancelled',
}

/** Unix seconds as "2026-12-14 10:32 UTC". */
export const utc = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`

export const accountUrl = (account: string) =>
  `https://explorer.solana.com/address/${account}${extra.cluster === 'solana:devnet' ? '?cluster=devnet' : ''}`

/** What the website is, said on every page. */
export function ReadOnly() {
  return (
    <Text style={ui.muted}>
      This website is read-only. It shows what is on Solana devnet and signs nothing. Circles are joined from the
      Android app, with test tokens that have no value.
    </Text>
  )
}

/** A link that leaves the site, in a new tab. */
export function Out({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link
      href={href as never}
      target="_blank"
      rel="noreferrer"
      style={{ color: color.accent, fontSize: 14, lineHeight: 20, textDecorationLine: 'underline' }}
    >
      {children}
    </Link>
  )
}

/** A wallet's repayment record, read from Solana devnet by address. */
export function RecordLookup() {
  const [text, setText] = useState('')
  const [wallet, setWallet] = useState<Address | null>(null)
  const [invalid, setInvalid] = useState(false)
  const record = useQuery({
    queryKey: ['web', 'record', wallet],
    queryFn: () => readRecord({ l1, rollup: l1 }, chainConfig, wallet!),
    enabled: !!wallet,
    retry: false,
  })
  const look = () => {
    const key = text.trim()
    setInvalid(!isAddress(key))
    if (!isAddress(key)) return setWallet(null)
    if (key === wallet) void record.refetch()
    setWallet(key)
  }
  const found = record.data ?? null
  const summary = recordSummary(found)
  return (
    <View style={[ui.card, { gap: 10 }]}>
      <Text style={ui.title}>Look up a repayment record</Text>
      <Text style={ui.muted}>
        A wallet’s record is a public account on Solana devnet. Test-token tables write no record.
      </Text>
      <TextInput
        accessibilityLabel="Wallet address"
        placeholder="Wallet address"
        placeholderTextColor={color.muted}
        value={text}
        onChangeText={setText}
        onSubmitEditing={look}
        autoCapitalize="none"
        autoCorrect={false}
        style={ui.input}
      />
      <Button quiet label="Look up record" onPress={look} />
      {invalid && <Text style={ui.error}>That is not a Solana wallet address.</Text>}
      {wallet &&
        (record.isFetching ? (
          <Text style={ui.muted}>Reading Solana devnet…</Text>
        ) : record.isError ? (
          <Text style={ui.error}>Could not read Solana devnet. Try again.</Text>
        ) : !found ? (
          <Text style={ui.text}>No repayment record for {shortAddress(wallet)} on Solana devnet.</Text>
        ) : (
          <View style={{ gap: 4 }}>
            <Text style={ui.number}>
              {shortAddress(wallet)} ·{' '}
              {summary.onTimeShare === null ? 'no rounds yet' : `${Math.round(summary.onTimeShare * 100)}% on time`}
            </Text>
            {summary.lines.map((line) => (
              <Text key={line} style={ui.text}>
                {line}
              </Text>
            ))}
            <Out href={accountUrl(wallet)}>Wallet on Solana Explorer</Out>
          </View>
        ))}
    </View>
  )
}
