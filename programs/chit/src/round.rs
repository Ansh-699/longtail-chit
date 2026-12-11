//! Rounds: the settlement maths as pure functions over the account structs
//! (unit-tested on the host, below), then the instructions that run them.
//!
//! ```text
//! open_round    due = contribution * unit price; each seat pays from its
//!               balance (token 0 first, else the other token)
//! settle_round  every seat still unpaid pays due + late fee from its
//!               balance, stake, held payout, then guarantee
//!                 paid in full            -> late or covered
//!                 short, not yet won      -> forced to win this round
//!                 short, already won      -> defaulted
//!               winner = forced seat, else best bid, else next in the draw
//!               payout = pot * (1 - discount); the discount is split among
//!               the other active seats; part of the payout is held back
//! ```
//!
//! Money only moves between buckets of one circle here, so per token
//! `sum(bal + held) + stakes + guarantees + pot + carry` equals
//! `sum(credited - withdrawn) + guaranteed` after every instruction.

use pinocchio::{
    cpi::Signer,
    error::ProgramError,
    sysvars::{rent::Rent, Sysvar},
    AccountView, Address, ProgramResult,
};
use rollup_kit::{
    account::{now, Layout},
    magicblock::{self, Commit},
    per::crank,
    seeds, session, Error as KitError, Reader,
};

use crate::{
    custody,
    error::Error,
    reference::{self, PRICE_SCALE},
    sealed,
    session::ACTION_PAY,
    state::*,
};

pub const BPS: u64 = 10_000;
/// Rollup slots in a second (50 ms each).
pub const SLOTS_PER_SECOND: u64 = 20;
/// Seed of the one crank a circle schedules, before `schedule` puts its
/// nonce in the last 8 bytes (`crank::nonce_seed`).
pub const CRANK_SEED: [u8; 32] = *b"chit-tick-0000000000000000000000";
/// Second data byte of the `tick` the crank runs. Hydra parks a crank for
/// good after 10 failed runs in a row (rollup-kit `per::crank`), so that
/// form ends `Ok`, changing nothing, where `tick` would refuse a round for a
/// stale reference; the round opens at the first run with a fresh value.
pub const QUIET: u8 = 1;
/// Lamports the crank's tick wants the circle to hold above its
/// rent-exempt minimum before it settles a round, whose commit the circle
/// pays: MagicBlock documents 0.001 SOL for a commit past an account's free
/// ones (not measured: every local commit was free), and a delegated payer
/// holding only its rent cannot commit (rollup-kit's spike 1). Below it the
/// crank's form waits, as for a stale value, until a top-up comes (chitd
/// tops a circle up well before, `TOPUP_BELOW_SOL`).
pub const COMMIT_RESERVE: u64 = 1_000_000;

/// How often the crank calls `tick`: every 60 seconds, and for a short
/// window four times within it, never under 5 seconds.
pub fn tick_seconds(window: i64) -> i64 {
    (window / 4).clamp(5, 60)
}

fn overflow() -> Error {
    Error::InvalidAmount
}

/// This round's contribution in atoms of token 0: `contribution_units`
/// (millionths of the unit) times the unit's price (12 decimals).
pub fn due_amount(contribution_units: u64, unit_value: i64) -> Result<u64, Error> {
    if unit_value <= 0 {
        return Err(Error::StaleRef);
    }
    let due = u128::from(contribution_units) * unit_value as u128 / PRICE_SCALE;
    u64::try_from(due)
        .ok()
        .filter(|due| *due > 0)
        .ok_or_else(overflow)
}

/// Atoms of the other token that pay `amount` atoms of token 0 at `alt_px`,
/// rounded up so the pot is never short.
pub fn alt_amount(amount: u64, alt_px: u64) -> Result<u64, Error> {
    if alt_px == 0 {
        return Err(Error::AltRefused);
    }
    u64::try_from((u128::from(amount) * PRICE_SCALE).div_ceil(u128::from(alt_px)))
        .map_err(|_| overflow())
}

/// What `alt` atoms of the other token are worth in token 0, rounded down.
pub fn alt_worth(alt: u64, alt_px: u64) -> u64 {
    u64::try_from(u128::from(alt) * u128::from(alt_px) / PRICE_SCALE).unwrap_or(u64::MAX)
}

pub fn late_fee(due: u64, late_bps: u16) -> u64 {
    (u128::from(due) * u128::from(late_bps) / u128::from(BPS)) as u64
}

/// `amount * bps / 10_000`, rounded down.
pub fn share_of(amount: u64, bps: u16) -> u64 {
    (u128::from(amount) * u128::from(bps.min(BPS as u16)) / u128::from(BPS)) as u64
}

/// How one pot is divided. `payout + share * others + carry` is the pot.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Split {
    pub payout: u64,
    /// What each other active seat receives.
    pub share: u64,
    /// The remainder of the division, kept for the next pot.
    pub carry: u64,
}

/// The winner takes the pot less `discount_bps`; the discount is split
/// equally among `others`. With nobody to share with, the winner takes all.
pub fn split(pot: u64, discount_bps: u16, others: u32) -> Split {
    if others == 0 {
        return Split {
            payout: pot,
            share: 0,
            carry: 0,
        };
    }
    let dividend = share_of(pot, discount_bps);
    let share = dividend / u64::from(others);
    Split {
        payout: pot - dividend,
        share,
        carry: dividend - share * u64::from(others),
    }
}

fn take(bucket: &mut u64, need: &mut u64) -> u64 {
    let taken = (*bucket).min(*need);
    *bucket -= taken;
    *need -= taken;
    taken
}

/// Takes up to `need` (token 0) from a bucket of the other token at
/// `alt_px`. Returns the atoms of the other token taken.
fn take_alt(bucket: &mut u64, need: &mut u64, alt_px: u64) -> u64 {
    if *need == 0 || *bucket == 0 || alt_px == 0 {
        return 0;
    }
    // What the whole need costs; no amount fits when the price is tiny.
    let want = alt_amount(*need, alt_px).ok();
    let taken = want.map_or(*bucket, |want| (*bucket).min(want));
    *bucket -= taken;
    // A partial take is worth less than the need: `taken < want` means
    // `taken * alt_px < need * scale`.
    *need = if want == Some(taken) {
        0
    } else {
        need.saturating_sub(alt_worth(taken, alt_px))
    };
    taken
}

/// What a seat's own money covered of a contribution it did not pay.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Cover {
    /// Moved into the pot, per token.
    pub pot: [u64; TOKENS],
    /// Atoms of token 0 still missing.
    pub short: u64,
    /// The free balance was not enough: the stake, a held payout or the
    /// guarantee was used.
    pub backed: bool,
}

/// Takes `need` from the seat: free balance first, then stake, then held
/// payout, then the guarantee. Takes what there is even when it falls short.
pub fn cover(seat: &mut Seat, need: u64, alt_px: u64) -> Cover {
    let mut need = need;
    let mut pot = [0; TOKENS];
    pot[0] += take(&mut seat.bal[0], &mut need);
    pot[1] += take_alt(&mut seat.bal[1], &mut need, alt_px);
    let backed = need > 0;
    pot[0] += take(&mut seat.stake, &mut need);
    pot[0] += take(&mut seat.held[0], &mut need);
    pot[1] += take_alt(&mut seat.held[1], &mut need, alt_px);
    pot[0] += take(&mut seat.guarantee, &mut need);
    Cover {
        pot,
        short: need,
        backed,
    }
}

fn add(to: &mut u64, amount: u64) -> Result<(), Error> {
    *to = to.checked_add(amount).ok_or_else(overflow)?;
    Ok(())
}

/// Marks this round paid. A winner who pays on time gets the next slice of
/// the held payout.
pub fn mark_paid(seat: &mut Seat, round: u8, paid: u64, on_time: bool) -> Result<(), Error> {
    seat.paid_round = round;
    add(&mut seat.paid_total, paid)?;
    if !on_time {
        seat.late = seat.late.saturating_add(1);
        return Ok(());
    }
    seat.on_time = seat.on_time.saturating_add(1);
    if seat.won != 0 {
        for k in 0..TOKENS {
            let released = seat.release[k].min(seat.held[k]);
            seat.held[k] -= released;
            add(&mut seat.bal[k], released)?;
        }
    }
    Ok(())
}

/// When the current round may open.
pub fn opens_at(circle: &Circle) -> i64 {
    circle
        .start_at
        .saturating_add(i64::from(circle.round.saturating_sub(1)).saturating_mul(circle.period))
}

/// When the open round's window ends and it may settle.
pub fn closes_at(circle: &Circle) -> i64 {
    circle.round_open_at.saturating_add(circle.window)
}

/// When reveals start in commit and reveal mode: the last quarter of the
/// window.
pub fn reveals_at(circle: &Circle) -> i64 {
    closes_at(circle) - circle.window / 4
}

/// Opens `circle.round`: fixes the contribution from the unit's price and
/// debits every seat that can pay. `alt_px` is the other token's price, 0
/// when it is not accepted now.
///
/// Also what recovers a round whose `Live` the rollup lost: seats already
/// paid stay paid, the rest pay the new amount, and the window restarts.
pub fn open_round(
    circle: &mut Circle,
    book: &mut Book,
    live: &mut Live,
    unit_value: i64,
    alt_px: u64,
    now: i64,
) -> Result<(), Error> {
    let due = due_amount(circle.contribution_units, unit_value)?;
    let round = circle.round;
    live.round = round;
    live.due = due;
    live.alt_px = alt_px;
    sealed::clear(book, round);
    circle.phase = PHASE_OPEN;
    circle.round_open_at = now;
    for seat in circle.seat.iter_mut() {
        if seat.status != SEAT_ACTIVE || seat.paid_round == round {
            continue;
        }
        // A price at which the contribution has no amount in the other
        // token (none posted, or too small to count) means that token
        // cannot pay; it must not stop the round from opening.
        let alt = alt_amount(due, alt_px).ok();
        if seat.bal[0] >= due {
            seat.bal[0] -= due;
            add(&mut circle.pot[0], due)?;
        } else if let Some(alt) = alt.filter(|alt| seat.bal[1] >= *alt) {
            seat.bal[1] -= alt;
            add(&mut circle.pot[1], alt)?;
        } else {
            continue;
        }
        mark_paid(seat, round, due, true)?;
    }
    Ok(())
}

/// The best valid bid of the open round: highest discount, earliest wins a
/// tie, then the earlier seat in the draw. Only seats that paid this round
/// and have not won count.
pub fn best_bid(circle: &Circle, book: &Book) -> Option<(u8, u16)> {
    let mut best: Option<(u8, u16, i64)> = None;
    if book.round != circle.round {
        return None;
    }
    for &index in &circle.order[..circle.rounds as usize] {
        let (seat, entry) = (&circle.seat[index as usize], &book.entries[index as usize]);
        if !entry.valid()
            || seat.status != SEAT_ACTIVE
            || seat.won != 0
            || seat.paid_round != circle.round
            || entry.value > u64::from(circle.max_discount_bps)
        {
            continue;
        }
        let bid = entry.value as u16;
        let better = match best {
            None => true,
            Some((_, discount, at)) => bid > discount || (bid == discount && entry.at < at),
        };
        if better {
            best = Some((index, bid, entry.at));
        }
    }
    best.map(|(index, bid, _)| (index, bid))
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Outcome {
    pub winner: u8,
    pub discount_bps: u16,
    pub forced: bool,
}

/// Settles the open round and advances the circle.
pub fn settle_round(
    circle: &mut Circle,
    book: &mut Book,
    live: &mut Live,
) -> Result<Outcome, Error> {
    let round = circle.round;
    let last = round >= circle.rounds;
    let need = live
        .due
        .checked_add(late_fee(live.due, circle.late_bps))
        .ok_or_else(overflow)?;

    // 1. Seats that did not pay, in drawn order.
    let mut forced = None;
    for i in 0..circle.rounds as usize {
        let index = circle.order[i] as usize;
        let seat = &mut circle.seat[index];
        if seat.status != SEAT_ACTIVE || seat.paid_round == round {
            continue;
        }
        let covered = cover(seat, need, live.alt_px);
        add(&mut seat.paid_total, need - covered.short)?;
        if covered.short == 0 {
            seat.paid_round = round;
            if covered.backed {
                seat.covered = seat.covered.saturating_add(1);
            } else {
                seat.late = seat.late.saturating_add(1);
            }
        } else if seat.won != 0 {
            seat.status = SEAT_DEFAULTED;
        } else if forced.is_none() {
            forced = Some(index as u8);
        }
        for k in 0..TOKENS {
            add(&mut circle.pot[k], covered.pot[k])?;
        }
    }

    // 2. The winner.
    let bid = if circle.mode == MODE_AUCTION {
        best_bid(circle, book)
    } else {
        None
    };
    let (winner, discount_bps) = match (forced, bid) {
        (Some(index), _) => (index, circle.max_discount_bps),
        (None, Some(bid)) => bid,
        (None, None) => {
            let next = circle.order[..circle.rounds as usize]
                .iter()
                .find(|&&index| {
                    let seat = &circle.seat[index as usize];
                    seat.status == SEAT_ACTIVE && seat.won == 0
                })
                .ok_or(Error::NotActive)?;
            (*next, 0)
        }
    };
    let discount_bps = if last { 0 } else { discount_bps };
    let forced = forced.is_some();

    // 3. The pot, per token.
    let others = circle
        .seat
        .iter()
        .enumerate()
        .filter(|(index, seat)| seat.status == SEAT_ACTIVE && *index != winner as usize)
        .count() as u32;
    let rounds_left = u64::from(circle.rounds - round.min(circle.rounds));
    let holdback_bps = if circle.seat[winner as usize].tier == TIER_ESTABLISHED {
        circle.holdback_bps
    } else {
        circle.holdback_new_bps
    };
    for k in 0..TOKENS {
        let pot = circle.pot[k]
            .checked_add(circle.carry[k])
            .ok_or_else(overflow)?;
        let parts = split(pot, discount_bps, others);
        for (index, seat) in circle.seat.iter_mut().enumerate() {
            if seat.status == SEAT_ACTIVE && index != winner as usize {
                add(&mut seat.bal[k], parts.share)?;
            }
        }
        // A forced winner's whole payout is held: it pays the rounds left.
        let held = match (last, forced) {
            (true, _) => 0,
            (false, true) => parts.payout,
            (false, false) => share_of(parts.payout, holdback_bps),
        };
        let seat = &mut circle.seat[winner as usize];
        add(&mut seat.held[k], held)?;
        seat.release[k] = if forced || rounds_left == 0 {
            0
        } else {
            held / rounds_left
        };
        add(&mut seat.bal[k], parts.payout - held)?;
        circle.pot[k] = 0;
        circle.carry[k] = parts.carry;
    }
    let seat = &mut circle.seat[winner as usize];
    seat.won = round;
    if forced {
        seat.flags |= SEAT_FORCED;
    }
    circle.last_winner = winner;
    circle.last_discount_bps = discount_bps;
    circle.discounts[(round as usize - 1) % MAX_SEATS] = discount_bps;

    // 4. Nothing of the round stays behind: losing bids are never copied.
    sealed::clear(book, 0);
    live.due = 0;
    live.alt_px = 0;
    for seat in circle.seat.iter_mut() {
        seat.flags &= !SEAT_WITHDREW;
    }
    if last {
        circle.phase = PHASE_DONE;
    } else {
        circle.round = round + 1;
        circle.phase = PHASE_SETTLED;
    }
    Ok(Outcome {
        winner,
        discount_bps,
        forced,
    })
}

/// Closes a finished circle's ledger: every seat's balance, held payout and
/// stake becomes withdrawn, to be paid on mainnet. An unused guarantee stays
/// where it is: `pay` returns it to the guarantor.
pub fn finish_circle(circle: &mut Circle) -> Result<(), Error> {
    for seat in circle.seat.iter_mut() {
        if seat.status == SEAT_VACANT {
            continue;
        }
        let stake = core::mem::take(&mut seat.stake);
        add(&mut seat.withdrawn[0], stake)?;
        for k in 0..TOKENS {
            let free = core::mem::take(&mut seat.bal[k]);
            let held = core::mem::take(&mut seat.held[k]);
            seat.release[k] = 0;
            add(&mut seat.withdrawn[k], free)?;
            add(&mut seat.withdrawn[k], held)?;
        }
    }
    // After the last round both are zero; if not, the last winner has them.
    for k in 0..TOKENS {
        let rest = core::mem::take(&mut circle.pot[k]) + core::mem::take(&mut circle.carry[k]);
        if let Some(seat) = circle.seat.get_mut(circle.last_winner as usize) {
            add(&mut seat.withdrawn[k], rest)?;
        }
    }
    circle.status = STATUS_CLOSED;
    Ok(())
}

/// How long past its time the circle's next step (the round to open, or
/// the open round to settle) must have waited before anyone can unwind it:
/// a whole period, and never under a day, so an outage of the reporter or
/// the rollup is not taken for a circle that can never go on.
pub const MIN_STALL: i64 = 86_400;

/// When an active circle that has not finished counts as stalled and
/// `finish` unwinds it: [`MIN_STALL`] or a period, whichever is longer,
/// after the round should have opened (phase Settled) or settled (phase
/// Open).
pub fn stalled_at(circle: &Circle) -> i64 {
    let due = if circle.phase == PHASE_OPEN {
        closes_at(circle)
    } else {
        opens_at(circle)
    };
    due.saturating_add(circle.period.max(MIN_STALL))
}

/// Unwinds an active circle that stalled before its last round, so that
/// nothing stays locked in it, then closes it as [`finish_circle`] does.
///
/// 1. What every winner still holds back of its payout, the pot (this
///    round's dues, if one is open) and the remainder kept for the next
///    pot go, per token, to the active seats that have not won, in
///    proportion to what each paid in (`paid_total`): they paid into pots
///    others took, and the held part is what was kept back for the winners'
///    remaining dues. So each loses the same part of what it paid, and a
///    seat that skipped a contribution takes none of what the others paid
///    for it (equal shares gave it a part of the open round's dues it did
///    not pay). Equal shares only when none of them paid anything. What
///    does not divide goes to the first of them in drawn order.
/// 2. Every seat's balance, held payout and stake become withdrawn, which
///    `pay` sends on mainnet; an unused guarantee is its guarantor's again.
///
/// No round is played and nobody is charged. The circle is marked
/// [`CIRCLE_UNWOUND`]: its records count no finished circle.
pub fn unwind_circle(circle: &mut Circle) -> Result<(), Error> {
    let waiting = |seat: &Seat| seat.status == SEAT_ACTIVE && seat.won == 0;
    let paid: u128 = circle
        .seat
        .iter()
        .filter(|seat| waiting(seat))
        .map(|seat| u128::from(seat.paid_total))
        .sum();
    let weight = |seat: &Seat| {
        if paid == 0 {
            1
        } else {
            u128::from(seat.paid_total)
        }
    };
    let total: u128 = circle
        .seat
        .iter()
        .filter(|seat| waiting(seat))
        .map(weight)
        .sum();
    let first = circle.order[..circle.rounds as usize]
        .iter()
        .map(|&index| index as usize)
        .find(|&index| waiting(&circle.seat[index]));
    if let Some(first) = first {
        for k in 0..TOKENS {
            let mut pool = u128::from(core::mem::take(&mut circle.pot[k]))
                + u128::from(core::mem::take(&mut circle.carry[k]));
            for seat in circle.seat.iter_mut() {
                if seat.status != SEAT_VACANT && seat.won != 0 {
                    pool += u128::from(core::mem::take(&mut seat.held[k]));
                    seat.release[k] = 0;
                }
            }
            let pool = u64::try_from(pool).map_err(|_| overflow())?;
            let mut given = 0;
            for seat in circle.seat.iter_mut().filter(|seat| waiting(seat)) {
                // At most `pool`: a seat's weight is part of `total`.
                let share = (u128::from(pool) * weight(seat) / total) as u64;
                add(&mut seat.bal[k], share)?;
                given += share;
            }
            add(&mut circle.seat[first].bal[k], pool - given)?;
        }
    }
    circle.flags |= CIRCLE_UNWOUND;
    finish_circle(circle)
}

/// Both sides of the ledger identity for token `k`: what the circle holds,
/// and what its members and guarantors put in and have not taken out.
pub fn ledger(circle: &Circle, k: usize) -> (u128, u128) {
    let mut held = u128::from(circle.pot[k]) + u128::from(circle.carry[k]);
    let mut owed = if k == 0 {
        u128::from(circle.guaranteed)
    } else {
        0
    };
    let mut withdrawn = 0;
    for seat in circle.seat.iter() {
        held += u128::from(seat.bal[k]) + u128::from(seat.held[k]);
        if k == 0 {
            held += u128::from(seat.stake) + u128::from(seat.guarantee);
        }
        owed += u128::from(seat.credited[k]);
        withdrawn += u128::from(seat.withdrawn[k]);
    }
    (held + withdrawn, owed)
}

fn circle_seeds<'a>(
    circle: &'a Circle,
    id: &'a [u8; 8],
    bump: &'a [u8; 1],
) -> [pinocchio::cpi::Seed<'a>; 4] {
    seeds!(CIRCLE_SEED, &circle.organiser, id, bump)
}

/// 20 `tick` (rollup; no signer, so a crank can call it): `[circle (w),
/// book (w), config, sponsor, ref, live (w)]`, then in rollup mode
/// `[magic_context (w), fee_vault (w), magic_program]`. `book` and `live`
/// are at the circle's `seal_nonce` (`state::load_bids_mut`), `ref` at the
/// sponsor's nonce.
///
/// Opens the round when it is time, settles it when its window is over,
/// and commits the circle after a settlement. When nothing is due it
/// succeeds and changes nothing: a crank whose instruction fails never
/// advances. Data: none, or [`QUIET`] (the crank's form), which also waits,
/// changing nothing, on a stale value and on a circle holding less than
/// its rent and [`COMMIT_RESERVE`] for the settlement's commit.
pub fn tick(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [circle_view, book, config, sponsor, reference, live, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let quiet = data.u8().is_ok_and(|flag| flag == QUIET);
    let config = load_config(config, program_id)?;
    let circle = load_circle_mut(circle_view, program_id)?;
    if circle.status != STATUS_ACTIVE {
        return Err(Error::NotActive.into());
    }
    let now = now()?;
    match circle.phase {
        PHASE_SETTLED if now < opens_at(circle) => return Ok(()),
        PHASE_SETTLED | PHASE_OPEN => {}
        _ => return Ok(()),
    }
    let nonce = circle.seal_nonce;
    let book = load_bids_mut(
        book,
        circle_view.address(),
        &nonce,
        program_id,
        config.rollup(),
    )?;
    let live = load_live_mut(live, circle_view.address(), &nonce, program_id)?;
    // A round is opened when its time comes, and opened again when the
    // rollup lost the `Live` that held its contribution.
    if circle.phase == PHASE_SETTLED || live.round != circle.round {
        let reference = load_ref(reference, sponsor, program_id)?;
        let alt_px = reference::alt_value(reference, circle.alt_index, now).unwrap_or(0);
        // `StaleRef` comes before `open_round` changes anything.
        return match reference::unit_value(reference, circle.unit, now)
            .and_then(|unit_value| open_round(circle, book, live, unit_value, alt_px, now))
        {
            Err(Error::StaleRef) if quiet => Ok(()),
            opened => Ok(opened?),
        };
    }
    if now < closes_at(circle) {
        return Ok(());
    }
    // The crank's form settles only when the circle can pay the commit: a
    // run that fails ten times parks the crank for good.
    if quiet && config.rollup() {
        let floor = Rent::get()?
            .try_minimum_balance(Circle::LEN)?
            .saturating_add(COMMIT_RESERVE);
        if circle_view.lamports() < floor {
            return Ok(());
        }
    }
    // What the settlement takes in the other token is worth no more than
    // its price now: one deposited after a fall in the window must not pay
    // at the opening price. Without a fresh price the opening one stands.
    if let Some(now_px) = load_ref(reference, sponsor, program_id)
        .ok()
        .and_then(|reference| reference::alt_value(reference, circle.alt_index, now).ok())
    {
        live.alt_px = live.alt_px.min(now_px);
    }
    settle_round(circle, book, live)?;
    if config.rollup() {
        let commit = Commit::parse(rest, circle_view, &config.validator)?;
        let (id, bump) = (circle.id.to_le_bytes(), [circle.bump]);
        let signer_seeds = circle_seeds(circle, &id, &bump);
        commit.commit_payer(&Signer::from(&signer_seeds))?;
    }
    Ok(())
}

/// 17 `pay_due` (rollup; the member or a session with `ACTION_PAY`):
/// `[signer (s), circle (w), receipt, live, sponsor, ref, session]`, data
/// `k u8, max_amount u64`. `session` is any account when the member signs.
///
/// Pays this round's contribution from the seat's balance in token `k`,
/// with the late fee once `on_time` has passed. The other token is priced
/// at the reference of this moment, never above `max_amount`.
pub fn pay_due(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [signer, circle_view, receipt, live, sponsor, reference, session_view, ..] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let k = data.u8()? as usize;
    let max_amount = data.u64()?;
    data.end()?;
    let circle = load_circle_mut(circle_view, program_id)?;
    let receipt = load_receipt(receipt, circle_view.address(), program_id)?;
    let index = custody::member_seat(circle, receipt)?;
    session::authorize(
        program_id,
        signer,
        &receipt.wallet,
        Some(session_view),
        ACTION_PAY,
    )?;
    let live = load_live(live, circle_view.address(), &circle.seal_nonce, program_id)?;
    if circle.status != STATUS_ACTIVE || circle.phase != PHASE_OPEN || live.round != circle.round {
        return Err(Error::RoundNotOpen.into());
    }
    let now = now()?;
    let (round, late_bps, alt_index) = (circle.round, circle.late_bps, circle.alt_index);
    let on_time = now <= circle.round_open_at.saturating_add(circle.on_time);
    let seat = &mut circle.seat[index];
    if seat.status != SEAT_ACTIVE {
        return Err(Error::NotEligible.into());
    }
    if seat.paid_round == round {
        return Err(Error::NothingOwed.into());
    }
    custody::credit(seat, receipt)?;
    let fee = if on_time {
        0
    } else {
        late_fee(live.due, late_bps)
    };
    let need = live
        .due
        .checked_add(fee)
        .ok_or(KitError::ArithmeticOverflow)?;
    let amount = match k {
        0 => need,
        1 => {
            let reference = load_ref(reference, sponsor, program_id)?;
            alt_amount(need, reference::alt_value(reference, alt_index, now)?)?
        }
        _ => return Err(Error::InvalidAmount.into()),
    };
    if amount > max_amount {
        return Err(Error::InvalidAmount.into());
    }
    if seat.bal[k] < amount {
        return Err(Error::InsufficientFunds.into());
    }
    seat.bal[k] -= amount;
    mark_paid(seat, round, need, on_time)?;
    add(&mut circle.pot[k], amount)?;
    Ok(())
}

/// 22 `finish` (rollup; anyone): `[circle (w), book (w), config]`, then in
/// rollup mode the commit tail, and for a circle with a crank `[crank (w),
/// magic_vault (w), hydra_program]`. `book` is where the bids go
/// (`state::bids_seed`); any account in a rollup circle that was never
/// sealed. After the last round: releases stakes and held payouts into
/// what `pay` owes each member, empties the book, cancels the crank and
/// commits and undelegates the circle. The book is not committed: in a
/// rollup it is ephemeral and cannot be.
///
/// The way out of a circle that can never go on (its book could not be
/// made, no reference value comes, nobody can pay its commits): once it has
/// stalled ([`stalled_at`]: its next step a period late, and at least a
/// day), the same `finish` unwinds it ([`unwind_circle`]) and hands it back
/// the same way, so stakes, guarantees and balances are never locked in
/// it for good.
///
/// The crank's `tick` could only fail once the circle is closed, and Hydra
/// would retry it until it parked it, its rent in it for good; the circle
/// is its authority, so it is cancelled here and Hydra refunds its rent to
/// the circle, which goes back to mainnet with it.
pub fn finish(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [circle_view, book_view, config, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let config = load_config(config, program_id)?;
    let circle = load_circle_mut(circle_view, program_id)?;
    if circle.status != STATUS_ACTIVE {
        return Err(Error::NotActive.into());
    }
    let done = circle.phase == PHASE_DONE;
    if !done && now()? < stalled_at(circle) {
        return Err(Error::TooEarly.into());
    }
    // A rollup circle that was never sealed has no book.
    if !config.rollup() || circle.seal_nonce != [0; 8] {
        let book = load_bids_mut(
            book_view,
            circle_view.address(),
            &circle.seal_nonce,
            program_id,
            config.rollup(),
        )?;
        sealed::clear(book, 0);
    }
    if done {
        finish_circle(circle)?;
    } else {
        unwind_circle(circle)?;
    }
    if config.rollup() {
        let commit = Commit::parse(rest, circle_view, &config.validator)?;
        let (id, bump) = (circle.id.to_le_bytes(), [circle.bump]);
        let signer_seeds = circle_seeds(circle, &id, &bump);
        if circle.crank_nonce != [0; 8] {
            let [_, _, magic_program, crank_view, magic_vault, hydra_program, ..] = rest else {
                return Err(ProgramError::NotEnoughAccountKeys);
            };
            let seed = crank::nonce_seed(CRANK_SEED, &circle.crank_nonce);
            if *crank_view.address() != crank::crank_address(circle_view.address(), &seed) {
                return Err(KitError::InvalidAccount.into());
            }
            // Gone already (Hydra closed it): nothing to cancel.
            if crank_view.owned_by(&crank::HYDRA_EPHEMERAL_PROGRAM_ID) {
                crank::cancel(
                    circle_view,
                    crank_view,
                    magic_vault,
                    magic_program,
                    hydra_program,
                    &[Signer::from(&signer_seeds)],
                )?;
            }
        }
        commit.commit_and_undelegate(circle_view, None, &Signer::from(&signer_seeds))?;
    }
    Ok(())
}

/// 27 `schedule` (rollup mode only; anyone): `[circle (w), book, config,
/// sponsor, ref, live, crank (w), magic_vault (w), magic_program,
/// hydra_program]`, then the circle's current crank once it has had one.
/// Data `nonce [8]`: random, not all zeros. Creates the Hydra crank, paid
/// by the circle, that calls `tick` every [`tick_seconds`] for as long as
/// the circle can run.
///
/// The crank's seed is [`CRANK_SEED`] with the nonce in its last 8 bytes,
/// written into the circle, so nobody can know its address before it
/// exists and fund it first: a fixed seed let anyone stop the rollup from
/// ever making it (local rollup, 11 Dec 2026). An address someone did fund
/// is refused (`AddressTaken`): send again with a fresh nonce. One crank at
/// a time: another only once the current one is gone.
pub fn schedule(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [circle_view, book, config_view, sponsor, reference, live, crank_view, magic_vault, magic_program, hydra_program, rest @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let nonce = magicblock::read_nonce(data)?;
    data.end()?;
    let config = load_config(config_view, program_id)?;
    if !config.rollup() {
        return Err(Error::InvalidInstruction.into());
    }
    let circle = load_circle_mut(circle_view, program_id)?;
    if circle.status != STATUS_ACTIVE {
        return Err(Error::NotActive.into());
    }
    // The scheduled instruction is stored as given, so every account in it
    // is checked here: a wrong one would make each tick fail.
    load_bids(
        book,
        circle_view.address(),
        &circle.seal_nonce,
        program_id,
        true,
    )?;
    load_live(live, circle_view.address(), &circle.seal_nonce, program_id)?;
    load_ref(reference, sponsor, program_id)?;
    if circle.crank_nonce != [0; 8] {
        let current = rest.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
        let seed = crank::nonce_seed(CRANK_SEED, &circle.crank_nonce);
        if *current.address() != crank::crank_address(circle_view.address(), &seed) {
            return Err(KitError::InvalidAccount.into());
        }
        if current.owned_by(&crank::HYDRA_EPHEMERAL_PROGRAM_ID) {
            return Err(KitError::AlreadyInitialized.into());
        }
    }
    let fee_vault = magicblock::fee_vault_address(&config.validator);
    let metas = [
        crank::SchedMeta::writable(circle_view.address().to_bytes()),
        crank::SchedMeta::writable(book.address().to_bytes()),
        crank::SchedMeta::readonly(config_view.address().to_bytes()),
        crank::SchedMeta::readonly(sponsor.address().to_bytes()),
        crank::SchedMeta::readonly(reference.address().to_bytes()),
        crank::SchedMeta::writable(live.address().to_bytes()),
        crank::SchedMeta::writable(magicblock::MAGIC_CONTEXT_ID.to_bytes()),
        crank::SchedMeta::writable(fee_vault.to_bytes()),
        crank::SchedMeta::readonly(magicblock::MAGIC_PROGRAM_ID.to_bytes()),
    ];
    // Enough ticks for every round, with room for rounds that open late.
    // The scheduler service ticks too, so running out is not fatal.
    let every = tick_seconds(circle.window);
    let ticks = (i64::from(circle.rounds) * circle.period / every) as u64 + 120;
    let (id, bump) = (circle.id.to_le_bytes(), [circle.bump]);
    let signer_seeds = circle_seeds(circle, &id, &bump);
    // The kit checks the vault, the Magic and Hydra programs and the crank's
    // address, and refuses one someone funded, before it creates anything.
    crank::schedule_runs(
        circle_view,
        crank_view,
        magic_vault,
        magic_program,
        hydra_program,
        crank::nonce_seed(CRANK_SEED, &nonce),
        // The circle, so `finish` can cancel it and take its rent back.
        circle_view.address().to_bytes(),
        every as u64 * SLOTS_PER_SECOND,
        ticks,
        crank::ScheduledIx {
            program_id: program_id.to_bytes(),
            metas: &metas,
            data: &[crate::opcode::TICK, QUIET],
        },
        &[Signer::from(&signer_seeds)],
    )?;
    circle.crank_nonce = nonce;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{boxed::Box, vec::Vec};

    const USD: i64 = 1_000_000_000_000; // 1 USDC per unit
    const DUE: u64 = 100_000_000; // 100 USDC

    /// An active circle of `n` seats in seat order, 100 units a round, each
    /// seat funded with `balance` of token 0.
    fn circle(n: u8, balance: u64) -> Box<Circle> {
        let mut circle = zeroed::<Circle>();
        circle.status = STATUS_ACTIVE;
        circle.phase = PHASE_SETTLED;
        circle.mode = MODE_AUCTION;
        circle.seats = n;
        circle.seats_max = n;
        circle.rounds = n;
        circle.round = 1;
        circle.contribution_units = 100_000_000;
        circle.max_discount_bps = 3_000;
        circle.late_bps = 500;
        circle.holdback_bps = 2_000;
        circle.holdback_new_bps = 5_000;
        circle.alt_index = NO_ALT;
        circle.period = 600;
        circle.window = 400;
        circle.on_time = 100;
        circle.start_at = 1_000;
        circle.order = [NO_SEAT; MAX_SEATS];
        for i in 0..n as usize {
            circle.order[i] = i as u8;
            circle.seat[i].status = SEAT_ACTIVE;
            circle.seat[i].member = [i as u8 + 1; 32];
            circle.seat[i].tier = TIER_ESTABLISHED;
            circle.seat[i].bal[0] = balance;
            circle.seat[i].credited[0] = balance;
        }
        circle
    }

    fn balanced(circle: &Circle) {
        for k in 0..TOKENS {
            let (held, owed) = ledger(circle, k);
            assert_eq!(held, owed, "token {k} ledger");
        }
    }

    fn bid(book: &mut Book, seat: usize, discount_bps: u64, at: i64) {
        book.entries[seat] = Entry {
            value: discount_bps,
            at,
            commit: [0; 32],
        };
    }

    struct Table {
        circle: Box<Circle>,
        book: Box<Book>,
        live: Box<Live>,
    }

    impl Table {
        fn new(n: u8, balance: u64) -> Self {
            Self {
                circle: circle(n, balance),
                book: zeroed(),
                live: zeroed(),
            }
        }
        fn open(&mut self) {
            open_round(
                &mut self.circle,
                &mut self.book,
                &mut self.live,
                USD,
                0,
                2_000,
            )
            .unwrap();
            balanced(&self.circle);
        }
        fn settle(&mut self) -> Outcome {
            let outcome = settle_round(&mut self.circle, &mut self.book, &mut self.live).unwrap();
            balanced(&self.circle);
            outcome
        }
    }

    #[test]
    fn the_contribution_follows_the_unit_price() {
        // 100 units at 1 USDC, at 0.0118 USDC (a rupee) and at 100,000 (a bitcoin).
        assert_eq!(due_amount(100_000_000, USD), Ok(100_000_000));
        assert_eq!(due_amount(5_000_000_000, 11_800_000_000), Ok(59_000_000));
        assert_eq!(due_amount(1_000, 100_000 * USD), Ok(100_000_000));
        // No price, or a contribution worth less than one atom.
        assert_eq!(due_amount(100_000_000, 0), Err(Error::StaleRef));
        assert_eq!(due_amount(1, 11_800_000_000), Err(Error::InvalidAmount));
        assert_eq!(due_amount(u64::MAX, i64::MAX), Err(Error::InvalidAmount));
    }

    #[test]
    fn the_other_token_rounds_against_the_payer() {
        // 0.02 USDC per token with 6 decimals: 100 USDC is 5,000 tokens.
        let px = 20_000_000_000;
        assert_eq!(alt_amount(DUE, px), Ok(5_000_000_000));
        assert_eq!(alt_worth(5_000_000_000, px), DUE);
        // 3 atoms at a third of an atom each: the payer rounds up, the
        // value of what was paid rounds down.
        let third = 333_333_333_333;
        assert_eq!(alt_amount(1, third), Ok(4));
        assert_eq!(alt_worth(3, third), 0);
        assert_eq!(alt_amount(DUE, 0), Err(Error::AltRefused));
        assert_eq!(alt_amount(u64::MAX, 1), Err(Error::InvalidAmount));
    }

    #[test]
    fn a_pot_is_split_without_losing_an_atom() {
        assert_eq!(
            split(1_000, 1_000, 3),
            Split {
                payout: 900,
                share: 33,
                carry: 1
            }
        );
        // Nobody to share with: the winner takes the lot.
        assert_eq!(
            split(1_000, 3_000, 0),
            Split {
                payout: 1_000,
                share: 0,
                carry: 0
            }
        );
        let mut state = 7u64;
        for _ in 0..2_000 {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1);
            let pot = state >> 20;
            let discount = (state % 4_001) as u16;
            let others = (state % 32) as u32;
            let parts = split(pot, discount, others);
            assert_eq!(
                u128::from(parts.payout)
                    + u128::from(parts.share) * u128::from(others)
                    + u128::from(parts.carry),
                u128::from(pot)
            );
            assert!(parts.carry < u64::from(others.max(1)));
        }
    }

    #[test]
    fn cover_takes_balance_then_stake_then_held_then_guarantee() {
        let mut seat = circle(3, 0).seat[0];
        seat.bal[0] = 30;
        seat.stake = 40;
        seat.held[0] = 20;
        seat.guarantee = 50;
        let covered = cover(&mut seat, 105, 0);
        assert_eq!(
            covered,
            Cover {
                pot: [105, 0],
                short: 0,
                backed: true
            }
        );
        assert_eq!(
            (seat.bal[0], seat.stake, seat.held[0], seat.guarantee),
            (0, 0, 0, 35)
        );

        // The balance alone is enough: nothing behind it is touched.
        let mut seat = circle(3, 0).seat[0];
        seat.bal[0] = 200;
        seat.stake = 40;
        let covered = cover(&mut seat, 105, 0);
        assert_eq!((covered.short, covered.backed), (0, false));
        assert_eq!((seat.bal[0], seat.stake), (95, 40));

        // Short: everything there is goes into the pot.
        let mut seat = circle(3, 0).seat[0];
        seat.stake = 60;
        seat.guarantee = 10;
        let covered = cover(&mut seat, 105, 0);
        assert_eq!(
            covered,
            Cover {
                pot: [70, 0],
                short: 35,
                backed: true
            }
        );
        assert_eq!((seat.stake, seat.guarantee), (0, 0));
    }

    #[test]
    fn cover_uses_the_other_token_at_the_round_price() {
        let px = 20_000_000_000; // 0.02 token 0 per atom
        let mut seat = circle(3, 0).seat[0];
        seat.held[1] = 10_000;
        // 105 atoms of token 0 are 5,250 of the other token.
        let covered = cover(&mut seat, 105, px);
        assert_eq!(covered.pot, [0, 5_250]);
        assert_eq!((covered.short, seat.held[1]), (0, 4_750));
        // Not enough of it: what there is counts at its worth.
        let mut seat = circle(3, 0).seat[0];
        seat.held[1] = 1_000;
        seat.guarantee = 100;
        let covered = cover(&mut seat, 105, px);
        assert_eq!(covered.pot, [85, 1_000]);
        assert_eq!((covered.short, seat.guarantee), (0, 15));
        // Without a price the other token is left alone.
        let mut seat = circle(3, 0).seat[0];
        seat.held[1] = 10_000;
        let covered = cover(&mut seat, 105, 0);
        assert_eq!(
            (covered.pot, covered.short, seat.held[1]),
            ([0, 0], 105, 10_000)
        );
    }

    #[test]
    fn open_round_debits_whoever_can_pay() {
        let mut t = Table::new(4, 250_000_000);
        t.circle.seat[2].bal[0] = 99_999_999; // one atom short
        t.circle.seat[2].credited[0] = 99_999_999;
        t.open();
        assert_eq!((t.live.due, t.live.round), (DUE, 1));
        assert_eq!(t.circle.pot[0], 3 * DUE);
        assert_eq!(
            (t.circle.phase, t.circle.round_open_at),
            (PHASE_OPEN, 2_000)
        );
        for (index, paid) in [(0, true), (1, true), (2, false), (3, true)] {
            let seat = &t.circle.seat[index];
            assert_eq!(seat.paid_round == 1, paid, "seat {index}");
            assert_eq!(seat.on_time, paid as u8);
        }
        assert_eq!(
            t.circle.seat[2].bal[0], 99_999_999,
            "an unpaid seat is not touched"
        );
    }

    #[test]
    fn open_round_takes_the_other_token_when_token_zero_is_short() {
        let px = 20_000_000_000;
        let mut t = Table::new(3, 0);
        t.circle.alt_index = 0;
        for seat in t.circle.seat.iter_mut().take(3) {
            seat.credited[0] = 0;
        }
        t.circle.seat[0].bal[1] = 6_000_000_000;
        t.circle.seat[0].credited[1] = 6_000_000_000;
        t.circle.seat[1].bal[1] = 4_999_999_999; // one atom short
        t.circle.seat[1].credited[1] = 4_999_999_999;
        open_round(&mut t.circle, &mut t.book, &mut t.live, USD, px, 2_000).unwrap();
        balanced(&t.circle);
        assert_eq!(t.circle.pot, [0, 5_000_000_000]);
        assert_eq!(t.circle.seat[0].bal[1], 1_000_000_000);
        assert_eq!(t.circle.seat[1].paid_round, 0);
        assert_eq!(t.live.alt_px, px);
    }

    #[test]
    fn a_price_too_small_to_pay_at_does_not_stop_a_round() {
        // At one part in 1e12 of an atom, 100 USDC has no amount in the
        // other token that fits. The seat simply has not paid.
        let mut t = Table::new(3, 0);
        t.circle.alt_index = 0;
        for seat in t.circle.seat.iter_mut().take(3) {
            seat.credited[0] = 0;
        }
        const HOARD: u64 = 1_000_000_000_000_000_000; // worth 1 USDC at that price
        t.circle.seat[0].bal[1] = HOARD;
        t.circle.seat[0].credited[1] = HOARD;
        assert_eq!(alt_amount(DUE, 1), Err(Error::InvalidAmount));
        open_round(&mut t.circle, &mut t.book, &mut t.live, USD, 1, 2_000).unwrap();
        balanced(&t.circle);
        assert_eq!((t.circle.phase, t.circle.pot), (PHASE_OPEN, [0, 0]));
        assert_eq!(t.circle.seat[0].paid_round, 0);
        // The cover takes the whole balance for what it is worth, which
        // leaves 104 of the 105 owed unpaid.
        let mut seat = t.circle.seat[0];
        assert_eq!(
            cover(&mut seat, 105_000_000, 1),
            Cover {
                pot: [0, HOARD],
                short: 104_000_000,
                backed: true
            }
        );
        // Even the largest balance there can be does not count as paid.
        seat.bal[1] = u64::MAX;
        assert_eq!(
            cover(&mut seat, 105_000_000, 1).short,
            105_000_000 - 18_446_744
        );
        // So the settlement forces the seat instead of failing.
        let outcome = t.settle();
        assert_eq!((outcome.winner, outcome.forced), (0, true));
    }

    #[test]
    fn the_highest_discount_wins_and_the_rest_share_it() {
        let mut t = Table::new(4, 250_000_000);
        t.open();
        bid(&mut t.book, 1, 1_000, 2_010);
        bid(&mut t.book, 2, 2_500, 2_020);
        bid(&mut t.book, 3, 2_500, 2_030); // same discount, later
        t.book.count = 3;
        let outcome = t.settle();
        assert_eq!(
            outcome,
            Outcome {
                winner: 2,
                discount_bps: 2_500,
                forced: false
            }
        );
        // Pot 400: the winner takes 300, the other three 33.333333 each,
        // one atom is carried.
        let seat = t.circle.seat[2];
        // An established member has 20% held back, released over 3 rounds.
        assert_eq!(
            (seat.won, seat.held[0], seat.release[0]),
            (1, 60_000_000, 20_000_000)
        );
        assert_eq!(seat.bal[0], 150_000_000 + 240_000_000);
        for index in [0, 1, 3] {
            assert_eq!(t.circle.seat[index].bal[0], 150_000_000 + 33_333_333);
        }
        assert_eq!((t.circle.pot[0], t.circle.carry[0]), (0, 1));
        assert_eq!((t.circle.round, t.circle.phase), (2, PHASE_SETTLED));
        assert_eq!(
            (t.circle.last_winner, t.circle.last_discount_bps),
            (2, 2_500)
        );
        assert_eq!(t.circle.discounts[0], 2_500);
        // The book and the contribution are gone.
        assert!(t
            .book
            .entries
            .iter()
            .all(|entry| entry.at == 0 && entry.value == 0));
        assert_eq!((t.book.count, t.live.due), (0, 0));
    }

    #[test]
    fn bids_that_do_not_count() {
        let mut t = Table::new(4, 250_000_000);
        t.circle.seat[3].bal[0] = 0;
        t.circle.seat[3].credited[0] = 0;
        t.circle.seat[3].stake = 200_000_000;
        t.circle.seat[3].credited[0] = 200_000_000;
        t.open();
        // Seat 3 did not pay; seat 0 never revealed; seat 1 bid over the cap.
        bid(&mut t.book, 3, 2_900, 2_001);
        t.book.entries[0] = Entry {
            value: 0,
            at: 2_002,
            commit: [9; 32],
        };
        bid(&mut t.book, 1, 3_001, 2_003);
        bid(&mut t.book, 2, 5, 2_004);
        assert_eq!(best_bid(&t.circle, &t.book), Some((2, 5)));
        // A book left over from another round is ignored.
        t.book.round = 0;
        assert_eq!(best_bid(&t.circle, &t.book), None);
    }

    #[test]
    fn with_no_bids_the_draw_decides_at_no_discount() {
        let mut t = Table::new(3, 250_000_000);
        t.circle.order[..3].copy_from_slice(&[2, 0, 1]);
        t.open();
        assert_eq!(
            t.settle(),
            Outcome {
                winner: 2,
                discount_bps: 0,
                forced: false
            }
        );
        // No discount: nothing to share.
        assert_eq!(t.circle.seat[0].bal[0], 150_000_000);
        // Next round the draw moves on.
        t.open();
        assert_eq!(t.settle().winner, 0);
    }

    #[test]
    fn a_lottery_ignores_the_book() {
        let mut t = Table::new(3, 250_000_000);
        t.circle.mode = MODE_LOTTERY;
        t.open();
        bid(&mut t.book, 2, 2_000, 2_001);
        assert_eq!(
            t.settle(),
            Outcome {
                winner: 0,
                discount_bps: 0,
                forced: false
            }
        );
    }

    #[test]
    fn a_new_member_has_more_held_back() {
        let mut t = Table::new(3, 250_000_000);
        t.circle.seat[0].tier = TIER_NEW;
        t.open();
        t.settle();
        // Payout 300 at no discount: half held, released over 2 rounds.
        let seat = t.circle.seat[0];
        assert_eq!((seat.held[0], seat.release[0]), (150_000_000, 75_000_000));
        assert_eq!(seat.bal[0], 150_000_000 + 150_000_000);
    }

    #[test]
    fn held_payout_is_released_as_the_winner_pays_on_time() {
        let mut t = Table::new(3, 250_000_000);
        t.open();
        t.settle(); // seat 0 wins 300, 60 held, 30 a round
        assert_eq!(t.circle.seat[0].held[0], 60_000_000);
        let before = t.circle.seat[0].bal[0];
        t.open();
        let seat = t.circle.seat[0];
        assert_eq!(
            (seat.held[0], seat.bal[0]),
            (30_000_000, before - DUE + 30_000_000)
        );
        t.settle();
        // Round 3: seat 0 has spent its balance elsewhere and pays late,
        // from its stake: no release, the rest waits for the end.
        t.circle.seat[0].withdrawn[0] += t.circle.seat[0].bal[0];
        t.circle.seat[0].bal[0] = 0;
        t.circle.seat[0].stake = 500_000_000;
        t.circle.seat[0].credited[0] += 500_000_000;
        t.open();
        assert_eq!(t.circle.seat[0].paid_round, 2);
        t.settle();
        let seat = t.circle.seat[0];
        assert_eq!(
            (seat.held[0], seat.covered, seat.on_time),
            (30_000_000, 1, 2)
        );
        assert_eq!(seat.stake, 500_000_000 - 105_000_000);
        assert_eq!(t.circle.phase, PHASE_DONE);
    }

    #[test]
    fn a_seat_that_cannot_pay_before_winning_is_forced_to_win() {
        let mut t = Table::new(4, 250_000_000);
        // Seat 1 has nothing, and a stake worth 40.
        t.circle.seat[1].bal[0] = 0;
        t.circle.seat[1].stake = 40_000_000;
        t.circle.seat[1].credited[0] = 40_000_000;
        t.open();
        bid(&mut t.book, 3, 3_000, 2_001); // a real bid loses to the forced win
        let outcome = t.settle();
        assert_eq!(
            outcome,
            Outcome {
                winner: 1,
                discount_bps: 3_000,
                forced: true
            }
        );
        // Pot: three contributions and the seat's stake = 340. At the
        // maximum discount the payout is 238, all of it held, none released.
        let seat = t.circle.seat[1];
        assert_eq!((seat.stake, seat.bal[0]), (0, 0));
        assert_eq!((seat.held[0], seat.release[0]), (238_000_000, 0));
        assert_eq!(
            (seat.won, seat.flags & SEAT_FORCED, seat.status),
            (1, SEAT_FORCED, SEAT_ACTIVE)
        );
        assert_eq!(seat.paid_total, 40_000_000);
        for index in [0, 2, 3] {
            assert_eq!(t.circle.seat[index].bal[0], 150_000_000 + 34_000_000);
        }
        // The held payout pays the next rounds, late fee included.
        t.open();
        assert_eq!(t.circle.seat[1].paid_round, 0);
        t.settle();
        let seat = t.circle.seat[1];
        assert_eq!(
            (seat.held[0], seat.covered, seat.paid_round),
            (133_000_000, 1, 2)
        );
        assert_eq!(seat.bal[0], 0, "round 2 had no discount to share");
    }

    #[test]
    fn only_the_first_unpaid_seat_in_the_draw_is_forced() {
        let mut t = Table::new(4, 250_000_000);
        t.circle.order[..4].copy_from_slice(&[3, 2, 1, 0]);
        for index in [1, 2] {
            t.circle.seat[index].bal[0] = 0;
            t.circle.seat[index].credited[0] = 0;
        }
        t.open();
        let outcome = t.settle();
        assert_eq!((outcome.winner, outcome.forced), (2, true));
        // Seat 1 stays in, unpaid, and is forced next round.
        let seat = t.circle.seat[1];
        assert_eq!(
            (seat.status, seat.won, seat.paid_round),
            (SEAT_ACTIVE, 0, 0)
        );
        t.open();
        let outcome = t.settle();
        assert_eq!((outcome.winner, outcome.forced), (1, true));
    }

    #[test]
    fn a_winner_who_stops_paying_defaults() {
        let mut t = Table::new(3, 350_000_000);
        t.open();
        t.settle(); // seat 0 wins
                    // It takes everything out and never pays again.
        let seat = &mut t.circle.seat[0];
        seat.withdrawn[0] += seat.bal[0];
        seat.bal[0] = 0;
        t.open();
        t.settle();
        // Round 2 took its held payout, 60 of the 105 it owed.
        let seat = t.circle.seat[0];
        assert_eq!(
            (seat.status, seat.held[0], seat.paid_round),
            (SEAT_DEFAULTED, 0, 1)
        );
        assert_eq!(seat.paid_total, 160_000_000);
        // The pot was 45 short of three contributions and a late fee. The
        // defaulter gets no dividend and pays nothing more.
        let seat = t.circle.seat[1];
        assert_eq!(
            (seat.won, seat.bal[0] + seat.held[0]),
            (2, 150_000_000 + 260_000_000)
        );
        t.open();
        assert_eq!(t.circle.pot[0], 2 * DUE);
        let outcome = t.settle();
        assert_eq!((outcome.winner, t.circle.phase), (2, PHASE_DONE));
    }

    #[test]
    fn a_guarantee_keeps_a_winner_from_defaulting() {
        let mut t = Table::new(3, 250_000_000);
        t.circle.seat[0].guarantee = 300_000_000;
        t.circle.guaranteed = 300_000_000;
        t.open();
        t.settle();
        let seat = &mut t.circle.seat[0];
        seat.withdrawn[0] += seat.bal[0];
        seat.bal[0] = 0;
        t.open();
        t.settle();
        // 105 owed: 60 from the held payout, 45 from the guarantor.
        let seat = t.circle.seat[0];
        assert_eq!((seat.status, seat.covered), (SEAT_ACTIVE, 1));
        assert_eq!((seat.held[0], seat.guarantee), (0, 255_000_000));
    }

    #[test]
    fn the_last_round_has_no_discount_and_no_holdback() {
        let mut t = Table::new(3, 350_000_000);
        for _ in 0..2 {
            t.open();
            t.settle();
        }
        t.open();
        bid(&mut t.book, 2, 3_000, 2_001);
        let outcome = t.settle();
        assert_eq!(
            outcome,
            Outcome {
                winner: 2,
                discount_bps: 0,
                forced: false
            }
        );
        let seat = t.circle.seat[2];
        assert_eq!((seat.held[0], seat.release[0]), (0, 0));
        assert_eq!((t.circle.phase, t.circle.round), (PHASE_DONE, 3));
        assert_eq!((t.circle.pot, t.circle.carry), ([0, 0], [0, 0]));
    }

    #[test]
    fn finish_turns_everything_into_withdrawals() {
        let mut t = Table::new(3, 300_000_000);
        for seat in t.circle.seat.iter_mut().take(3) {
            seat.stake = 50_000_000;
            seat.credited[0] += 50_000_000;
        }
        t.circle.seat[1].guarantee = 80_000_000;
        t.circle.guaranteed = 80_000_000;
        for _ in 0..3 {
            t.open();
            t.settle();
        }
        finish_circle(&mut t.circle).unwrap();
        balanced(&t.circle);
        assert_eq!(t.circle.status, STATUS_CLOSED);
        let mut total = 0;
        for seat in t.circle.seat.iter().take(3) {
            assert_eq!((seat.bal, seat.held, seat.stake), ([0, 0], [0, 0], 0));
            total += seat.withdrawn[0];
        }
        // Everything the members put in comes back to them; the unused
        // guarantee stays for the guarantor.
        assert_eq!(total, 3 * 350_000_000);
        assert_eq!(t.circle.seat[1].guarantee, 80_000_000);
    }

    #[test]
    fn a_circle_stalls_a_period_after_its_next_step_and_never_within_a_day() {
        let mut c = circle(4, 0);
        // Round 1 due at 1,000; periods of 600 s, so the day is the wait.
        assert_eq!(stalled_at(&c), 1_000 + MIN_STALL);
        c.period = 40 * 86_400;
        assert_eq!(stalled_at(&c), 1_000 + 40 * 86_400);
        // An open round stalls a period after its window closes.
        c.phase = PHASE_OPEN;
        c.round_open_at = 5_000;
        assert_eq!(stalled_at(&c), 5_000 + 400 + 40 * 86_400);
        // Round 3, not open yet: due two periods after the start.
        c.phase = PHASE_SETTLED;
        c.round = 3;
        assert_eq!(stalled_at(&c), 1_000 + 2 * 40 * 86_400 + 40 * 86_400);
    }

    #[test]
    fn unwinding_gives_the_held_payouts_and_the_pot_to_the_seats_that_have_not_won() {
        // Four seats of 500 and a stake of 50. Round 1: seat 0 wins 400 at
        // no discount, a new wallet, so half is held.
        let mut t = Table::new(4, 500_000_000);
        for seat in t.circle.seat.iter_mut().take(4) {
            seat.tier = TIER_NEW;
            seat.stake = 50_000_000;
            seat.credited[0] += 50_000_000;
        }
        t.circle.seat[2].guarantee = 30_000_000;
        t.circle.guaranteed = 30_000_000;
        t.open();
        t.settle();
        assert_eq!(t.circle.seat[0].held[0], 200_000_000);
        // Round 2 opens and everyone pays: 400 in the pot. Then it stalls.
        t.open();
        assert_eq!(t.circle.pot[0], 400_000_000);
        unwind_circle(&mut t.circle).unwrap();
        balanced(&t.circle);
        assert_eq!(t.circle.status, STATUS_CLOSED);
        assert!(t.circle.unwound());
        // Round 2's on-time payment released seat 0 its first slice, 200 / 3,
        // so it still holds 133.333334. The pool is that and the pot, 400:
        // 533.333334 for the three seats that have not won, 177.777778 each.
        let withdrawn: Vec<u64> = t.circle.seat[..4].iter().map(|s| s.withdrawn[0]).collect();
        // Seat 0: 500 - 100 - 100 + 200 free + 66.666666 released + its
        // stake. Seats 1 to 3: 500 - 100 - 100 + 177.777778 + their stake.
        assert_eq!(
            withdrawn,
            [616_666_666, 527_777_778, 527_777_778, 527_777_778]
        );
        assert_eq!(withdrawn.iter().sum::<u64>(), 4 * 550_000_000, "every atom");
        assert!(t.circle.seat[..4]
            .iter()
            .all(|s| (s.bal, s.held, s.release, s.stake) == ([0; 2], [0; 2], [0; 2], 0)));
        assert_eq!((t.circle.pot, t.circle.carry), ([0; 2], [0; 2]));
        // The guarantee is the guarantor's again.
        assert_eq!(t.circle.seat[2].guarantee, 30_000_000);
    }

    #[test]
    fn what_does_not_divide_goes_to_the_first_waiting_seat_in_drawn_order() {
        let mut t = Table::new(4, 500_000_000);
        t.circle.order[..4].copy_from_slice(&[2, 0, 3, 1]);
        t.open();
        // Seat 2 bids 1 bps: a dividend of 40,000 for three seats, 13,333
        // each and one atom carried to the next pot.
        bid(&mut t.book, 2, 1, 2_000);
        t.settle();
        assert_eq!(t.circle.last_winner, 2);
        assert_eq!(t.circle.carry[0], 1);
        // Established: 20% of 399.96 held.
        assert_eq!(t.circle.seat[2].held[0], 79_992_000);
        let before: Vec<u64> = t.circle.seat[..4].iter().map(|s| s.bal[0]).collect();
        unwind_circle(&mut t.circle).unwrap();
        balanced(&t.circle);
        // 79.992 and the carried atom among seats 0, 1 and 3: 26.664 each,
        // and the atom over to seat 0, first of them in the draw.
        let got: Vec<u64> = (0..4)
            .map(|i| t.circle.seat[i].withdrawn[0] - before[i])
            .collect();
        assert_eq!(got, [26_664_001, 26_664_000, 0, 26_664_000]);
        let total: u64 = t.circle.seat[..4].iter().map(|s| s.withdrawn[0]).sum();
        assert_eq!(total, 4 * 500_000_000, "every atom");
    }

    #[test]
    fn a_seat_that_did_not_pay_the_open_round_takes_none_of_what_the_others_paid_into_it() {
        // Round 1: seat 0 wins 400, 80 held, 26.666666 released a round.
        let mut t = Table::new(4, 500_000_000);
        t.open();
        t.settle();
        // Seat 1 takes its balance out and does not pay round 2; seats 0, 2
        // and 3 do. Then the round stalls.
        let seat = &mut t.circle.seat[1];
        seat.withdrawn[0] += core::mem::take(&mut seat.bal[0]);
        t.open();
        assert_eq!(t.circle.seat[1].paid_round, 1);
        // What each seat had before: its balance and what it took out.
        let before: Vec<u64> = t.circle.seat[..4]
            .iter()
            .map(|s| s.bal[0] + s.withdrawn[0])
            .collect();
        unwind_circle(&mut t.circle).unwrap();
        balanced(&t.circle);
        // The pool, 300 of round-2 dues and seat 0's 53.333334 still held,
        // goes as each seat that has not won paid in: seat 1 paid 100, seats
        // 2 and 3 200 each, so each loses the same part of what it paid.
        // With equal shares seat 1 took 117.777778, a third of what the
        // others paid in round 2, and ended above them.
        let got: Vec<u64> = (1..4)
            .map(|i| t.circle.seat[i].withdrawn[0] - before[i])
            .collect();
        assert_eq!(got.iter().sum::<u64>(), 300_000_000 + 53_333_334);
        assert_eq!(got, [70_666_668, 141_333_333, 141_333_333]);
    }

    #[test]
    fn a_forced_winner_forfeits_what_was_held_for_its_rounds() {
        let mut t = Table::new(3, 0);
        // Seats 1 and 2 pay; seat 0 has nothing and is forced to win.
        t.circle.seat[1].bal[0] = 300_000_000;
        t.circle.seat[2].bal[0] = 300_000_000;
        t.circle.seat[1].credited[0] = 300_000_000;
        t.circle.seat[2].credited[0] = 300_000_000;
        t.open();
        let outcome = t.settle();
        assert!(outcome.forced && outcome.winner == 0);
        let held = t.circle.seat[0].held[0];
        assert!(held > 0);
        unwind_circle(&mut t.circle).unwrap();
        balanced(&t.circle);
        assert_eq!(t.circle.seat[0].withdrawn[0], t.circle.seat[0].bal[0]);
        assert_eq!(
            t.circle.seat[0].withdrawn[0], 0,
            "nothing of its held payout"
        );
        let total: u64 = t.circle.seat[..3].iter().map(|s| s.withdrawn[0]).sum();
        assert_eq!(total, 600_000_000);
    }

    #[test]
    fn every_seat_wins_once_whatever_happens() {
        // A circle where seats run dry at different times.
        let mut state = 99u64;
        let mut next = move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state
        };
        for _ in 0..200 {
            let n = 3 + (next() % 10) as u8;
            let mut t = Table::new(n, 0);
            t.circle.mode = (next() % 2) as u8;
            for seat in t.circle.seat.iter_mut().take(n as usize) {
                seat.bal[0] = next() % (u64::from(n) * 2 * DUE);
                seat.stake = next() % (2 * DUE);
                seat.credited[0] = seat.bal[0] + seat.stake;
                seat.tier = (next() % 2) as u8;
            }
            for round in 1..=n {
                t.open();
                for index in 0..n as usize {
                    if next() % 3 == 0 {
                        bid(
                            &mut t.book,
                            index,
                            next() % 3_001,
                            2_000 + (next() % 50) as i64,
                        );
                    }
                }
                let outcome = t.settle();
                assert_eq!(t.circle.seat[outcome.winner as usize].won, round);
            }
            assert_eq!(t.circle.phase, PHASE_DONE);
            let mut won: std::vec::Vec<u8> =
                t.circle.seat[..n as usize].iter().map(|s| s.won).collect();
            won.sort();
            assert_eq!(won, (1..=n).collect::<std::vec::Vec<u8>>());
            // Only a seat that had already won can default.
            assert!(t
                .circle
                .seat
                .iter()
                .all(|s| s.status != SEAT_DEFAULTED || s.won != 0));
            finish_circle(&mut t.circle).unwrap();
            balanced(&t.circle);
        }
    }
}
