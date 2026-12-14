/** Host your own table: the member creates the circle on the table's terms and takes its first seat; the service's bots join it. */
import { useQuery } from '@tanstack/react-query'
import { CONSTANTS } from 'chit-client'
import { useRouter } from 'expo-router'
import React from 'react'
import { ScrollView, Text, View } from 'react-native'

import { useApp, useFunds, useNow } from '../lib/app.tsx'
import { Attribution, Button, Status } from '../lib/parts.tsx'
import { chainConfig, extra } from '../lib/platform.ts'
import { ui } from '../lib/theme.ts'
import { createSteps, joinDeposit, practiceTerms, TABLE } from '../../core/chain.ts'
import { estimate, sol, tableLine, TEST_TABLE_NOTE, units } from '../../core/model.ts'

/** A circle's rent and prefund, which come back when it is closed, and the fees on top: what the organiser's wallet must hold. */
const HOST_LAMPORTS = 90_000_000n

export default function HostOwnTable() {
  // Off with the other circles the service does not host (`features.seekerCircles`). The service pays out only the
  // tables it organises, and no screen sends `pay` for the two bots: their test tokens would stay in
  // the vault and `close_circle` would refuse to return the rent this screen promises back.
  if (!extra.features.seekerCircles)
    return (
      <View style={[ui.screen, { gap: 12 }]}>
        <Text style={ui.title}>Hosting your own table is switched off in this devnet build</Text>
        <Text style={ui.text}>Join the open table from the home screen. Chit’s devnet service hosts it.</Text>
      </View>
    )
  return <HostTable />
}

function HostTable() {
  const app = useApp()
  const router = useRouter()
  const now = useNow()
  const funds = useFunds()
  const prices = useQuery({ queryKey: ['units'], queryFn: () => app.worker.units(), refetchInterval: 60_000 }).data
  const due = estimate(prices, TABLE.unit, TABLE.contributionUnits, now)
  // Every round prepaid, as a member of a hosted table pays.
  const deposit =
    due === null ? null : joinDeposit({ flags: CONSTANTS.circleFlags.practice, seatsMax: TABLE.seatsMax }, due)
  const cost = deposit === null ? null : TABLE.stake + deposit
  const short = !!funds.data && (funds.data.lamports < HOST_LAMPORTS || (cost !== null && funds.data.tokens < cost))
  const start = async () => {
    if (!app.wallet || deposit === null) return
    const { open } = await app.sessionFor()
    const { circle, steps } = await createSteps(chainConfig, {
      organiser: app.wallet.address,
      terms: practiceTerms(now, BigInt(now)),
      mint: chainConfig.practiceMint,
      deposit,
      openSession: open,
    })
    if (await app.act(steps, undefined, circle)) {
      await app.remember(circle)
      router.replace(`/circle/${circle}` as never)
    }
  }
  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content}>
      <Status />
      <View style={[ui.card, { gap: 10 }]}>
        <Text style={ui.title}>Host your own table</Text>
        <Text style={ui.text}>
          {tableLine(TABLE)}. You create the circle on Solana devnet and take its first seat; Chit’s devnet service
          sends its bots to the other seats. You then draw the order and start the circle from its page.
        </Text>
        <Text style={ui.text}>
          It needs about {sol(HOST_LAMPORTS)} devnet SOL in your wallet for the circle’s rent, which comes back when you
          close the finished circle. The faucet does not cover that: it gives enough to join a table, not to host one.
        </Text>
        <Text style={ui.text}>
          {cost === null
            ? 'The stake and deposit are shown once a fresh price arrives.'
            : `You pay ${units(cost)} test tokens: a stake of ${units(TABLE.stake)} and a deposit of ${units(deposit ?? 0n)} that prepays all rounds. What is unused returns at the end.`}
        </Text>
        <Text style={ui.muted}>{TEST_TABLE_NOTE}. Test tokens have no value.</Text>
        <Attribution />
      </View>
      {!app.wallet ? (
        <Button label="Connect wallet" disabled={!!app.busy} onPress={() => void app.login()} />
      ) : (
        <Button
          label="Create my table on devnet"
          disabled={cost === null || short || !!app.busy}
          onPress={() => app.attempt(start)}
        />
      )}
      {short && funds.data && (
        <Text style={ui.error}>
          Your wallet holds {sol(funds.data.lamports)} SOL and {units(funds.data.tokens)} test tokens, which is not
          enough to host a table.
        </Text>
      )}
    </ScrollView>
  )
}
