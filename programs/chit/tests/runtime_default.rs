#![cfg(feature = "runtime-tests")]
//! Members who do not pay, in local mode: the cover from stake, held payout
//! and guarantee; the forced win; the default; and what the repayment
//! record says afterwards. Every amount is worked out by hand from the
//! rules in `round.rs`.

mod common;
use common::*;

fn keys(members: &[Keypair]) -> Vec<Address> {
    members.iter().map(|m| m.pubkey()).collect()
}

/// An active circle in seat order where only `funded` seats hold 500 USDC.
fn circle_with(world: &mut World, t: &Terms, funded: &[usize]) -> (Address, Vec<Keypair>) {
    let (c, members) = world.active(t, 2_000 * ONE);
    for &index in funded {
        world.fund(&c, &members[index..=index], 500 * ONE);
    }
    (c, members)
}

/// Finishes the circle, pays every wallet and returns what each received
/// in that payout.
fn finish_and_pay(world: &mut World, c: &Address, wallets: &[Address]) -> Vec<u64> {
    world.finish(c).expect("finish");
    wallets
        .iter()
        .map(|wallet| {
            let before = world.balance(c, wallet, 0);
            world.pay(c, wallet, 0).expect("pay");
            world.balance(c, wallet, 0) - before
        })
        .collect()
}

#[test]
fn a_seat_that_cannot_pay_before_winning_is_forced_to_win() {
    let mut world = World::local();
    // A small maximum discount and no late fee, so the held payout lasts.
    let t = Terms {
        max_discount_bps: 500,
        late_bps: 0,
        ..terms(1, world.now())
    };
    let (c, members) = circle_with(&mut world, &t, &[0, 2, 3]);
    let m = keys(&members);

    // Round 1: seat 1 has only its stake. A real bid loses to the forced win.
    world.round(&c, &[(&members[3], 500)]);
    let circle = world.circle(&c);
    assert_eq!(
        (circle.last_winner, circle.last_discount_bps, circle.carry),
        (1, 500, [1, 0])
    );
    let forced = world.seat(&c, &m[1]);
    // Pot: three contributions and its stake, 350. At 5% the payout is
    // 332.5, all of it held and none released.
    assert_eq!(
        (
            forced.stake,
            forced.bal[0],
            forced.held[0],
            forced.release[0]
        ),
        (0, 0, 332_500_000, 0)
    );
    assert_eq!(
        (forced.won, forced.flags & SEAT_FORCED, forced.status),
        (1, SEAT_FORCED, SEAT_ACTIVE)
    );
    assert_eq!(
        (forced.paid_round, forced.paid_total, forced.covered),
        (0, 50 * ONE, 0)
    );
    for index in [0, 2, 3] {
        let seat = world.seat(&c, &m[index]);
        assert_eq!((seat.bal[0], seat.won), (405_833_333, 0));
    }
    world.assert_solvent(&c, &m);

    // Rounds 2 to 4: the held payout pays the contributions.
    for (round, held) in [(2, 232_500_000), (3, 132_500_000), (4, 32_500_000)] {
        world.round(&c, &[]);
        let seat = world.seat(&c, &m[1]);
        assert_eq!(
            (seat.paid_round, seat.held[0], seat.covered, seat.status),
            (round, held, round - 1, SEAT_ACTIVE)
        );
        world.assert_solvent(&c, &m);
    }
    assert_eq!(world.circle(&c).phase, PHASE_DONE);
    let seat = world.seat(&c, &m[1]);
    assert_eq!(
        (seat.on_time, seat.late, seat.paid_total),
        (0, 0, 350 * ONE)
    );

    // What is left of the payout comes back at the end. Nobody lost money.
    let paid = finish_and_pay(&mut world, &c, &m);
    assert_eq!(paid, [555_833_334, 32_500_000, 555_833_333, 555_833_333]);
    assert_eq!(world.vault_balance(&c, 0), 0);
    world.assert_solvent(&c, &m);

    world.record_seat(&c, 1).unwrap();
    let state = world.record(&m[1]);
    assert_eq!(
        (state.circles_done, state.covered, state.defaults),
        (1, 3, 0)
    );
    assert_eq!((state.rounds_on_time, state.rounds_late), (0, 0));
}

#[test]
fn a_forced_winner_whose_payout_runs_out_defaults() {
    let mut world = World::local();
    // The default terms: 30% maximum discount, 5% late fee.
    let t = terms(1, world.now());
    let (c, members) = circle_with(&mut world, &t, &[0, 2, 3]);
    let m = keys(&members);

    world.round(&c, &[]);
    let forced = world.seat(&c, &m[1]);
    // 350 at the maximum discount: 245 held.
    assert_eq!((forced.won, forced.held[0]), (1, 245 * ONE));
    assert_eq!(world.seat(&c, &m[0]).bal[0], 435 * ONE);
    world.round(&c, &[]);
    assert_eq!(world.seat(&c, &m[1]).held[0], 140 * ONE);
    world.round(&c, &[]);
    assert_eq!(world.seat(&c, &m[1]).held[0], 35 * ONE);
    world.assert_solvent(&c, &m);

    // Round 4 needs 105 and 35 are left: a seat that has won defaults.
    world.round(&c, &[]);
    let seat = world.seat(&c, &m[1]);
    assert_eq!(
        (seat.status, seat.held[0], seat.covered, seat.paid_round),
        (SEAT_DEFAULTED, 0, 2, 3)
    );
    assert_eq!(seat.paid_total, 295 * ONE);
    // The last pot was 70 short, and the last winner carries it.
    let last = world.seat(&c, &m[3]);
    assert_eq!((last.won, last.bal[0]), (4, 135 * ONE + 335 * ONE));
    world.assert_solvent(&c, &m);

    let paid = finish_and_pay(&mut world, &c, &m);
    assert_eq!(paid, [590 * ONE, 0, 590 * ONE, 520 * ONE]);
    assert_eq!(world.vault_balance(&c, 0), 0);

    world.record_seat(&c, 1).unwrap();
    let state = world.record(&m[1]);
    assert_eq!(
        (state.circles_done, state.covered, state.defaults),
        (0, 2, 1)
    );
    // The default follows the wallet into the next circle.
    let organiser = world.member(0);
    world
        .create_circle(&organiser, &terms(2, world.now()), USDC)
        .unwrap();
    let next = circle_pda(&organiser.pubkey(), 2);
    assert_err(world.join(&members[1], &next), Error::HasDefault);
    // Whoever paid every round is welcome, as an established member.
    world.record_seat(&c, 0).unwrap();
    world.join(&members[0], &next).unwrap();
    assert_eq!(world.seat(&next, &m[0]).tier, TIER_ESTABLISHED);
}

#[test]
fn the_stake_covers_contributions_before_anything_else() {
    let mut world = World::local();
    let t = Terms {
        stake: 250 * ONE,
        ..terms(1, world.now())
    };
    let (c, members) = circle_with(&mut world, &t, &[0, 1, 3]);
    let m = keys(&members);

    // Two rounds at 105 each come out of the stake of seat 2.
    for (round, stake) in [(1, 145 * ONE), (2, 40 * ONE)] {
        world.round(&c, &[]);
        let seat = world.seat(&c, &m[2]);
        assert_eq!(
            (seat.stake, seat.paid_round, seat.covered, seat.late),
            (stake, round, round, 0)
        );
        assert_eq!((seat.won, seat.status), (0, SEAT_ACTIVE));
        assert_eq!(world.circle(&c).last_winner, round - 1);
    }
    // Round 3: 40 are left. Not enough, not yet won: forced to win.
    world.round(&c, &[]);
    let seat = world.seat(&c, &m[2]);
    assert_eq!(world.circle(&c).last_winner, 2);
    // Pot 300 + 40; 30% off: 238 held.
    assert_eq!(
        (seat.stake, seat.won, seat.held[0], seat.covered),
        (0, 3, 238 * ONE, 2)
    );
    assert_eq!(seat.flags & SEAT_FORCED, SEAT_FORCED);
    // Round 4 comes out of the held payout.
    world.round(&c, &[]);
    let seat = world.seat(&c, &m[2]);
    assert_eq!(
        (seat.held[0], seat.covered, seat.paid_total),
        (133 * ONE, 3, 355 * ONE)
    );
    world.assert_solvent(&c, &m);
    let paid = finish_and_pay(&mut world, &c, &m);
    assert_eq!(paid[2], 133 * ONE);
    assert_eq!(paid.iter().sum::<u64>(), 3 * 750 * ONE + 250 * ONE);
}

#[test]
fn a_balance_that_arrives_late_pays_with_the_fee() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = circle_with(&mut world, &t, &[0, 1, 3]);
    let m = keys(&members);
    world.open(&c);
    // Seat 2 funds itself after the round opened and does nothing more.
    world.fund(&c, &members[2..3], 500 * ONE);
    world.settle(&c);
    let seat = world.seat(&c, &m[2]);
    assert_eq!(
        (seat.bal[0], seat.stake, seat.paid_round),
        (395 * ONE, STAKE, 1)
    );
    assert_eq!((seat.late, seat.covered, seat.on_time), (1, 0, 0));
    assert_eq!(seat.paid_total, 105 * ONE);
    // The fee went into the pot.
    let winner = world.seat(&c, &m[0]);
    assert_eq!(winner.bal[0] + winner.held[0], 400 * ONE + 405 * ONE);
    world.assert_solvent(&c, &m);
}

/// Seat 0 wins round 1, takes everything it can out and never pays again.
fn winner_walks_away(world: &mut World, c: &Address, members: &[Keypair]) {
    world.round(c, &[]);
    let winner = world.seat(c, &members[0].pubkey());
    // 400 won, half held, a third of that released each round it pays.
    assert_eq!(
        (winner.won, winner.bal[0], winner.held[0], winner.release[0]),
        (1, 600 * ONE, 200 * ONE, 66_666_666)
    );
    world.withdraw(&members[0], c, 0, 600 * ONE).unwrap();
    world.pay(c, &members[0].pubkey(), 0).unwrap();
}

#[test]
fn a_winner_who_stops_paying_defaults() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = circle_with(&mut world, &t, &[0, 1, 2, 3]);
    let m = keys(&members);
    winner_walks_away(&mut world, &c, &members);

    // Round 2: its stake and 55 of the held payout. Round 3: 105 more.
    world.round(&c, &[]);
    let seat = world.seat(&c, &m[0]);
    assert_eq!(
        (seat.stake, seat.held[0], seat.covered, seat.status),
        (0, 145 * ONE, 1, SEAT_ACTIVE)
    );
    world.round(&c, &[]);
    let seat = world.seat(&c, &m[0]);
    assert_eq!((seat.held[0], seat.covered), (40 * ONE, 2));
    world.assert_solvent(&c, &m);

    // Round 4: 40 left of 105.
    world.round(&c, &[]);
    let seat = world.seat(&c, &m[0]);
    assert_eq!(
        (seat.status, seat.held[0], seat.covered, seat.paid_round),
        (SEAT_DEFAULTED, 0, 2, 3)
    );
    assert_eq!(seat.paid_total, 350 * ONE);
    assert_eq!(world.circle(&c).phase, PHASE_DONE);
    world.assert_solvent(&c, &m);

    // It kept 50 more than it put in; the last winner is 60 short, and
    // the two late fees went to the winners of rounds 2 and 3.
    let paid = finish_and_pay(&mut world, &c, &m);
    assert_eq!(paid, [0, 555 * ONE, 555 * ONE, 490 * ONE]);
    assert_eq!(world.receipt(&c, &m[0]).paid[0], 600 * ONE);
    assert_eq!(world.vault_balance(&c, 0), 0);

    world.record_seat(&c, 0).unwrap();
    let state = world.record(&m[0]);
    assert_eq!(
        (
            state.circles_done,
            state.rounds_on_time,
            state.covered,
            state.defaults
        ),
        (0, 1, 2, 1)
    );
}

#[test]
fn a_defaulted_seat_is_out_of_the_circle() {
    let mut world = World::local();
    // Six seats, so rounds are left after the default.
    let t = Terms {
        seats_max: 6,
        ..terms(1, world.now())
    };
    let (c, members) = circle_with(&mut world, &t, &[0, 1, 2, 3, 4, 5]);
    let m = keys(&members);
    world.round(&c, &[]);
    // Pot 600: 300 held, and 700 free that it takes out.
    world.withdraw(&members[0], &c, 0, 700 * ONE).unwrap();
    // Stake and held payout, 350 together, cover three rounds at 105; the
    // fourth finds 35.
    for _ in 0..3 {
        world.round(&c, &[]);
        assert_eq!(world.seat(&c, &m[0]).status, SEAT_ACTIVE);
    }
    world.round(&c, &[(&members[5], 1_000)]);
    let seat = world.seat(&c, &m[0]);
    assert_eq!(
        (seat.status, seat.held[0], seat.stake),
        (SEAT_DEFAULTED, 0, 0)
    );
    world.assert_solvent(&c, &m);

    // Round 6: it is not charged, gets no share and cannot act.
    let before = world.seat(&c, &m[0]);
    world.open(&c);
    assert_err(world.pay_due(&members[0], &c, 0), Error::NotEligible);
    assert_err(world.commit_bid(&members[0], &c, 0), Error::NotEligible);
    world.settle(&c);
    let after = world.seat(&c, &m[0]);
    assert_eq!(
        (after.bal, after.paid_round, after.paid_total),
        (before.bal, before.paid_round, before.paid_total)
    );
    assert_eq!(world.circle(&c).phase, PHASE_DONE);
    // A late deposit is its own money: it comes back at the end.
    world.deposit(&members[0], &c, 0, 20 * ONE).unwrap();
    world.credit(&c, &m[0]).unwrap();
    world.assert_solvent(&c, &m);
    let paid = finish_and_pay(&mut world, &c, &m);
    assert_eq!(paid[0], 700 * ONE + 20 * ONE);
    assert_eq!(world.vault_balance(&c, 0), 0);
}

#[test]
fn a_guarantor_covers_what_the_member_does_not() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.forming(&t, USDC, 2_000 * ONE);
    let guarantor = world.wallet(1_000 * ONE);
    let g = guarantor.pubkey();
    world.guarantee(&guarantor, &c, 0, 200 * ONE).unwrap();
    world.start(&c, [0; 32]).unwrap();
    world.in_seat_order(&c);
    world.activate(&c).unwrap();
    world.seal(&c).unwrap();
    world.fund(&c, &members, 500 * ONE);
    let m = keys(&members);
    let mut everyone = m.clone();
    everyone.push(g);

    winner_walks_away(&mut world, &c, &members);
    world.round(&c, &[]);
    world.round(&c, &[]);
    // So far its own stake and held payout paid; the guarantee is whole.
    let seat = world.seat(&c, &m[0]);
    assert_eq!((seat.held[0], seat.guarantee), (40 * ONE, 200 * ONE));
    // Locked while the circle runs.
    world.pay(&c, &g, 0).unwrap();
    assert_eq!(world.receipt(&c, &g).paid, [0, 0]);

    // Round 4: 40 from the held payout, 65 from the guarantor.
    world.round(&c, &[]);
    let seat = world.seat(&c, &m[0]);
    assert_eq!(
        (seat.status, seat.held[0], seat.guarantee, seat.covered),
        (SEAT_ACTIVE, 0, 135 * ONE, 3)
    );
    assert_eq!(world.circle(&c).guaranteed, 200 * ONE);
    world.assert_solvent(&c, &everyone);

    // Nobody is short; the guarantor gets back what was not used.
    let paid = finish_and_pay(&mut world, &c, &everyone);
    assert_eq!(paid, [0, 555 * ONE, 555 * ONE, 555 * ONE, 135 * ONE]);
    assert_eq!(world.balance(&c, &g, 0), 1_000 * ONE - 65 * ONE);
    assert_eq!(world.vault_balance(&c, 0), 0);
    world.assert_solvent(&c, &everyone);
    world.close_receipt(&guarantor, &c).unwrap();

    world.record_seat(&c, 0).unwrap();
    let state = world.record(&m[0]);
    assert_eq!(
        (state.circles_done, state.covered, state.defaults),
        (1, 3, 0)
    );
}

#[test]
fn only_the_first_unpaid_seat_in_the_draw_is_forced() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = circle_with(&mut world, &t, &[0, 3]);
    let m = keys(&members);

    // Round 1: seats 1 and 2 both put their stake in and fall short.
    world.round(&c, &[]);
    let circle = world.circle(&c);
    assert_eq!((circle.last_winner, circle.last_discount_bps), (1, 3_000));
    let first = world.seat(&c, &m[1]);
    // Pot 200 + 50 + 50; 30% off: 210 held, 30 to each of the others.
    assert_eq!((first.won, first.held[0], first.stake), (1, 210 * ONE, 0));
    let second = world.seat(&c, &m[2]);
    assert_eq!(
        (second.status, second.won, second.paid_round, second.stake),
        (SEAT_ACTIVE, 0, 0, 0)
    );
    assert_eq!((second.bal[0], second.paid_total), (30 * ONE, 50 * ONE));
    world.assert_solvent(&c, &m);

    // Round 2: seat 1 is covered by its held payout; seat 2 is forced.
    world.round(&c, &[]);
    let circle = world.circle(&c);
    assert_eq!((circle.last_winner, circle.last_discount_bps), (2, 3_000));
    assert_eq!(world.seat(&c, &m[1]).held[0], 105 * ONE);
    let second = world.seat(&c, &m[2]);
    // Pot 200 + 105 + its 30; 30% off.
    assert_eq!(
        (second.won, second.bal[0], second.held[0]),
        (2, 0, 234_500_000)
    );
    assert_eq!(second.flags & SEAT_FORCED, SEAT_FORCED);
    world.assert_solvent(&c, &m);
}

#[test]
fn a_seat_is_recorded_once_after_the_circle_closes() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = circle_with(&mut world, &t, &[0, 1, 2, 3]);
    let m = keys(&members);
    world.round(&c, &[]);
    assert_err(world.record_seat(&c, 0), Error::NotClosed);
    // Seat 2 pays round 2 by hand, late.
    world.withdraw(&members[2], &c, 0, 400 * ONE).unwrap();
    world.open(&c);
    let late = world.circle(&c).round_open_at + 101;
    world.env.set_time(late);
    world.deposit(&members[2], &c, 0, 400 * ONE).unwrap();
    world.pay_due(&members[2], &c, 0).unwrap();
    world.settle(&c);
    world.round(&c, &[]);
    world.round(&c, &[]);
    world.finish(&c).unwrap();

    // A vacant seat, a seat that does not exist, another wallet's record.
    for seat in [4, 32, 200] {
        let accounts = vec![w(c), w(record(&m[0]))];
        assert_err(
            world
                .env
                .send_payer(world.env.ix(vec![RECORD, seat], accounts)),
            Error::NotEligible,
        );
    }
    let accounts = vec![w(c), w(record(&m[1]))];
    assert_err(
        world
            .env
            .send_payer(world.env.ix(vec![RECORD, 0], accounts)),
        KitError::InvalidAccount,
    );

    world.record_seat(&c, 2).unwrap();
    let state = world.record(&m[2]);
    assert_eq!(
        (
            state.circles_done,
            state.rounds_on_time,
            state.rounds_late,
            state.covered,
            state.defaults
        ),
        (1, 3, 1, 0, 0)
    );
    assert_eq!(state.sgt_mint, [0x51; 32], "the attestation is untouched");
    assert_ne!(world.seat(&c, &m[2]).flags & SEAT_RECORDED, 0);
    assert_err(world.record_seat(&c, 2), Error::NothingOwed);
    assert_eq!(world.record(&m[2]).circles_done, 1);
    // Anyone records anyone; each seat once.
    world.record_seat(&c, 0).unwrap();
    assert_eq!(world.record(&m[0]).rounds_on_time, 4);
}

#[test]
fn a_practice_circle_writes_no_record() {
    let mut world = World::local();
    let t = Terms {
        seats_max: 3,
        period: 60,
        window: 40,
        on_time: 20,
        ..terms(1, world.now())
    };
    let (c, members) = world.forming(&t, PRACTICE, 2_000 * ONE);
    world.start(&c, [0; 32]).unwrap();
    world.activate(&c).unwrap();
    world.seal(&c).unwrap();
    world.fund(&c, &members, 400 * ONE);
    for _ in 0..3 {
        world.round(&c, &[]);
    }
    world.finish(&c).unwrap();
    assert_err(world.record_seat(&c, 0), Error::NotEligible);
    assert_eq!(world.record(&members[0].pubkey()).circles_done, 0);
    // It closes without records, once everyone is paid.
    for member in &members {
        world.pay(&c, &member.pubkey(), 0).unwrap();
    }
    assert_eq!(world.env.token_balance(&vault(&c, &PRACTICE)), 0);
    let live = world.live_of(&c);
    world.close_circle_as(&members[0], &c).unwrap();
    assert!(!world.env.exists(&c) && !world.env.exists(&live));
}

/// Receipts outlive their circle: a guarantor whose guarantee was partly
/// used keeps a receipt saying it put in more than it was paid back. Were
/// the organiser able to open a new circle at the same address (the same
/// id), `pay` would honour that receipt again, out of the new members'
/// stakes in the new vault.
#[test]
fn a_closed_circle_cannot_come_back_to_pay_its_old_receipts() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.forming(&t, USDC, 2_000 * ONE);
    let organiser = members[0].insecure_clone();
    let guarantor = world.wallet(1_000 * ONE);
    let g = guarantor.pubkey();
    world.guarantee(&guarantor, &c, 0, 200 * ONE).unwrap();
    world.start(&c, [0; 32]).unwrap();
    world.in_seat_order(&c);
    world.activate(&c).unwrap();
    world.seal(&c).unwrap();
    world.fund(&c, &members, 500 * ONE);
    let mut everyone = keys(&members);
    everyone.push(g);
    winner_walks_away(&mut world, &c, &members);
    for _ in 0..3 {
        world.round(&c, &[]);
    }
    finish_and_pay(&mut world, &c, &everyone);
    // 65 of its 200 covered seat 0; it was paid back the 135 left.
    let old = world.receipt(&c, &g);
    assert_eq!((old.deposited[0], old.paid[0]), (200 * ONE, 135 * ONE));
    for seat in 0..4 {
        world.record_seat(&c, seat).unwrap();
    }
    world.close_circle_as(&organiser, &c).unwrap();
    assert!(!world.env.exists(&c));

    // The guarantor keeps its receipt; the organiser opens a circle with
    // the same id, which would have the same address and the same vault.
    let again = world.create_circle(&organiser, &terms(1, world.now()), USDC);
    if again.is_ok() {
        for _ in 0..2 {
            let newcomer = world.member(1_000 * ONE);
            world.join(&newcomer, &c).unwrap();
        }
        assert_eq!(world.vault_balance(&c, 0), 2 * STAKE);
        let before = world.balance(&c, &g, 0);
        world.pay(&c, &g, 0).unwrap();
        assert_eq!(
            world.balance(&c, &g, 0) - before,
            0,
            "the old guarantor was paid out of the new members' stakes"
        );
    }
    assert_err(again, KitError::AlreadyInitialized);
    // The old receipt still closes, to its own wallet.
    world.close_receipt(&guarantor, &c).unwrap();
    assert!(!world.env.exists(&receipt(&c, &g)));
}

/// A circle that can never go on (here: no reference value comes, so no
/// round opens) must not keep anyone's money. Once its next step is a
/// period late, and at least a day, anyone's `finish` unwinds it: the
/// winner's held payout and the pot go to the seats that have not won,
/// everything else comes back to whoever put it in, to the atom.
#[test]
fn a_stalled_circle_unwinds_and_nothing_stays_locked() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.forming(&t, USDC, 2_000 * ONE);
    let guarantor = world.wallet(100 * ONE);
    world.guarantee(&guarantor, &c, 3, 40 * ONE).unwrap();
    world.start(&c, [0; 32]).unwrap();
    world.in_seat_order(&c);
    world.activate(&c).unwrap();
    world.seal(&c).unwrap();
    world.fund(&c, &members, 500 * ONE);
    let m = keys(&members);
    // Round 1: nobody bids, seat 0 wins 400; a wallet with no finished
    // circle has half of it held, a third of that released each round it
    // pays on time.
    world.round(&c, &[]);
    assert_eq!(world.seat(&c, &m[0]).held[0], 200 * ONE);

    // Round 2 is due, but no value is posted any more.
    let stall = stalled_at(&world.circle(&c));
    assert_eq!(stall, opens_at(&world.circle(&c)) + MIN_STALL);
    world.env.set_time(stall - 1);
    assert_err(world.tick(&c), Error::StaleRef);
    assert_err(world.finish(&c), Error::TooEarly);
    world.env.set_time(stall);
    let stranger = world.env.funded(Keypair::new());
    let ix = world.finish_ix(&c);
    world.env.send(ix, &[&stranger]).expect("anyone unwinds it");
    let circle = world.circle(&c);
    assert_eq!(circle.status, STATUS_CLOSED);
    assert!(circle.unwound());
    let everyone: Vec<Address> = m.iter().copied().chain([guarantor.pubkey()]).collect();
    world.assert_solvent(&c, &everyone);

    // Seat 0: 500 - 100 + 200 free, its stake; the 200 held goes to the
    // three others, 66.666666 each and the 2 atoms left to seat 1, the
    // first of them in the draw.
    let paid: Vec<u64> = m
        .iter()
        .map(|wallet| {
            let before = world.balance(&c, wallet, 0);
            world.pay(&c, wallet, 0).expect("pay");
            world.balance(&c, wallet, 0) - before
        })
        .collect();
    assert_eq!(
        paid,
        [
            600 * ONE + STAKE,
            400 * ONE + 66_666_668 + STAKE,
            400 * ONE + 66_666_666 + STAKE,
            400 * ONE + 66_666_666 + STAKE,
        ]
    );
    // The guarantee was never used: all of it back.
    let g = guarantor.pubkey();
    let before = world.balance(&c, &g, 0);
    world.pay(&c, &g, 0).unwrap();
    assert_eq!(world.balance(&c, &g, 0) - before, 40 * ONE);
    assert_eq!(world.vault_balance(&c, 0), 0, "the vault is empty");
    assert_eq!(
        paid.iter().sum::<u64>(),
        4 * (500 * ONE + STAKE),
        "every atom the members put in"
    );

    // Recorded as rounds, not as a finished circle; then it closes.
    for seat in 0..4 {
        world.record_seat(&c, seat).unwrap();
    }
    let record = world.record(&m[1]);
    assert_eq!((record.circles_done, record.rounds_on_time), (0, 1));
    world.close_receipt(&guarantor, &c).unwrap();
    world.close_circle_as(&members[0], &c).unwrap();
    assert!(!world.env.exists(&c));
}

/// A round that stays open and cannot settle: its pot, the dues every seat
/// paid this round, goes to the seats that have not won.
#[test]
fn an_open_round_that_stalls_gives_its_pot_to_the_seats_that_have_not_won() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = circle_with(&mut world, &t, &[0, 1, 2, 3]);
    let m = keys(&members);
    world.round(&c, &[]);
    world.open(&c);
    assert_eq!(world.circle(&c).pot[0], 4 * DUE);
    let stall = stalled_at(&world.circle(&c));
    assert_eq!(stall, closes_at(&world.circle(&c)) + MIN_STALL);
    world.env.set_time(stall - 1);
    assert_err(world.finish(&c), Error::TooEarly);
    world.env.set_time(stall);
    world.finish(&c).expect("finish unwinds it");
    world.assert_solvent(&c, &m);
    // Seat 0 released 200 / 3 paying round 2 on time and forfeits the rest
    // of its 200: 133.333334 and the pot of 400 go to seats 1 to 3,
    // 177.777778 each.
    let withdrawn: Vec<u64> = m.iter().map(|w| world.seat(&c, w).withdrawn[0]).collect();
    assert_eq!(
        withdrawn,
        [
            300 * ONE + 200 * ONE + 66_666_666 + STAKE,
            300 * ONE + 177_777_778 + STAKE,
            300 * ONE + 177_777_778 + STAKE,
            300 * ONE + 177_777_778 + STAKE,
        ]
    );
    assert_eq!(withdrawn.iter().sum::<u64>(), 4 * (500 * ONE + STAKE));
}
