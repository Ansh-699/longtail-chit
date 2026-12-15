/**
 * The website's home: Chit as it is on Solana devnet now. Chit's devnet
 * service, the circles on the cluster, the hosted tables that finished, a
 * record lookup, and where the Android app and the simulated tutorial are.
 * Read-only: no wallet, nothing sent.
 *
 * A phone gets one column. A window at least 1024 px wide gets the desktop
 * page: an ink band that says what Chit is beside what the service reports
 * now, then the circles on the left and the Android app and the record
 * lookup on the right.
 */
import type { Address } from '@solana/kit'
import { CONSTANTS } from 'chit-client'
import { Link, Tabs, useRouter } from 'expo-router'
import React from 'react'
import { Pressable, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native'
import Svg, { Circle } from 'react-native-svg'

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
/** The narrowest window that gets the desktop page. */
const WIDE = 1024
const TUTORIAL = 'How a circle works (simulated tutorial)'
const LEAD =
  'A rotating savings circle on Solana devnet, run from an Android app with test tokens. Everyone contributes each ' +
  'round, and the member offering the biggest discount takes the pot. The others share the discount.'

type Service = ReturnType<typeof useService>
type Circles = ReturnType<typeof useCircles>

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

function CircleList({ circles, service, now }: { circles: Circles; service: Service; now: number }) {
  // Listing every circle of the program takes a public RPC several seconds. The service names its open table at
  // once, so that one is read by its address and shown while the list is on its way.
  const first = useCircleView(circles.isPending ? (service.data?.table ?? null) : null).data
  if (circles.isPending)
    return (
      <>
        {first && <CircleLink view={first} service={service.data} now={now} />}
        <Text style={ui.muted}>{first ? 'Reading the other circles on Solana devnet…' : 'Reading Solana devnet…'}</Text>
      </>
    )
  if (circles.isError)
    return (
      <View style={[ui.card, { gap: 10 }]}>
        <Text style={ui.error}>Could not read Solana devnet.</Text>
        <Button quiet label="Retry" onPress={() => void circles.refetch()} />
      </View>
    )
  if (circles.data.length === 0) return <Text style={ui.muted}>No circles on Solana devnet right now.</Text>
  return circles.data.map((view) => <CircleLink key={view.address} view={view} service={service.data} now={now} />)
}

/** The service's last finished tables. `wide`: one card of ruled rows instead of a card each. */
function Finished({ service, wide }: { service: Service; wide?: boolean }) {
  const recent = service.data?.host?.recent ?? []
  if (!service.data) return <Text style={ui.muted}>Checking Chit’s devnet service…</Text>
  if (!service.data.healthy)
    return <Text style={ui.muted}>Not available while Chit’s devnet service is not responding.</Text>
  if (recent.length === 0) return <Text style={ui.muted}>No hosted table has finished yet.</Text>
  const rows = recent.map((row, i) => (
    <View
      key={row.circle + row.closedAt}
      style={wide ? [d.finishedRow, i > 0 && { borderTopWidth: 1, borderColor: color.line }] : [ui.card, { gap: 4 }]}
    >
      <View style={{ gap: 4, flex: wide ? 1 : undefined }}>
        <Text style={ui.number}>
          Table {shortAddress(row.circle)} · {row.rounds} rounds
        </Text>
        <Text style={ui.muted}>Closed {utc(row.closedAt)}</Text>
      </View>
      {!!row.closeSignature && (
        <Out href={explorerUrl('l1', row.closeSignature, extra.cluster, extra.rollupRpcUrl)}>
          Closing transaction on Solana Explorer
        </Out>
      )}
    </View>
  ))
  return wide ? <View style={[ui.card, { paddingVertical: 4 }]}>{rows}</View> : rows
}

/** Where the Android builds are, and which file is which. */
function AndroidApp({ style }: { style?: object }) {
  return (
    <View id="android" style={[ui.card, { gap: 10 }, style]}>
      <Text accessibilityRole="header" style={ui.title}>
        Get the Android app
      </Text>
      <Text style={ui.text}>
        The Android app connects a wallet, gets devnet SOL and test tokens from Chit’s faucet and joins the open table.
        Rounds are bid from the phone.
      </Text>
      <Text style={ui.text}>Two devnet files will be on the project’s releases page:</Text>
      <View style={{ gap: 8 }}>
        {[
          ['chit-devnet-universal.apk', 'For any Android phone or emulator.'],
          ['chit-devnet-arm64.apk', 'Smaller, for 64-bit ARM phones.'],
        ].map(([file, use]) => (
          <View key={file} style={d.file}>
            <Text style={[ui.number, { fontSize: 15 }]}>{file}</Text>
            <Text style={ui.muted}>{use}</Text>
          </View>
        ))}
      </View>
      <Text style={ui.muted}>
        A file named chit-practice-arm64.apk is the earlier simulation, which does not talk to devnet.
      </Text>
      <Text style={ui.muted}>
        The devnet app passed its end to end journey on an Android 14 emulator. It has not been tested on a physical
        phone or a Seeker.
      </Text>
      <Out href={sourceUrl + '/releases'}>Android builds on GitHub</Out>
      <Out href={sourceUrl}>Source and Android build workflow</Out>
    </View>
  )
}

/** What the service reports now, for the band. Every value is read from it; nothing here is a placeholder. */
function Live({ service, now }: { service: Service; now: number }) {
  const s = service.data
  const host = s?.host
  const last = host?.recent[0]
  const pending = 'Checking…'
  return (
    <View style={d.live} accessibilityLabel="What Chit’s devnet service reports now">
      <Text accessibilityRole="header" style={d.liveTitle}>
        On devnet now
      </Text>
      <View style={d.fact}>
        <Text style={d.factLabel}>Chit’s devnet service</Text>
        <View style={[ui.row, { justifyContent: 'flex-start', flexWrap: 'nowrap' }]}>
          <View style={[d.dot, { backgroundColor: s?.healthy ? color.lime : '#9A8CC4' }]} />
          <Text style={d.factValue}>{serviceLine(s, now)}</Text>
        </View>
      </View>
      <View style={d.fact}>
        <Text style={d.factLabel}>Open table</Text>
        <Text style={d.factValue}>
          {!s
            ? pending
            : !s.healthy
              ? 'Not available while the service is not responding'
              : !host?.table
                ? 'No open table right now'
                : host.terms
                  ? tableLine(host.terms)
                  : `Table ${shortAddress(host.table)}`}
        </Text>
        {!!host?.table && <Text style={d.factNote}>Joined from the Android app, with test tokens</Text>}
      </View>
      <View style={d.fact}>
        <Text style={d.factLabel}>Last hosted table finished</Text>
        <Text style={d.factValue}>
          {!s ? pending : last ? `${utc(last.closedAt)} · ${last.rounds} rounds` : 'None yet'}
        </Text>
      </View>
    </View>
  )
}

/**
 * The docs page (/docs) is a static page beside the app, written into the build by scripts/docs-site.py, so
 * the browser must load it: expo-router hands a link whose target is not "self" to the browser.
 */
function DocsLink({ style }: { style: object }) {
  return (
    <Link href={'/docs' as never} target="_self" style={style}>
      Docs
    </Link>
  )
}

function Desktop({ service, circles, now }: { service: Service; circles: Circles; now: number }) {
  const router = useRouter()
  const toAndroid = () => document.getElementById('android')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
  return (
    <ScrollView style={{ flex: 1, backgroundColor: color.paper }}>
      <View style={d.band}>
        <View style={[d.wrap, d.header]}>
          <View style={d.brand}>
            {/* The tab bar's two overlapping circles, as the site's mark. */}
            <Svg width={30} height={22} viewBox="0 0 30 22" aria-hidden>
              <Circle cx={11} cy={11} r={9} stroke={color.lime} strokeWidth={2} fill="none" />
              <Circle cx={19} cy={11} r={9} stroke={color.lime} strokeWidth={2} fill="none" />
            </Svg>
            <Text style={d.wordmark}>Chit</Text>
          </View>
          <View role="navigation" aria-label="Main" style={d.nav}>
            <Link href="/tutorial" style={d.navLink}>
              Tutorial
            </Link>
            <DocsLink style={d.navLink} />
            <Link href={sourceUrl as never} target="_blank" rel="noreferrer" style={d.navLink}>
              GitHub
            </Link>
          </View>
        </View>
        <View style={[d.wrap, d.bandRow]}>
          <View style={d.intro}>
            <Text accessibilityRole="header" aria-level={1} style={d.h1}>
              Chit on Solana devnet
            </Text>
            <Text style={d.lead}>{LEAD}</Text>
            <View style={[ui.row, { justifyContent: 'flex-start', gap: 12, marginTop: 8 }]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Get the Android app"
                onPress={toAndroid}
                style={({ pressed }) => [ui.button, d.primary, { opacity: pressed ? 0.8 : 1 }]}
              >
                <Text style={[ui.buttonText, { color: color.ink }]}>Get the Android app</Text>
              </Pressable>
              <Button quiet label={TUTORIAL} onPress={() => router.push('/tutorial' as never)} />
            </View>
            <Text style={d.note}>
              The tutorial plays a whole circle against bots in this browser. It is simulated: nothing is sent to
              Solana.
            </Text>
            <Text style={d.note}>
              This website is read-only. It shows what is on Solana devnet and signs nothing. Circles are joined from
              the Android app, with test tokens that have no value.
            </Text>
          </View>
          <Live service={service} now={now} />
        </View>
      </View>

      <View style={[d.wrap, d.columns]}>
        <View style={{ flex: 3, minWidth: 0 }}>
          <Text accessibilityRole="header" style={d.h2}>
            Circles on devnet now
          </Text>
          <CircleList circles={circles} service={service} now={now} />
          <Text accessibilityRole="header" style={[d.h2, { marginTop: 32 }]}>
            Recently finished
          </Text>
          <Finished service={service} wide />
        </View>
        <View style={{ flex: 2, minWidth: 0, gap: 4 }}>
          <AndroidApp style={{ backgroundColor: color.tint, borderColor: color.tint, padding: 24 }} />
          <RecordLookup />
        </View>
      </View>
      <Attribution />
    </ScrollView>
  )
}

export default function Home() {
  const router = useRouter()
  const now = useNow()
  const service = useService()
  const circles = useCircles()
  const { width } = useWindowDimensions()
  if (width >= WIDE)
    return (
      <>
        {/* The band carries the name, so the plain header goes. */}
        <Tabs.Screen options={{ tabBarStyle: { display: 'none' }, headerShown: false }} />
        <Desktop service={service} circles={circles} now={now} />
      </>
    )
  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <Tabs.Screen
        options={{
          tabBarStyle: { display: 'none' },
          headerShown: true,
          headerRight: () => (
            <View role="navigation" aria-label="Main">
              <DocsLink style={d.headerLink} />
            </View>
          ),
        }}
      />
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
      <CircleList circles={circles} service={service} now={now} />

      <Text accessibilityRole="header" style={heading}>
        Recently finished
      </Text>
      <Finished service={service} />

      <View style={{ marginTop: 14 }}>
        <RecordLookup />
      </View>

      <AndroidApp />

      <View style={[ui.card, { gap: 10 }]}>
        <Text style={ui.title}>See how a circle works</Text>
        <Text style={ui.text}>
          The tutorial plays a whole circle against bots in this browser. It is simulated: nothing is sent to Solana.
        </Text>
        <Button label={TUTORIAL} onPress={() => router.push('/tutorial' as never)} />
      </View>
      <Attribution />
    </ScrollView>
  )
}

const d = StyleSheet.create({
  wrap: { width: '100%', maxWidth: 1180, alignSelf: 'center', paddingHorizontal: 48 },
  band: { backgroundColor: color.ink, paddingTop: 28, paddingBottom: 72 },
  bandRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 56 },
  intro: { flex: 7, gap: 18, minWidth: 0 },
  h1: { color: color.card, fontSize: 60, lineHeight: 64, fontWeight: '700', letterSpacing: -2 },
  lead: { color: '#EBE1FF', fontSize: 20, lineHeight: 30, maxWidth: 600 },
  note: { color: '#C9BEE6', fontSize: 15, lineHeight: 22, maxWidth: 600 },
  primary: { backgroundColor: color.lime },
  live: {
    flex: 5,
    minWidth: 0,
    gap: 22,
    padding: 28,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: color.inkLine,
    backgroundColor: '#2B2050',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 24,
    marginBottom: 64,
  },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  nav: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  navLink: {
    color: '#EBE1FF',
    fontSize: 15,
    lineHeight: 20,
    fontWeight: '600',
    paddingVertical: 8,
    paddingHorizontal: 14,
    borderRadius: 999,
  },
  headerLink: {
    color: color.accent,
    fontSize: 16,
    lineHeight: 22,
    fontWeight: '600',
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  wordmark: { color: color.card, fontSize: 22, lineHeight: 26, fontWeight: '700', letterSpacing: -0.6 },
  liveTitle: { color: color.card, fontSize: 21, lineHeight: 27, fontWeight: '700', letterSpacing: -0.65 },
  fact: { gap: 4, borderTopWidth: 1, borderColor: color.inkLine, paddingTop: 14 },
  factLabel: { color: '#B9ACDF', fontSize: 13, lineHeight: 18, fontWeight: '600' },
  factValue: { color: color.card, fontSize: 17, lineHeight: 24, fontWeight: '600', fontVariant: ['tabular-nums'] },
  factNote: { color: '#C9BEE6', fontSize: 14, lineHeight: 20 },
  dot: { width: 9, height: 9, borderRadius: 5, marginRight: 10 },
  columns: { flexDirection: 'row', alignItems: 'flex-start', gap: 40, paddingTop: 48, paddingBottom: 24 },
  h2: { fontSize: 26, lineHeight: 32, fontWeight: '700', color: color.ink, letterSpacing: -0.8, marginBottom: 16 },
  finishedRow: { flexDirection: 'row', alignItems: 'center', gap: 16, paddingVertical: 14, flexWrap: 'wrap' },
  file: { borderTopWidth: 1, borderColor: '#D9CDF7', paddingTop: 8, gap: 2 },
})
