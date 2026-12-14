/**
 * One circle: the round and its phase, the seats, your balance with Top up
 * and Withdraw, the bid panel (a committed bid is revealed by the app while
 * this screen is open), the settled rounds, and every transaction this
 * phone sent for it.
 */
import { isAddress, type Address } from '@solana/kit'
import { CONSTANTS, seatOf, fromHex, MODE } from 'chit-client'
import type { Actor } from 'rollup-kit-web'
import { useLocalSearchParams, useRouter } from 'expo-router'
import React, { useEffect, useState } from 'react'
import { Platform, Text, TextInput, View } from 'react-native'

import { useApp, useCircle, useLog, useNow, useService } from '../../lib/app.tsx'
import { Attribution, Bar, Button, SentList, Status } from '../../lib/parts.tsx'
import { DiscountSlider, Invite, Options, Seats } from '../../lib/controls.tsx'
import { chainConfig, sha256, store, setReminder, extra } from '../../lib/platform.ts'
import { Screen } from '../../lib/Screen'
import { pinDue } from '../../widgets/NextDue.tsx'
import { color, ui } from '../../lib/theme.ts'
import {
  bidSteps,
  circleStep,
  guaranteeTargets,
  type CircleAction,
  payDueSteps,
  payStep,
  receiptState,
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
  finishedSummary,
  history,
  memberName,
  memberWait,
  money,
  organiserName,
  parseAmount,
  paymentUnit,
  seatChips,
  shouldReveal,
  roundActions,
  roundTimes,
  reminderFor,
  TEST_TABLE_NOTE,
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

/** Runs `fire` after a render in which `due` holds. `fire` must make `due` false, or it runs again. */
function When({ due, fire }: { due: boolean; fire: () => void }) {
  useEffect(() => {
    if (due) fire()
  }, [due, fire])
  return null
}

function CirclePage({ address }: { address: Address }) {
  const router = useRouter()
  const app = useApp()
  const { view, missing, refresh, failed } = useCircle(address)
  const now = useNow()
  const bots = useService()?.bots ?? []
  const sent = useLog(address)
  const [discount, setDiscount] = useState(0)
  const [notice, setNotice] = useState('')
  // The app's own reveal attempts, and the round they belong to.
  const [tried, setTried] = useState({ round: 0, tries: 0, at: 0 })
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
            setDiscount(draft?.discountBps ?? bid?.discountBps ?? 0)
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
  const blocked = !!app.busy || !me || failed || needsSession
  const practice = (circle.flags & CONSTANTS.circleFlags.practice) !== 0
  // Paid in full once the circle is over: only then is "received" the whole of it.
  const settled = !!receipt && receiptState(view.committed, receipt) === 'settled'
  const historyRows = history(circle, me)
  // The circle's own steps are buttons for its organiser only. A member reads who sends them, and how soon.
  const organises = me === circle.organiser
  const waiting = organises
    ? null
    : memberWait({ ...actions, drawn: card.stage === 'drawn' }, circle.organiser === extra.hostAddress)
  const after = async (ok: boolean) => {
    refresh()
    return ok
  }

  const topUp = async () => {
    if (!me || atoms <= 0n) return
    const { open, session } = await app.sessionFor()
    const ok = await after(
      !!(await app.act(
        await topUpSteps(chainConfig, view, { wallet: me, mint: circle.mint, k: 0, amount: atoms, openSession: open }),
        session,
        address,
      )),
    )
    if (ok) setAmount('')
    else setNotice('Check the arriving balance before depositing again. If tokens arrived, credit them below.')
  }
  // Rollup steps are signed by the session key alone: one that ran out is
  // renewed first, in a step the wallet approves.
  const rollupAct = async (build: (who: Actor) => Promise<Step[]>) => {
    if (!me) return false
    const ensured = await app.sessionFor()
    return !!(await app.act(await withSession(me, ensured, now, build), ensured.session, address))
  }
  const withdraw = async () => {
    if (!me || atoms <= 0n) return
    if (await after(await rollupAct((who) => withdrawSteps(chainConfig, view, who, circle.mint, 0, atoms))))
      setAmount('')
  }
  const collect = async () =>
    me && after(!!(await app.act([await payStep(chainConfig, address, me, circle.mint, 0)], undefined, address)))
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
      const done = { ...copy, revealed: true }
      await confirmBid(store, address, me, done)
      setSaved({ me, address, round, bid: done, draft: null })
    }
  }
  // Reveal the confirmed bid without being asked, once the window opens: a bid nobody reveals does not count.
  const tries = tried.round === round ? tried.tries : 0
  const revealDue = shouldReveal({
    // A second into the window: the rollup's clock decides, and it may be that much behind this phone's.
    reveal: actions.reveal && now > roundTimes(circle).revealsAt,
    bid: pending,
    round,
    busy: blocked,
    tries,
    lastTryAt: tried.round === round ? tried.at : 0,
    now,
  })
  const revealNow = () => {
    if (!pending) return
    setTried({ round, tries: tries + 1, at: now })
    app.attempt(() => reveal(pending))
  }
  const perform = async (action: CircleAction) => {
    if (!me || blocked) return
    setConfirm(null)
    const step = await circleStep(chainConfig, view, me, action)
    const ok =
      step.layer === 'rollup' ? await rollupAct(async () => [step]) : !!(await app.act([step], undefined, address))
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
        : !!(await app.act(await startSteps(chainConfig, view, me, seed), undefined, address))
    await after(ok)
  }

  return (
    <Screen>
      <When due={revealDue} fire={revealNow} />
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
        <Text style={ui.light}>
          {organiserName(circle.organiser, extra.hostAddress)}
          {practice ? ` · ${TEST_TABLE_NOTE}` : ''}
        </Text>
        {card.stage === 'closed' && receipt && !isGuarantor && (
          <Text accessibilityLiveRegion="polite" style={[ui.light, { color: color.lime }]}>
            {settled ? finishedSummary(receipt, token) : 'Finished. Your payout has not arrived yet.'}
          </Text>
        )}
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
                if (open)
                  await app.act(
                    [{ layer: 'l1', label: 'Authorize one-tap key', instructions: [open] }],
                    undefined,
                    address,
                  )
                refresh()
              })
            }
          />
        </View>
      )}
      {card.stage === 'forming' && circle.seats < circle.seatsMax && <Invite circle={address} />}
      <View style={{ gap: 10, marginBottom: 12 }}>
        {me && !isGuarantor && (actions.join || guaranteeTargets(chainConfig, view, me).length > 0) && (
          <Button
            label={actions.join ? 'Review invitation' : 'Review a guarantee'}
            onPress={() => router.push(`/join?c=${address}` as never)}
          />
        )}
        {organises && (actions.draw || card.stage === 'drawn' || actions.seal) && (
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
        {organises && actions.tick && control('tick', actions.tick)}
        {actions.finish &&
          (organises || actions.stalled) &&
          control(
            'finish',
            actions.stalled ? 'Close stalled circle' : 'Finish circle',
            actions.stalled
              ? 'This ends the circle early and distributes the remaining assets under its recovery rules.'
              : undefined,
          )}
        {waiting && (
          <Text accessibilityLiveRegion="polite" style={ui.text}>
            {waiting}
          </Text>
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
                {units(circle.seat[receipt.seat].guarantee)} {token} can still cover unpaid dues and late fees. You can
                collect unused funds after the circle finishes or the member leaves.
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
              <Options
                label="Quick discount"
                value={discount}
                onChange={(value) => !draft && setDiscount(value)}
                items={[0, 500, 1000, 2000]
                  .filter((bps) => bps < panel.maxDiscountBps)
                  .map((bps) => ({ value: bps, label: `${bps / 100}%` }))
                  .concat({ value: panel.maxDiscountBps, label: `Max ${panel.maxDiscountBps / 100}%` })}
              />
              <DiscountSlider
                label="Discount"
                max={panel.maxDiscountBps}
                step={10}
                value={discount}
                onChange={setDiscount}
                disabled={!!draft}
              />
              {panel.summary && <Text style={ui.text}>{panel.summary}</Text>}
              <Button
                label={draft ? 'Retry unconfirmed bid' : pending ? 'Change my bid' : 'Place bid'}
                disabled={
                  blocked || !saved || saved.me !== me || saved.round !== round || !live || live.round !== round
                }
                onPress={() => app.attempt(bid)}
              />
              <Text style={ui.muted}>{commitReveal ? BID_PRIVACY.commitReveal : BID_PRIVACY.sealed}</Text>
              {commitReveal && <Text style={ui.muted}>Chit reveals your bid while this screen is open.</Text>}
            </>
          )}
          {pending && <Text style={ui.text}>Last confirmed bid · {pending.discountBps / 100}%</Text>}
          {draft && (
            <Text style={ui.text}>
              Unconfirmed bid · {draft.discountBps / 100}%. Keep this phone available. Only the accepted bid can be
              revealed.
            </Text>
          )}
          {commitReveal && pending?.revealed && (
            <Text accessibilityLiveRegion="polite" style={ui.text}>
              Reveal confirmed.
            </Text>
          )}
          {commitReveal && actions.reveal && !pending?.revealed && (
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
          {!done && (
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
                    {chip.index + 1}. {filled ? memberName(chip.member, me, bots) : 'Open seat'}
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
                    Round {row.round} · {memberName(row.winner, me, bots)}
                  </Text>
                  <Text style={ui.text}>{row.discountBps / 100}% off</Text>
                </View>
                {row.forced && <Text style={ui.muted}>Payment shortfall · payout held</Text>}
              </View>
            ))}
            <Text style={[ui.title, ui.rule]}>Transactions from this phone</Text>
            {!sent.length && <Text style={ui.muted}>None yet.</Text>}
            <SentList rows={sent} />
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
    </Screen>
  )
}
