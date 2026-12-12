/**
 * One circle: the round and its phase, the seats, your balance with Top up
 * and Withdraw, the bid panel, and the history of settled rounds.
 */
import Slider from '@react-native-community/slider'
import { isAddress, type Address } from '@solana/kit'
import { CONSTANTS, seatOf, fromHex, MODE } from 'chit-client'
import type { Actor } from 'rollup-kit-web'
import { useLocalSearchParams, useRouter } from 'expo-router'
import React, { useEffect, useState } from 'react'
import { Platform, ScrollView, Text, TextInput, View } from 'react-native'

import { useApp, useCircle, useNow } from '../../lib/app.tsx'
import { Attribution, Bar, Button, short, Status } from '../../lib/parts.tsx'
import { Invite, Options, Seats } from '../../lib/controls.tsx'
import { chainConfig, sha256, store, previewOnly, setReminder, extra } from '../../lib/platform.ts'
import { pinDue } from '../../widgets/NextDue.tsx'
import { color, ui } from '../../lib/theme.ts'
import {
  bidSteps,
  circleStep,
  guaranteeTargets,
  type CircleAction,
  payDueSteps,
  payStep,
  revealSteps,
  startSteps,
  topUpSteps,
  withdrawSteps,
  withSession,
  type Step,
} from '../../../core/chain.ts'
import {
  balanceOf,
  BID_PRIVACY,
  bidPanel,
  circleCard,
  collectible,
  dueNow,
  history,
  money,
  parseAmount,
  paymentUnit,
  seatChips,
  roundActions,
  reminderFor,
  units,
} from '../../../core/model.ts'
import { loadBid, stagedBid, stageBid, confirmBid, type PendingBid } from '../../../core/session.ts'

const STAGE: Record<string, string> = {
  forming: 'Filling',
  drawn: 'Order drawn',
  waiting: 'Between rounds',
  open: 'Bidding open',
  reveal: 'Revealing bids',
  done: 'All rounds done',
  closed: 'Finished',
  cancelled: 'Cancelled',
}

export default function CircleScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()
  if (!id || !isAddress(id))
    return (
      <View style={ui.screen}>
        <Text style={ui.error}>This circle address is invalid.</Text>
      </View>
    )
  return <CirclePage key={id} address={id} />
}

function CirclePage({ address }: { address: Address }) {
  const router = useRouter()
  const app = useApp()
  const { view, missing, refresh, failed } = useCircle(address)
  const now = useNow()
  const [discount, setDiscount] = useState(previewOnly ? 1000 : 0)
  const [notice, setNotice] = useState('')
  const [revealed, setRevealed] = useState<{ wallet: Address; round: number } | null>(null)
  const [section, setSection] = useState<'Members' | 'Activity'>('Members')
  const [confirm, setConfirm] = useState<CircleAction | null>(null)
  const [amount, setAmount] = useState('')
  const [saved, setSaved] = useState<{
    me: Address
    address: Address
    round: number
    bid: PendingBid | null
    draft: PendingBid | null
  } | null>(null)
  const me = app.wallet?.address ?? null
  const round = view?.circle.round ?? 0
  const pending = saved && saved.me === me && saved.address === address && saved.bid?.round === round ? saved.bid : null

  const draft =
    saved && saved.me === me && saved.address === address && saved.draft?.round === round ? saved.draft : null
  useEffect(() => {
    let active = true
    if (round && me)
      void Promise.all([loadBid(store, address, me, round), stagedBid(store, address, me, round)])
        .then(([bid, draft]) => {
          if (active) {
            setSaved({ me, address, round, bid, draft })
            setDiscount(draft?.discountBps ?? bid?.discountBps ?? (previewOnly ? 1000 : 0))
          }
        })
        .catch(() => {
          if (active) setNotice('Cannot read saved bids on this phone.')
        })
    return () => {
      active = false
    }
  }, [address, round, me])

  if (missing)
    return (
      <View style={ui.screen}>
        <Text style={ui.muted}>This circle no longer exists.</Text>
      </View>
    )
  if (!view)
    return (
      <View style={ui.screen}>
        {failed ? <Button label="Retry loading circle" onPress={refresh} /> : <Text style={ui.muted}>Loading…</Text>}
      </View>
    )

  const { circle, live, ref, receipt } = view
  const card = circleCard(circle, live, ref, receipt, me, now)
  const index = me ? seatOf(circle, me) : -1
  const seat = index >= 0 ? circle.seat[index] : null
  const { due } = dueNow(circle, live, ref, now)
  const balance = seat ? balanceOf(circle, seat, receipt, due) : null
  const walletDue = collectible(view.committed, receipt)
  const isGuarantor = receipt?.kind === CONSTANTS.receiptKind.guarantor
  const orphan = isGuarantor && view.committed.seat[receipt.seat]?.guarantor !== receipt.wallet
  const panel = seat ? bidPanel(circle, live, index, discount, now) : null
  const atoms = parseAmount(amount)
  const token = paymentUnit(circle)
  const commitReveal = circle.sealing === CONSTANTS.sealing.commitReveal
  const actions = roundActions(circle, live, now, me)
  const reminder = reminderFor(circle, now)
  const done = card.stage === 'done' || card.stage === 'closed' || card.stage === 'cancelled'
  const needsSession = view.delegated && extra.rollupLogin && !app.session
  const blocked = !!app.busy || !me || previewOnly || failed || needsSession
  const historyRows = history(circle, me)
  const after = async (ok: boolean) => {
    refresh()
    return ok
  }

  const topUp = async () => {
    if (!me || atoms <= 0n) return
    const { open, session } = await app.sessionFor()
    const ok = await after(
      await app.act(
        await topUpSteps(chainConfig, view, { wallet: me, mint: circle.mint, k: 0, amount: atoms, openSession: open }),
        session,
      ),
    )
    if (ok) setAmount('')
    else setNotice('Check the arriving balance before depositing again. If tokens arrived, credit them below.')
  }
  // Rollup steps are signed by the session key alone: one that ran out is
  // renewed first, in a step the wallet approves.
  const rollupAct = async (build: (who: Actor) => Promise<Step[]>) => {
    if (!me) return false
    const ensured = await app.sessionFor()
    return app.act(await withSession(me, ensured, now, build), ensured.session)
  }
  const withdraw = async () => {
    if (!me || atoms <= 0n) return
    if (await after(await rollupAct((who) => withdrawSteps(chainConfig, view, who, circle.mint, 0, atoms))))
      setAmount('')
  }
  const collect = async () => me && after(await app.act([await payStep(chainConfig, address, me, circle.mint, 0)]))
  const payNow = async () =>
    actions.payment > 0n && after(await rollupAct((who) => payDueSteps(chainConfig, view, who, 0, actions.payment)))
  const bid = async () => {
    if (!me || index < 0) return
    const salt = draft?.salt ? fromHex(draft.salt) : crypto.getRandomValues(new Uint8Array(32))
    const kept: { bid?: PendingBid } = {}
    const sent = await rollupAct(async (who) => {
      const made = await bidSteps(
        chainConfig,
        view,
        who,
        index,
        draft?.discountBps ?? Math.round(discount),
        salt,
        sha256,
      )
      // Stored before it is sent: nobody can read a bid back from the chain,
      // and a committed one can never be revealed without its salt.
      await stageBid(store, address, me, made.pending)
      setSaved({ me, address, round, bid: pending, draft: made.pending })
      kept.bid = made.pending
      return made.steps
    })
    if (sent && kept.bid) {
      await confirmBid(store, address, me, kept.bid)
      setSaved({ me, address, round, bid: kept.bid, draft: null })
      refresh()
    }
  }
  const reveal = async (copy: PendingBid) => {
    if (!me || !actions.reveal) return
    if (await after(await rollupAct((who) => revealSteps(chainConfig, view, who, copy)))) {
      await confirmBid(store, address, me, copy)
      setSaved({ me, address, round, bid: copy, draft: null })
      setRevealed({ wallet: me, round })
    }
  }
  const perform = async (action: CircleAction) => {
    if (!me || blocked) return
    setConfirm(null)
    const step = await circleStep(chainConfig, view, me, action)
    const ok = step.layer === 'rollup' ? await rollupAct(async () => [step]) : await app.act([step])
    if (await after(ok)) setNotice(step.label + ' confirmed.')
  }
  const control = (action: CircleAction, label: string, explain?: string) => (
    <View style={{ gap: 8 }}>
      {explain && confirm === action && (
        <>
          <Text style={ui.text}>{explain}</Text>
          <Button quiet label="Go back" onPress={() => setConfirm(null)} />
        </>
      )}
      <Button
        label={explain && confirm === action ? 'Confirm ' + label.toLowerCase() : label}
        quiet
        disabled={blocked}
        onPress={() => (explain && confirm !== action ? setConfirm(action) : app.attempt(() => perform(action)))}
      />
    </View>
  )
  const advance = async () => {
    if (!me) return
    const seed = crypto.getRandomValues(new Uint8Array(32))
    // Only opening the circle's accounts is a rollup step, for the session key.
    const ok =
      view.committed.status === CONSTANTS.status.active
        ? await rollupAct((who) => startSteps(chainConfig, view, me, seed, who.signer))
        : await app.act(await startSteps(chainConfig, view, me, seed))
    await after(ok)
  }

  return (
    <ScrollView style={ui.screen} contentContainerStyle={ui.content} keyboardShouldPersistTaps="handled">
      <Status />
      {!!notice && (
        <Text accessibilityLiveRegion="polite" style={[ui.muted, { marginBottom: 12 }]}>
          {notice}
        </Text>
      )}
      {failed && <Button quiet label="Connection lost · retry" onPress={refresh} />}
      <View style={ui.hero}>
        <View style={ui.row}>
          <View style={{ flex: 1, gap: 5 }}>
            <Text style={[ui.light, { color: color.lime }]}>
              {card.progress} · {circle.mode === MODE.lottery && card.stage === 'open' ? 'Draw' : STAGE[card.stage]}
            </Text>
            <Text style={[ui.title, { color: color.card, fontSize: 23, lineHeight: 28 }]}>{card.title}</Text>
          </View>
          <Seats count={circle.rounds || circle.seatsMax} wins={historyRows.length} dark />
        </View>
        {!done && (
          <View style={ui.row}>
            <Text style={ui.light}>{card.dueText}</Text>
            <Text style={ui.light}>
              {card.countdownTo} · {card.countdown}
            </Text>
          </View>
        )}
        {previewOnly && <Text style={ui.light}>Sample circle · read-only</Text>}
      </View>
      {!me && <Button label="Connect wallet" onPress={() => void app.login()} />}
      {me && needsSession && (
        <View style={[ui.card, { gap: 10 }]}>
          <Text style={ui.text}>
            Only the latest Solana checkpoint is visible. Open a one-tap key to see current rounds and bid.
          </Text>
          <Button
            label="Reconnect to rollup"
            disabled={!!app.busy || failed}
            onPress={() =>
              app.attempt(async () => {
                const { open } = await app.sessionFor()
                if (open) await app.act([{ layer: 'l1', label: 'Authorize one-tap key', instructions: [open] }])
                refresh()
              })
            }
          />
        </View>
      )}
      {card.stage === 'forming' && circle.seats < circle.seatsMax && <Invite circle={address} />}
      {!previewOnly && (
        <View style={{ gap: 10, marginBottom: 12 }}>
          {me && !isGuarantor && (actions.join || guaranteeTargets(chainConfig, view, me).length > 0) && (
            <Button
              label={actions.join ? 'Review invitation' : 'Review a guarantee'}
              onPress={() => router.push(`/join?c=${address}` as never)}
            />
          )}
          {(actions.draw || card.stage === 'drawn' || actions.seal) && (
            <Button
              label={
                actions.draw ? 'Draw the order' : card.stage === 'drawn' ? 'Start the circle' : 'Open round accounts'
              }
              disabled={blocked}
              onPress={() => app.attempt(advance)}
            />
          )}
          {actions.cancel &&
            control(
              'cancel',
              'Cancel unfilled circle',
              'Fewer than three members joined by the deadline. Everyone can collect their refund after cancellation.',
            )}
          {actions.tick && control('tick', actions.tick)}
          {actions.finish &&
            control(
              'finish',
              actions.stalled ? 'Close stalled circle' : 'Finish circle',
              actions.stalled
                ? 'This ends the circle early and distributes the remaining assets under its recovery rules.'
                : undefined,
            )}
          {actions.record && !view.delegated && control('record', 'Update repayment record')}
          {isGuarantor && (
            <View style={[ui.card, { gap: 8 }]}>
              <Text style={ui.title}>Guarantee · seat {receipt.seat + 1}</Text>
              <Text style={ui.text}>
                You deposited {units(receipt.deposited[0])} {token} and collected {units(receipt.paid[0])} {token}.
              </Text>
              {!orphan && !done && (
                <Text style={ui.muted}>
                  {units(circle.seat[receipt.seat].guarantee)} {token} can still cover unpaid dues and late fees. You
                  can collect unused funds after the circle finishes or the member leaves.
                </Text>
              )}
            </View>
          )}
          {receipt && walletDue > 0n && (
            <Button
              label={`Collect ${units(walletDue)} ${token}`}
              disabled={blocked}
              onPress={() => app.attempt(collect)}
            />
          )}
          {balance && balance.leaving > walletDue && (
            <Text style={ui.muted}>
              {units(balance.leaving - walletDue)} {token} waiting for the next commit to Solana.
            </Text>
          )}
          {receipt &&
            walletDue === 0n &&
            (orphan || (!view.delegated && view.committed.status >= CONSTANTS.status.closed)) &&
            control('closeReceipt', 'Reclaim receipt rent')}
          {!receipt &&
            me === circle.organiser &&
            !view.delegated &&
            view.committed.status >= CONSTANTS.status.closed &&
            control(
              'closeCircle',
              'Reclaim circle rent',
              'Close this circle permanently after all payouts and required records have settled. You will no longer see the history here.',
            )}
        </View>
      )}
      {balance && actions.payment > 0n && (
        <View style={[ui.card, { gap: 10 }]}>
          <Text style={ui.title}>Contribution due</Text>
          <Text style={ui.text}>
            {units(actions.payment)} {token}
            {actions.fee > 0n ? ` including a ${units(actions.fee)} late fee` : ''}
          </Text>
          {balance.free + balance.arriving < actions.payment ? (
            <Text style={ui.muted}>
              Top up {units(actions.payment - balance.free - balance.arriving)} {token} below.
            </Text>
          ) : (
            <Button label="Pay this round now" disabled={blocked} onPress={() => app.attempt(payNow)} />
          )}
        </View>
      )}
      {panel && !done && circle.mode === MODE.auction && (card.stage === 'open' || card.stage === 'reveal') && (
        <View style={[ui.card, { gap: 10 }]}>
          <View style={ui.row}>
            <Text style={ui.title}>Bid for the pot</Text>
            {panel.canBid && <Text style={ui.number}>{(discount / 100).toFixed(1)}%</Text>}
          </View>
          {panel.reason ? (
            <Text style={ui.text}>{panel.reason}</Text>
          ) : (
            <>
              <Slider
                accessibilityLabel="Discount"
                minimumValue={0}
                maximumValue={panel.maxDiscountBps}
                step={10}
                value={discount}
                onValueChange={setDiscount}
                disabled={!!draft}
                minimumTrackTintColor={color.accent}
                thumbTintColor={color.accent}
              />
              {panel.summary && <Text style={ui.text}>{panel.summary}</Text>}
              {!previewOnly && (
                <Button
                  label={draft ? 'Retry unconfirmed bid' : pending ? 'Change my bid' : 'Place bid'}
                  disabled={
                    blocked || !saved || saved.me !== me || saved.round !== round || !live || live.round !== round
                  }
                  onPress={() => app.attempt(bid)}
                />
              )}
              <Text style={ui.muted}>{commitReveal ? BID_PRIVACY.commitReveal : BID_PRIVACY.sealed}</Text>
            </>
          )}
          {pending && <Text style={ui.text}>Last confirmed bid · {pending.discountBps / 100}%</Text>}
          {draft && (
            <Text style={ui.text}>
              Unconfirmed bid · {draft.discountBps / 100}%. Keep this phone available. Only the accepted bid can be
              revealed.
            </Text>
          )}
          {commitReveal && revealed?.wallet === me && revealed?.round === round && (
            <Text style={ui.text}>Reveal confirmed.</Text>
          )}
          {commitReveal && actions.reveal && !(revealed?.wallet === me && revealed?.round === round) && (
            <>
              {draft && (
                <Button
                  disabled={blocked}
                  label="Try revealing unconfirmed bid"
                  onPress={() => app.attempt(() => reveal(draft))}
                />
              )}
              {pending && (
                <Button
                  disabled={blocked}
                  label="Reveal confirmed bid"
                  onPress={() => app.attempt(() => reveal(pending))}
                />
              )}
            </>
          )}
        </View>
      )}
      {balance && (
        <View style={[ui.card, { gap: 10 }]}>
          <View style={ui.row}>
            <Text style={ui.title}>Your balance</Text>
            <Text style={ui.number}>
              {money(balance.free)} {token}
            </Text>
          </View>
          <Text style={ui.text}>
            {money(balance.held)} held back · {money(balance.stake)} stake
          </Text>
          {!done && <Bar value={balance.cover} label="Rounds your balance covers" />}
          {balance.arriving > 0n && (
            <Text style={ui.text}>
              {units(balance.arriving)} {token} arriving
            </Text>
          )}
          {balance.arriving > 0n &&
            circle.status === CONSTANTS.status.active &&
            control('credit', 'Credit existing deposit')}
          {!done && !previewOnly && (
            <>
              <TextInput
                style={ui.input}
                accessibilityLabel={`Amount in ${token}`}
                placeholder={`Amount in ${token}`}
                keyboardType="decimal-pad"
                value={amount}
                onChangeText={setAmount}
              />
              <View style={ui.row}>
                <View style={{ flex: 1 }}>
                  <Button label="Top up" disabled={blocked || atoms <= 0n} onPress={() => app.attempt(topUp)} />
                </View>
                <View style={{ flex: 1 }}>
                  <Button
                    label="Withdraw"
                    quiet
                    disabled={
                      blocked || atoms <= 0n || atoms > balance.free || circle.status !== CONSTANTS.status.active
                    }
                    onPress={() => app.attempt(withdraw)}
                  />
                </View>
              </View>
            </>
          )}
        </View>
      )}
      <View style={[ui.card, { gap: 12 }]}>
        <Options
          label="Circle details"
          value={section}
          onChange={setSection}
          items={[
            { value: 'Members', label: 'Members' },
            { value: 'Activity', label: 'Activity' },
          ]}
        />
        {section === 'Members' ? (
          seatChips(circle, me).map((chip) => {
            const person = circle.seat[chip.index]
            const filled = chip.state !== 'vacant'
            const state =
              chip.state === 'unpaid' && card.stage !== 'open' && card.stage !== 'reveal' ? 'joined' : chip.state
            return (
              <View key={chip.index} style={[ui.row, ui.rule]}>
                <View style={{ flex: 1 }}>
                  <Text style={ui.number}>
                    {chip.index + 1}. {chip.mine ? 'You' : filled ? short(chip.member) : 'Open seat'}
                  </Text>
                  {filled && (
                    <Text style={ui.muted}>
                      {person.onTime} on time · {person.late} late · {person.covered} covered
                    </Text>
                  )}
                </View>
                {filled && (
                  <Text style={[ui.text, { color: chip.state === 'defaulted' ? color.bad : color.accent }]}>
                    {chip.state === 'won' ? 'Won round ' + chip.won : state}
                  </Text>
                )}
              </View>
            )
          })
        ) : (
          <>
            {receipt && (
              <View style={{ gap: 6 }}>
                <View style={ui.row}>
                  <Text style={ui.text}>Deposits with stake</Text>
                  <Text style={ui.number}>
                    {units(receipt.deposited[0])} {token}
                  </Text>
                </View>
                <View style={ui.row}>
                  <Text style={ui.text}>Paid to wallet</Text>
                  <Text style={ui.number}>
                    {units(receipt.paid[0])} {token}
                  </Text>
                </View>
              </View>
            )}
            {!historyRows.length && <Text style={ui.muted}>No round has settled yet.</Text>}
            {historyRows.map((row) => (
              <View key={row.round} style={[ui.rule, { gap: 4 }]}>
                <View style={ui.row}>
                  <Text style={ui.number}>
                    Round {row.round} · {row.mine ? 'You' : short(row.winner)}
                  </Text>
                  <Text style={ui.text}>{row.discountBps / 100}% off</Text>
                </View>
                {row.forced && <Text style={ui.muted}>Payment shortfall · payout held</Text>}
              </View>
            ))}
          </>
        )}
      </View>
      {Platform.OS === 'android' && seat && circle.status === CONSTANTS.status.active && !done && (
        <View style={{ gap: 10 }}>
          <Button quiet label="Show schedule on home screen" onPress={() => app.attempt(() => pinDue(circle))} />
          {reminder && (
            <Button
              quiet
              label={`Remind me · ${new Date(reminder.at * 1000).toLocaleString()}`}
              onPress={() =>
                app.attempt(async () => {
                  await setReminder(address, reminder)
                  setNotice('One reminder scheduled for this circle.')
                })
              }
            />
          )}
          <Button
            quiet
            label="Clear local reminder"
            onPress={() =>
              app.attempt(async () => {
                await setReminder(address, null)
                setNotice('Reminder cleared.')
              })
            }
          />
        </View>
      )}
      {actions.leave &&
        control('leave', 'Leave circle', 'Return your deposits and stake to the wallet and free this seat.')}
      <Attribution />
    </ScrollView>
  )
}
