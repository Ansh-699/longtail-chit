/**
 * The website's home: Chit as it is on Solana devnet now. Chit's devnet
 * service, the circles on the cluster, the hosted tables that finished, a
 * record lookup, and where the Android app and the simulated tutorial are.
 * Read-only: no wallet, nothing sent.
 */
import type { Address } from '@solana/kit'
import { CONSTANTS } from 'chit-client'
import { Link, Tabs, useRouter } from 'expo-router'
import React from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'

import { explorerUrl, isTable, openTableProblem, type CircleView } from '../../../core/chain.ts'
import { circleCard, organiserName, shortAddress, tableLine, TEST_TABLE_NOTE } from '../../../core/model.ts'
import type { ServiceStatus } from '../../../core/service.ts'
import { chainConfig, extra, sourceUrl } from '../../../web/platform.ts'
import { useNow } from '../../lib/app.tsx'
import { Attribution, Button } from '../../lib/parts.tsx'
import {
  Out,
  ReadOnly,
  RecordLookup,
  serviceLine,
  STAGE,
  useCircles,
  useCircleView,
  useService,
  utc,
} from '../../lib/readonly.web.tsx'
import { color, ui } from '../../lib/theme.ts'

const heading = [ui.title, { marginTop: 10, marginBottom: 10 }]

function CircleLink({ view, service, now }: { view: CircleView; service: ServiceStatus | undefined; now: number }) {
  const c = view.circle
  const card = circleCard(c, view.live, view.ref, null, null, now)
  const host = service?.host?.key ?? (extra.hostAddress as Address)
  // The table a person can join now, checked on Solana as the app checks it.
  const open = openTableProblem(chainConfig, view, host, now) === null
  const test = (c.flags & CONSTANTS.circleFlags.practice) !== 0
  return (
    <Link href={`/circle/${view.address}` as never} asChild>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={`Circle ${shortAddress(view.address)}, ${card.progress}`}
        style={ui.hero}
      >
        <Text style={[ui.light, { color: color.lime }]}>
          {organiserName(c.organiser, host)} · {card.progress}
        </Text>
        <Text style={[ui.title, { fontSize: 23, lineHeight: 28, color: color.card }]}>{card.title}</Text>
        <Text style={ui.light}>
          {STAGE[card.stage]}
          {card.stage === 'forming'
            ? ` · open to members for ${card.countdown}`
            : ['closed', 'done', 'cancelled'].includes(card.stage)
              ? ''
              : ` · ${card.countdownTo.toLowerCase()} in ${card.countdown}`}
        </Text>
        <Text style={ui.light}>
          This round: {card.dueText} · {isTable(c) ? tableLine(c) : `${c.seatsMax} seats`}
        </Text>
        {test && <Text style={ui.light}>Test tokens with no value · {TEST_TABLE_NOTE}</Text>}
        <View style={[ui.row, ui.rule, { borderColor: color.inkLine }]}>
          <Text style={[ui.number, { color: color.card, flex: 1 }]}>
            {open ? 'Open table · join it from the Android app' : 'View circle'}
          </Text>
          <Text style={[ui.title, { color: color.lime }]}>→</Text>
        </View>
      </Pressable>
    </Link>
  )
}

export default function Home() {
  const router = useRouter()
  const now = useNow()
  const service = useService()
  const circles = useCircles()
  // Listing every circle of the program takes a public RPC several seconds. The service names its open table at
  // once, so that one is read by its address and shown while the list is on its way.
  const first = useCircleView(circles.isPending ? (service.data?.table ?? null) : null).data
  const recent = service.data?.host?.recent ?? []
  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <Tabs.Screen options={{ tabBarStyle: { display: 'none' } }} />
      <View style={{ gap: 10, marginBottom: 12 }}>
        <Text accessibilityRole="header" style={ui.headline}>
          Chit on Solana devnet
        </Text>
        <Text style={ui.text}>
          A savings circle: everyone contributes each round, and the member offering the biggest discount takes the pot.
          The others share the discount.
        </Text>
        <ReadOnly />
        <Text style={ui.number}>{serviceLine(service.data, now)}</Text>
      </View>

      <Text accessibilityRole="header" style={heading}>
        Circles on devnet now
      </Text>
      {circles.isPending ? (
        <>
          {first && <CircleLink view={first} service={service.data} now={now} />}
          <Text style={ui.muted}>
            {first ? 'Reading the other circles on Solana devnet…' : 'Reading Solana devnet…'}
          </Text>
        </>
      ) : circles.isError ? (
        <View style={[ui.card, { gap: 10 }]}>
          <Text style={ui.error}>Could not read Solana devnet.</Text>
          <Button quiet label="Retry" onPress={() => void circles.refetch()} />
        </View>
      ) : circles.data.length === 0 ? (
        <Text style={ui.muted}>No circles on Solana devnet right now.</Text>
      ) : (
        circles.data.map((view) => <CircleLink key={view.address} view={view} service={service.data} now={now} />)
      )}

      <Text accessibilityRole="header" style={heading}>
        Recently finished
      </Text>
      {!service.data ? (
        <Text style={ui.muted}>Checking Chit’s devnet service…</Text>
      ) : !service.data.healthy ? (
        <Text style={ui.muted}>Not available while Chit’s devnet service is not responding.</Text>
      ) : recent.length === 0 ? (
        <Text style={ui.muted}>No hosted table has finished yet.</Text>
      ) : (
        recent.map((row) => (
          <View key={row.circle + row.closedAt} style={[ui.card, { gap: 4 }]}>
            <Text style={ui.number}>
              Table {shortAddress(row.circle)} · {row.rounds} rounds
            </Text>
            <Text style={ui.muted}>Closed {utc(row.closedAt)}</Text>
            {!!row.closeSignature && (
              <Out href={explorerUrl('l1', row.closeSignature, extra.cluster, extra.rollupRpcUrl)}>
                Closing transaction on Solana Explorer
              </Out>
            )}
          </View>
        ))
      )}

      <View style={{ marginTop: 14 }}>
        <RecordLookup />
      </View>

      <View style={[ui.card, { gap: 10 }]}>
        <Text style={ui.title}>Join from Android</Text>
        <Text style={ui.text}>
          The Android app connects a wallet, gets devnet test funds from Chit’s faucet and joins the open table. Rounds
          are bid from the phone.
        </Text>
        <Text style={ui.muted}>
          Builds are published on the project’s releases page. Look there for chit-devnet-arm64.apk: that file is the
          devnet app. A file named chit-practice-arm64.apk is the earlier simulation, which does not talk to devnet.
        </Text>
        <Out href={sourceUrl + '/releases'}>Android builds on GitHub</Out>
        <Out href={sourceUrl}>Source and Android build workflow</Out>
      </View>

      <View style={[ui.card, { gap: 10 }]}>
        <Text style={ui.title}>See how a circle works</Text>
        <Text style={ui.text}>
          The tutorial plays a whole circle against bots in this browser. It is simulated: nothing is sent to Solana.
        </Text>
        <Button label="How a circle works (simulated tutorial)" onPress={() => router.push('/tutorial' as never)} />
      </View>
      <Attribution />
    </ScrollView>
  )
}
