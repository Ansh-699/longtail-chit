/** Home: the wallet's devnet funds, the faucet, the open table, the wallet's circles, and the way back out. */
import { useQuery } from '@tanstack/react-query'
import { closeReceipt, receiptPda, decodeReceipt, seatOf } from 'chit-client'
import { confirmSignature, fetchAccounts, tryDecode } from 'rollup-kit-web'
import type { Address } from '@solana/kit'
import { useRouter } from 'expo-router'
import React, { useRef, useState } from 'react'
import { Pressable, ScrollView, Text, View } from 'react-native'

import { useApp, useCircle, useFunds, useLog, useNow, useService } from '../../lib/app.tsx'
import { Attribution, Bar, Button, SentList, Status, short } from '../../lib/parts.tsx'
import { Seats } from '../../lib/controls.tsx'
import { chainConfig, extra, l1 } from '../../lib/platform.ts'
import { color, ui } from '../../lib/theme.ts'
import { openTableProblem, returnFundsStep } from '../../../core/chain.ts'
import { WALLET_LOG } from '../../../core/log.ts'
import {
  circleCard,
  history,
  money,
  needsTestFunds,
  paymentUnit,
  sol,
  tableLine,
  TEST_TABLE_NOTE,
  units,
} from '../../../core/model.ts'

// A closed circle can disappear before a member has reclaimed their own receipt.
function Retired({ address, owner }: { address: Address; owner: Address }) {
  const app = useApp()
  const receipt = useQuery({
    queryKey: ['retired', address, owner],
    queryFn: async () => {
      const [circle, account] = await fetchAccounts(l1, [
        address,
        await receiptPda(chainConfig.program, address, owner),
      ])
      const saved = tryDecode(account, decodeReceipt)
      return (
        !circle?.data.length &&
        account?.owner === chainConfig.program &&
        saved?.circle === address &&
        saved.wallet === owner
      )
    },
  })
  if (!receipt.data) return null
  return (
    <View style={[ui.card, { gap: 10 }]}>
      <Text style={ui.title}>Retired circle · {short(address)}</Text>
      <Text style={ui.muted}>This circle has closed. Your receipt still holds account rent.</Text>
      <Button
        label="Reclaim receipt rent"
        quiet
        disabled={!!app.busy || receipt.isError}
        onPress={() =>
          app.attempt(async () => {
            const ix = await closeReceipt(chainConfig.program, { wallet: owner, circle: address })
            if (await app.act([{ layer: 'l1', label: 'Reclaim receipt rent', instructions: [ix] }], undefined, address))
              await receipt.refetch()
          })
        }
      />
    </View>
  )
}

function Card({ address }: { address: Address }) {
  const { wallet } = useApp()
  const { view, missing, failed, refresh } = useCircle(address, 8_000)
  const now = useNow()
  const router = useRouter()
  if (!view)
    return missing ? (
      wallet && <Retired address={address} owner={wallet.address} />
    ) : (
      <View style={ui.card}>
        {failed ? (
          <Button label="Retry loading circle" quiet onPress={refresh} />
        ) : (
          <Text style={ui.muted}>Loading circle…</Text>
        )}
      </View>
    )
  const card = circleCard(view.circle, view.live, view.ref, view.receipt, wallet?.address ?? null, now)
  const finished = ['closed', 'done', 'cancelled'].includes(card.stage)
  return (
    <Pressable
      style={({ pressed }) => [ui.hero, { opacity: pressed ? 0.88 : 1 }]}
      accessibilityRole="button"
      accessibilityLabel={card.title + ', ' + card.progress + (finished ? ', ' + card.countdownTo : '')}
      onPress={() => router.push(`/circle/${address}` as never)}
    >
      <View style={ui.row}>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={[ui.light, { color: color.lime }]}>{card.progress}</Text>
          <Text style={[ui.title, { fontSize: 23, lineHeight: 28, color: color.card }]}>{card.title}</Text>
        </View>
        <Seats dark count={view.circle.rounds || view.circle.seatsMax} wins={history(view.circle, null).length} />
      </View>
      {!finished && (
        <Text style={ui.light}>
          {card.dueText} · {card.countdownTo.toLowerCase()} in {card.countdown}
        </Text>
      )}
      {card.balance && (
        <>
          <Bar dark value={card.balance.cover} label="Rounds your balance covers" />
          <Text style={ui.light}>
            {money(card.balance.free)} {paymentUnit(view.circle)} free
            {!finished && ` · covers ${card.balance.roundsCovered} round${card.balance.roundsCovered === 1 ? '' : 's'}`}
          </Text>
        </>
      )}
      {card.needsTopUp && <Text style={[ui.light, { color: color.lime }]}>Top up for the next contribution.</Text>}
      <View style={[ui.row, ui.rule, { borderColor: color.inkLine }]}>
        <Text style={[ui.number, { color: color.card }]}>{finished ? card.countdownTo : 'View circle'}</Text>
        <Text style={[ui.title, { color: color.lime }]}>→</Text>
      </View>
    </Pressable>
  )
}

/**
 * What the wallet holds on devnet, and the faucet while that is less than a seat at the table costs.
 * `note` is the last thing that happened to the funds, one line: a return replaces "Test funds sent".
 */
function Funds({ owner, note, setNote }: { owner: Address; note: string; setNote: (note: string) => void }) {
  const app = useApp()
  const funds = useFunds()
  const ask = async () => {
    setNote('')
    const drip = await app.worker.faucet(owner)
    if (drip.signature === null) return setNote(drip.reason)
    setNote('Test funds sent')
    await app.logSent(WALLET_LOG, [
      {
        label: 'Faucet: devnet SOL and test tokens',
        layer: 'l1',
        signature: drip.signature,
        at: Math.floor(Date.now() / 1000),
      },
    ])
    // The faucet answers once it has sent; the balance follows when Solana confirms.
    await confirmSignature(l1, drip.signature).catch(() => null)
    await funds.refetch()
  }
  return (
    <View style={[ui.card, { gap: 8 }]}>
      <Text selectable accessibilityLabel={'Wallet ' + owner} style={ui.title}>
        Wallet {short(owner)}
      </Text>
      {funds.data ? (
        <View style={[ui.row, { justifyContent: 'flex-start', gap: 18 }]}>
          <Text style={ui.number}>{sol(funds.data.lamports)} SOL</Text>
          <Text style={ui.number}>{units(funds.data.tokens)} test tokens</Text>
        </View>
      ) : funds.isError ? (
        <Button quiet label="Retry reading balances" onPress={() => void funds.refetch()} />
      ) : (
        <Text style={ui.muted}>Reading balances…</Text>
      )}
      {funds.data && needsTestFunds(funds.data) && (
        <>
          <Text style={ui.muted}>
            The faucet sends a little devnet SOL for fees and tops the wallet up to 100 test tokens. Neither has any
            value.
          </Text>
          <Button label="Get devnet test funds" disabled={!!app.busy} onPress={() => app.attempt(ask)} />
        </>
      )}
      {!!note && (
        <Text accessibilityLiveRegion="polite" style={ui.text}>
          {note}
        </Text>
      )}
    </View>
  )
}

/** The table `chitd` hosts, shown only once Solana agrees it is one: organised by the service key, on the table's terms, forming. */
function OpenTable() {
  const { wallet } = useApp()
  const service = useService()
  const router = useRouter()
  const now = useNow()
  const table = service?.table ?? null
  const { view, missing, failed } = useCircle(table, 8_000)
  const open = !!view && openTableProblem(chainConfig, view, extra.hostAddress as Address, now) === null
  const seated = !!view && !!wallet && seatOf(view.committed, wallet.address) >= 0
  const age = service?.lastPostAt ? Math.max(0, now - service.lastPostAt) : null
  return (
    <View style={[ui.card, { gap: 8 }]}>
      <Text style={ui.title}>Open table</Text>
      {open ? (
        <>
          <Text style={ui.number}>
            {view.committed.seats} of {view.committed.seatsMax} seats taken
          </Text>
          <Text style={ui.text}>{tableLine(view.committed)}</Text>
          <Text style={ui.muted}>Hosted by Chit’s devnet service · {TEST_TABLE_NOTE}</Text>
          <Button
            label={seated ? 'Open my table' : 'Join the open table'}
            onPress={() => router.push((seated ? `/circle/${table}` : `/join?c=${table}`) as never)}
          />
        </>
      ) : (
        <Text style={ui.text}>
          {table && !view && !missing && !failed ? 'Checking the open table on Solana…' : 'No open table right now'}
        </Text>
      )}
      {service && (
        <Text style={ui.muted}>
          {!service.healthy
            ? 'Chit’s devnet service is not responding'
            : age === null
              ? 'The price feed has not posted since the service started'
              : `Price feed updated ${age} s ago`}
        </Text>
      )}
    </View>
  )
}

/** One approval that closes the wallet's receipts and session keys and sends every test token and lamport back to the faucet. */
function ReturnFunds({ owner, onDone }: { owner: Address; onDone: () => void }) {
  const app = useApp()
  const funds = useFunds()
  const [confirm, setConfirm] = useState(false)
  const build = () =>
    returnFundsStep(l1, chainConfig, { wallet: owner, faucet: extra.faucetAddress as Address, circles: app.circles })
  // Read again every twenty seconds: the button stays off while a circle runs or still owes the wallet its payout.
  const check = useQuery({
    queryKey: ['giving', owner, app.circles.join()],
    queryFn: build,
    refetchInterval: 20_000,
  })
  const giving = check.data
  const send = async () => {
    setConfirm(false)
    // Built again at this moment: the last instruction sends every lamport the wallet then holds.
    const fresh = await build()
    if (fresh.step && (await app.act([fresh.step]))) {
      await app.dropSession()
      onDone()
      await funds.refetch()
    }
    await check.refetch()
  }
  return (
    <View style={[ui.card, { gap: 8 }]}>
      <Text style={ui.title}>Done testing?</Text>
      <Text style={ui.muted}>
        Send the test tokens and the devnet SOL back to the faucet for the next person. It also closes your receipts and
        one-tap keys.
      </Text>
      {confirm && giving?.step && (
        <Text style={ui.text}>
          Returns {units(giving.tokens)} test tokens and about {sol(giving.lamports)} SOL. Your wallet keeps nothing.
        </Text>
      )}
      {confirm && giving?.step ? (
        <>
          <Button label="Confirm return of test funds" disabled={!!app.busy} onPress={() => app.attempt(send)} />
          <Button quiet label="Keep the funds" onPress={() => setConfirm(false)} />
        </>
      ) : (
        <Button
          quiet
          label="Return test funds"
          disabled={!giving?.step || !!app.busy}
          onPress={() => setConfirm(true)}
        />
      )}
      {giving && !giving.step && <Text style={ui.muted}>{giving.reason}</Text>}
      {check.isError && <Text style={ui.muted}>Could not check what can be returned. It is read again shortly.</Text>}
    </View>
  )
}

export default function Circles() {
  const { wallet, circles, login, busy, restoreCircles, attempt } = useApp()
  const funds = useFunds()
  const log = useLog()
  const [scan, setScan] = useState('')
  // The last thing that happened to a wallet's test funds, kept with the wallet it happened to.
  const [fundsNote, setFundsNote] = useState({ owner: '', text: '' })
  const page = useRef<React.ComponentRef<typeof ScrollView>>(null)
  const router = useRouter()
  const holds = !!funds.data && (funds.data.lamports > 0n || funds.data.tokens > 0n)
  return (
    <ScrollView ref={page} style={ui.screen} contentContainerStyle={ui.content}>
      <Status />
      <Text style={[ui.muted, { marginBottom: 12 }]}>
        {extra.cluster === 'solana:devnet' ? 'Solana devnet · test tokens with no value' : 'Solana'}
      </Text>
      {!wallet ? (
        <View style={{ gap: 14, marginBottom: 16 }}>
          <Seats count={5} wins={2} />
          <Text style={ui.headline}>Save together, in turns</Text>
          <Text style={ui.text}>
            Everyone contributes each round. The member offering the biggest discount takes the pot. The others share
            the discount.
          </Text>
          <Button label="Connect wallet" disabled={!!busy} onPress={() => void login()} />
        </View>
      ) : (
        <Funds
          owner={wallet.address}
          note={fundsNote.owner === wallet.address ? fundsNote.text : ''}
          setNote={(text) => setFundsNote({ owner: wallet.address, text })}
        />
      )}
      <OpenTable />
      {wallet && (
        <>
          <Text style={[ui.headline, { marginBottom: 16 }]}>Your circles</Text>
          {circles.map((address) => (
            <Card key={address} address={address} />
          ))}
          {!circles.length && (
            <Text style={[ui.muted, { marginBottom: 16 }]}>
              None yet. Join the open table above, or use a member’s invite.
            </Text>
          )}
          <View style={[ui.row, { marginBottom: 14 }]}>
            <View style={{ flex: 1 }}>
              <Button quiet label="Join with an invite" onPress={() => router.push('/join' as never)} />
            </View>
            {extra.features.seekerCircles && (
              <View style={{ flex: 1 }}>
                <Button quiet label="Create circle" onPress={() => router.push('/create' as never)} />
              </View>
            )}
          </View>
          {holds && !!extra.faucetAddress && (
            <ReturnFunds
              owner={wallet.address}
              onDone={() => {
                setFundsNote({ owner: wallet.address, text: 'Test funds returned' })
                // The confirmation is at the top of the page and the button that asked for it at the bottom.
                page.current?.scrollTo({ y: 0, animated: true })
              }}
            />
          )}
        </>
      )}
      <View style={{ gap: 10, marginBottom: 14 }}>
        <Button quiet label="Plan a weekly circle" onPress={() => router.push('/plan' as never)} />
        <Button
          quiet
          label="How a circle works (simulated tutorial)"
          onPress={() => router.push('/tutorial' as never)}
        />
        {/* Off with the other circles the service does not host: the app cannot pay the bots of a table it hosts (practice.tsx). */}
        {wallet && extra.features.seekerCircles && (
          <Button quiet label="Host your own table" onPress={() => router.push('/practice' as never)} />
        )}
        {wallet && (
          <Button
            quiet
            label="Find circles on Solana"
            disabled={!!busy}
            onPress={() =>
              attempt(async () => {
                const count = await restoreCircles()
                setScan(
                  count === 0
                    ? 'No receipts found for this wallet.'
                    : `Found ${count} circle receipt${count === 1 ? '' : 's'} for this wallet.`,
                )
              })
            }
          />
        )}
        {!!scan && <Text style={ui.muted}>{scan}</Text>}
      </View>
      {wallet && log.length > 0 && (
        <View style={[ui.card, { gap: 10 }]}>
          <Text style={ui.title}>Sent from this wallet</Text>
          <SentList rows={log} />
        </View>
      )}
      {circles.length > 0 && <Attribution />}
    </ScrollView>
  )
}
