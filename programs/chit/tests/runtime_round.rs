#![cfg(feature = "runtime-tests")]
//! Rounds in local mode: opening on a fresh reference, paying, sealed bids
//! by commit and reveal, plain bids, the lottery, settlement, sessions, the
//! other token, and a whole circle run to its end.

mod common;
use common::*;

/// Four members with `funds` USDC each credited to their seats, in an
/// active circle with the default terms.
fn funded(world: &mut World, t: &Terms, funds: u64) -> (Address, Vec<Keypair>) {
    let (c, members) = world.active(t, 2_000 * ONE);
    world.fund(&c, &members, funds);
    (c, members)
}

fn keys(members: &[Keypair]) -> Vec<Address> {
    members.iter().map(|m| m.pubkey()).collect()
}

#[test]
fn seal_creates_the_live_account_once() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, _) = world.forming(&t, USDC, 200 * ONE);
    assert_err(world.seal(&c), Error::NotActive);
    world.start(&c, [0; 32]).unwrap();
    world.activate(&c).unwrap();
    // Without it no round can open.
    assert_err(world.tick(&c), KitError::InvalidAccount);

    let nonce = [7; 8];
    let good = world.seal_ix(&c, nonce);
    let send = |world: &mut World, accounts: Vec<AccountMeta>, data: Vec<u8>| {
        world.env.send_payer(Instruction {
            accounts,
            data,
            ..good.clone()
        })
    };
    // Some other address as the live account, or another circle's book.
    for (index, wrong) in [
        (4, w(live_at(&book(&c), &nonce))),
        (3, r(book(&live_at(&c, &nonce)))),
    ] {
        let mut bad = good.accounts.clone();
        bad[index] = wrong;
        assert_err(
            send(&mut world, bad, good.data.clone()),
            KitError::InvalidAccount,
        );
    }
    // `Live` at another nonce than the one in the data.
    let mut data = good.data.clone();
    data[1] = 8;
    assert_err(
        send(&mut world, good.accounts.clone(), data),
        KitError::InvalidAccount,
    );
    // A nonce of all zeros, or none.
    let mut zeros = vec![SEAL];
    zeros.extend_from_slice(&[0; 8]);
    let mut bad = good.accounts.clone();
    bad[4] = w(live_at(&c, &[0; 8]));
    assert_err(send(&mut world, bad, zeros), KitError::InvalidValue);
    assert_err(
        send(&mut world, good.accounts.clone(), vec![SEAL]),
        KitError::InvalidInstruction,
    );
    let stranger = world.env.funded(Keypair::new());
    let mut unsigned = good.accounts.clone();
    unsigned[0] = w(world.admin());
    assert_err(
        world.env.send(
            Instruction {
                accounts: unsigned,
                ..good.clone()
            },
            &[&stranger],
        ),
        ProgramError::MissingRequiredSignature,
    );

    world.seal_with(&c, nonce).unwrap();
    assert_eq!(
        world.circle(&c).seal_nonce,
        nonce,
        "the circle keeps the nonce"
    );
    let state = world.live(&c);
    assert_eq!(
        (state.circle, state.round, state.due, state.alt_px),
        (c.to_bytes(), 0, 0, 0)
    );
    assert_eq!(world.env.owner(&live_at(&c, &nonce)), Some(ID));
    // Once in local mode, whatever the nonce.
    assert_err(world.seal(&c), KitError::AlreadyInitialized);
}

#[test]
fn a_round_opens_at_its_time_on_a_fresh_reference() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.active(&t, 2_000 * ONE);
    world.fund(&c, &members[..3], 300 * ONE);
    let start = world.circle(&c).start_at;

    // The reporter went quiet: nothing opens on an old value.
    world.env.set_time(start + MAX_REF_AGE + 1);
    assert_err(world.tick(&c), Error::StaleRef);
    assert_eq!(world.circle(&c).phase, PHASE_SETTLED);
    world.env.set_time(start + MAX_REF_AGE);
    world
        .tick(&c)
        .expect("a value exactly at the age limit opens");

    let circle = world.circle(&c);
    assert_eq!(
        (circle.phase, circle.round, circle.round_open_at),
        (PHASE_OPEN, 1, start + MAX_REF_AGE)
    );
    assert_eq!(circle.pot, [3 * DUE, 0]);
    let state = world.live(&c);
    assert_eq!((state.round, state.due, state.alt_px), (1, DUE, 0));
    assert_eq!(world.book(&c).round, 1);
    for member in &members[..3] {
        let seat = world.seat(&c, &member.pubkey());
        assert_eq!(
            (seat.bal[0], seat.paid_round, seat.on_time, seat.paid_total),
            (200 * ONE, 1, 1, DUE)
        );
    }
    let seat = world.seat(&c, &members[3].pubkey());
    assert_eq!((seat.bal[0], seat.paid_round, seat.on_time), (0, 0, 0));
    world.assert_solvent(&c, &keys(&members));

    // Ticks inside the window change nothing.
    let before = world.env.data(&c);
    world.env.set_time(closes_at(&circle) - 1);
    world.tick(&c).unwrap();
    assert_eq!(world.env.data(&c), before);

    // Round 1 opened late, so round 2 is due as soon as it is settled.
    world.settle(&c);
    let circle = world.circle(&c);
    assert_eq!((circle.phase, circle.round), (PHASE_SETTLED, 2));
    assert_eq!(opens_at(&circle), start + 600);
    world.round(&c, &[]);
    // Round 3 waits for its own time.
    let circle = world.circle(&c);
    assert_eq!((circle.phase, circle.round), (PHASE_SETTLED, 3));
    assert!(world.now() < start + 1_199);
    world.at(start + 1_199);
    let before = world.env.data(&c);
    world.tick(&c).unwrap();
    assert_eq!(world.env.data(&c), before, "too early: nothing happens");
    world.at(start + 1_200);
    world.tick(&c).unwrap();
    let circle = world.circle(&c);
    assert_eq!(
        (circle.phase, circle.round, circle.round_open_at),
        (PHASE_OPEN, 3, start + 1_200)
    );
}

#[test]
fn the_contribution_follows_the_unit() {
    let mut world = World::local();
    // 5,000 rupees a round at 0.0118 USDC each.
    let t = Terms {
        unit: UNIT_INR,
        contribution_units: 5_000_000_000,
        ..terms(1, world.now())
    };
    let (c, members) = funded(&mut world, &t, 300 * ONE);
    world.open(&c);
    assert_eq!(world.live(&c).due, 59 * ONE);
    assert_eq!(world.circle(&c).pot[0], 4 * 59 * ONE);
    world.settle(&c);

    // The rupee moves 1% before round 2: the contribution moves with it.
    let circle = world.circle(&c);
    world.env.set_time(opens_at(&circle));
    world
        .post(UNIT_INR as u8, INR_PX + INR_PX / 100, 0)
        .unwrap();
    world.tick(&c).unwrap();
    assert_eq!(world.live(&c).due, 59_590_000);
    world.assert_solvent(&c, &keys(&members));

    // A unit nobody posts never opens.
    let quiet = Terms {
        unit: 5,
        ..terms(2, world.now())
    };
    let (c, _) = funded(&mut world, &quiet, 300 * ONE);
    assert_err(world.tick(&c), Error::StaleRef);
}

#[test]
fn members_pay_during_the_window() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.active(&t, 2_000 * ONE);
    let [a, b, d, e] = [0, 1, 2, 3].map(|i| members[i].pubkey());

    world.deposit(&members[0], &c, 0, 300 * ONE).unwrap();
    assert_err(world.pay_due(&members[0], &c, 0), Error::RoundNotOpen);
    world.open(&c);
    let open_at = world.circle(&c).round_open_at;
    assert_eq!(world.circle(&c).pot, [0, 0], "nobody had a balance yet");

    // Paying credits the deposit on its way.
    world.pay_due(&members[0], &c, 0).unwrap();
    let seat = world.seat(&c, &a);
    assert_eq!(
        (seat.bal[0], seat.paid_round, seat.on_time, seat.late),
        (200 * ONE, 1, 1, 0)
    );
    assert_eq!(seat.credited[0], STAKE + 300 * ONE);
    assert_eq!(world.circle(&c).pot[0], DUE);
    assert_err(world.pay_due(&members[0], &c, 0), Error::NothingOwed);

    // One atom short, then on time at the last second.
    world.deposit(&members[1], &c, 0, DUE - 1).unwrap();
    assert_err(world.pay_due(&members[1], &c, 0), Error::InsufficientFunds);
    world.env.set_time(open_at + 100);
    world.deposit(&members[1], &c, 0, 1).unwrap();
    world.pay_due(&members[1], &c, 0).unwrap();
    let seat = world.seat(&c, &b);
    assert_eq!((seat.bal[0], seat.on_time, seat.late), (0, 1, 0));

    // A second later it costs the late fee, and the caller's limit holds.
    world.env.set_time(open_at + 101);
    world.deposit(&members[2], &c, 0, 300 * ONE).unwrap();
    assert_err(
        world.pay_due_as(&members[2], &d, &c, 0, 105 * ONE - 1, None),
        Error::InvalidAmount,
    );
    world
        .pay_due_as(&members[2], &d, &c, 0, 105 * ONE, None)
        .unwrap();
    let seat = world.seat(&c, &d);
    assert_eq!(
        (seat.bal[0], seat.on_time, seat.late, seat.paid_total),
        (195 * ONE, 0, 1, 105 * ONE)
    );
    assert_eq!(world.circle(&c).pot[0], 305 * ONE);

    // Nobody pays from another member's seat.
    assert_err(
        world.pay_due_as(&members[0], &e, &c, 0, u64::MAX, None),
        KitError::Unauthorized,
    );
    // This circle takes one token only.
    world.deposit(&members[3], &c, 0, 300 * ONE).unwrap();
    assert_err(world.pay_due(&members[3], &c, 1), Error::AltRefused);
    assert_err(world.pay_due(&members[3], &c, 2), Error::InvalidAmount);
    // Trailing data.
    let mut data = vec![PAY_DUE, 0];
    data.extend_from_slice(&u64::MAX.to_le_bytes());
    data.push(0);
    let accounts = vec![
        rs(e),
        w(c),
        r(receipt(&c, &e)),
        r(world.live_of(&c)),
        r(sponsor()),
        r(world.reference()),
        r(SYSTEM),
    ];
    assert_err(
        world.env.send(world.env.ix(data, accounts), &[&members[3]]),
        KitError::InvalidInstruction,
    );
    world.assert_solvent(&c, &keys(&members));

    // Once the round is settled there is nothing to pay until the next.
    world.settle(&c);
    assert_err(world.pay_due(&members[3], &c, 0), Error::RoundNotOpen);
}

#[test]
fn bids_are_committed_then_revealed() {
    let mut world = World::local();
    let t = Terms {
        seats_max: 7,
        ..terms(1, world.now())
    };
    let (c, members) = world.active(&t, 2_000 * ONE);
    // The last member has not funded its seat yet.
    world.fund(&c, &members[..6], 500 * ONE);
    let m: Vec<Address> = keys(&members);

    assert_err(
        world.commit_bid(&members[1], &c, 1_000),
        Error::RoundNotOpen,
    );
    world.open(&c);
    let open_at = world.circle(&c).round_open_at;
    assert_eq!(reveals_at(&world.circle(&c)), open_at + 300);

    // Who may not bid: a seat that has not paid, someone else's seat, no seat.
    assert_err(world.commit_bid(&members[6], &c, 1_000), Error::DueNotPaid);
    world.fund(&c, &members[6..], 500 * ONE);
    world.pay_due(&members[6], &c, 0).unwrap();
    assert_err(
        world.commit_bid_as(&members[0], &c, 1, [9; 32], None),
        KitError::Unauthorized,
    );
    for seat in [7, 40] {
        assert_err(
            world.commit_bid_as(&members[0], &c, seat, [9; 32], None),
            Error::NotEligible,
        );
    }
    assert_err(
        world.commit_bid_as(&members[0], &c, 0, [0; 32], None),
        Error::InvalidInstruction,
    );
    // A plain discount where a commitment belongs, and trailing data.
    let bid = |world: &mut World, data: Vec<u8>| {
        let accounts = vec![rs(m[0]), r(c), w(book(&c)), r(SYSTEM), r(config())];
        world.env.send(world.env.ix(data, accounts), &[&members[0]])
    };
    assert_err(
        bid(&mut world, vec![PLACE_BID, 0, 0xE8, 0x03]),
        KitError::InvalidInstruction,
    );
    let mut long = vec![PLACE_BID, 0];
    long.extend_from_slice(&[9; 33]);
    assert_err(bid(&mut world, long), KitError::InvalidInstruction);
    assert_eq!(world.book(&c).count, 0);

    // Commitments, ten seconds apart. Seats 2 and 3 bid the same discount.
    for (i, discount) in [(0, 3_000), (1, 1_000), (2, 2_500), (3, 2_500)] {
        world.env.set_time(open_at + 10 * (i as i64 + 1));
        world.commit_bid(&members[i], &c, discount).unwrap();
    }
    // Seat 4 hides a discount above the limit; seat 5 copies seat 2's bytes.
    world.commit_bid(&members[4], &c, 3_001).unwrap();
    let copied = world.book(&c).entries[2].commit;
    world
        .commit_bid_as(&members[5], &c, 5, copied, None)
        .unwrap();
    let state = world.book(&c);
    assert_eq!((state.round, state.count), (1, 6));
    let entry = state.entries[2];
    assert_eq!(
        (entry.value, entry.at, entry.commit),
        (0, open_at + 30, commitment(2_500, &salt(2), 2)),
        "the book holds a hash and no discount"
    );
    assert_eq!(state.entries[6].at, 0);
    // A new commitment replaces the old one.
    world.env.set_time(open_at + 60);
    world.commit_bid(&members[1], &c, 1_000).unwrap();
    assert_eq!(world.book(&c).count, 6);
    assert_eq!(world.book(&c).entries[1].at, open_at + 60);

    // Revealing waits for the last quarter of the window.
    world.env.set_time(open_at + 299);
    assert_err(world.reveal_bid(&members[2], &c, 2_500), Error::TooEarly);
    world.env.set_time(open_at + 300);
    // From then on nobody commits: they would have seen the others.
    assert_err(
        world.commit_bid(&members[1], &c, 2_900),
        Error::RoundNotOpen,
    );
    assert_err(
        world.reveal_bid(&members[2], &c, 2_499),
        Error::RevealMismatch,
    );
    assert_err(
        world.reveal_bid_as(&members[2], &c, 2, 2_500, [1; 32], None),
        Error::RevealMismatch,
    );
    // The copy cannot be opened from seat 5: the seat is part of the hash.
    assert_err(
        world.reveal_bid_as(&members[5], &c, 5, 2_500, salt(2), None),
        Error::RevealMismatch,
    );
    assert_err(
        world.reveal_bid_as(&members[3], &c, 2, 2_500, salt(2), None),
        KitError::Unauthorized,
    );
    // Seat 6 committed nothing; seat 4's discount is over the limit.
    assert_err(world.reveal_bid(&members[6], &c, 0), Error::NotEligible);
    assert_err(world.reveal_bid(&members[4], &c, 3_001), Error::BidTooHigh);

    for (i, discount) in [(1, 1_000), (2, 2_500), (3, 2_500)] {
        world.reveal_bid(&members[i], &c, discount).unwrap();
    }
    let entry = world.book(&c).entries[2];
    assert_eq!((entry.value, entry.commit), (2_500, [0; 32]));
    assert_err(world.reveal_bid(&members[2], &c, 2_500), Error::NotEligible);
    // Trailing data.
    let mut data = vec![REVEAL_BID, 0];
    data.extend_from_slice(&3_000u16.to_le_bytes());
    data.extend_from_slice(&salt(0));
    data.push(0);
    let accounts = vec![rs(m[0]), r(c), w(book(&c)), r(SYSTEM), r(config())];
    assert_err(
        world.env.send(world.env.ix(data, accounts), &[&members[0]]),
        KitError::InvalidInstruction,
    );

    // The window ends: seat 0 never revealed its 30%, so it does not count.
    world.env.set_time(open_at + 400);
    assert_err(
        world.reveal_bid(&members[0], &c, 3_000),
        Error::RoundNotOpen,
    );
    world.tick(&c).unwrap();
    let circle = world.circle(&c);
    assert_eq!(
        (circle.last_winner, circle.last_discount_bps),
        (2, 2_500),
        "the highest revealed discount; the earlier of two equal ones"
    );
    // Nothing of the round stays in the book.
    let state = world.book(&c);
    assert_eq!((state.round, state.count), (0, 0));
    assert!(state
        .entries
        .iter()
        .all(|e| e.value == 0 && e.at == 0 && e.commit == [0; 32]));
    world.assert_solvent(&c, &m);

    // Next round the winner may not bid again.
    world.open(&c);
    assert_err(world.commit_bid(&members[2], &c, 100), Error::AlreadyWon);
    world.commit_bid(&members[3], &c, 100).unwrap();
}

#[test]
fn a_plain_discount_is_not_a_commitment() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = funded(&mut world, &t, 500 * ONE);
    world.open(&c);
    // In a commit and reveal circle the 32 bytes are a hash, whatever they are.
    let mut pretend = [0u8; 32];
    pretend[..2].copy_from_slice(&2_000u16.to_le_bytes());
    world
        .commit_bid_as(&members[1], &c, 1, pretend, None)
        .unwrap();
    let circle = world.circle(&c);
    world.env.set_time(reveals_at(&circle));
    assert_err(
        world.reveal_bid(&members[1], &c, 2_000),
        Error::RevealMismatch,
    );
    world.settle(&c);
    let circle = world.circle(&c);
    assert_eq!((circle.last_winner, circle.last_discount_bps), (0, 0));
}

#[test]
fn plain_bids_in_a_tee_circle() {
    let mut world = World::local();
    let t = Terms {
        sealing: SEALING_TEE,
        ..terms(1, world.now())
    };
    let (c, members) = funded(&mut world, &t, 500 * ONE);
    world.open(&c);
    let open_at = world.circle(&c).round_open_at;

    assert_err(world.plain_bid(&members[1], &c, 3_001), Error::BidTooHigh);
    world.env.set_time(open_at + 10);
    world.plain_bid(&members[1], &c, 2_000).unwrap();
    world.env.set_time(open_at + 20);
    world.plain_bid(&members[2], &c, 2_000).unwrap();
    world.plain_bid(&members[3], &c, 3_000).unwrap();
    let entry = world.book(&c).entries[1];
    assert_eq!(
        (entry.value, entry.at, entry.commit),
        (2_000, open_at + 10, [0; 32])
    );
    // Lowering a bid is allowed, and any new bid goes to the back of the line.
    world.env.set_time(open_at + 30);
    world.plain_bid(&members[3], &c, 1_500).unwrap();
    world.plain_bid(&members[1], &c, 2_000).unwrap();
    let state = world.book(&c);
    assert_eq!(state.count, 3);
    assert_eq!(state.entries[1].at, open_at + 30);

    // There is nothing to reveal, and a commitment is not a bid here.
    assert_err(
        world.reveal_bid(&members[1], &c, 2_000),
        Error::InvalidInstruction,
    );
    assert_err(
        world.commit_bid_as(&members[1], &c, 1, [9; 32], None),
        KitError::InvalidInstruction,
    );
    // Bids are taken until the window ends.
    world.env.set_time(open_at + 399);
    world.plain_bid(&members[0], &c, 100).unwrap();
    world.env.set_time(open_at + 400);
    assert_err(world.plain_bid(&members[0], &c, 2_900), Error::RoundNotOpen);

    world.tick(&c).unwrap();
    let circle = world.circle(&c);
    assert_eq!(
        (circle.last_winner, circle.last_discount_bps),
        (2, 2_000),
        "seat 1 bid the same discount again, later"
    );
    world.assert_solvent(&c, &keys(&members));
}

#[test]
fn a_lottery_follows_the_draw() {
    let mut world = World::local();
    let t = Terms {
        mode: MODE_LOTTERY,
        ..terms(1, world.now())
    };
    let (c, members) = funded(&mut world, &t, 500 * ONE);
    // Make the draw something other than seat order.
    let mut circle = world.circle(&c);
    circle.order[..4].copy_from_slice(&[2, 0, 3, 1]);
    world.put_circle(&c, &circle);

    world.open(&c);
    assert_err(world.commit_bid(&members[1], &c, 1_000), Error::NotEligible);
    world.settle(&c);
    for expected in [0, 3, 1] {
        assert_eq!(world.circle(&c).last_discount_bps, 0);
        world.round(&c, &[]);
        assert_eq!(world.circle(&c).last_winner, expected);
    }
    let circle = world.circle(&c);
    assert_eq!(circle.phase, PHASE_DONE);
    assert_eq!([2, 0, 3, 1].map(|seat| circle.seat[seat].won), [1, 2, 3, 4]);
    assert_eq!(circle.discounts[..4], [0; 4]);
}

#[test]
fn settlement_pays_the_winner_and_shares_the_discount() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = funded(&mut world, &t, 250 * ONE);
    let m = keys(&members);
    world.open(&c);
    let open_at = world.circle(&c).round_open_at;
    world.commit_bid(&members[1], &c, 1_000).unwrap();
    world.commit_bid(&members[2], &c, 2_500).unwrap();
    world.env.set_time(open_at + 300);
    world.reveal_bid(&members[1], &c, 1_000).unwrap();
    world.reveal_bid(&members[2], &c, 2_500).unwrap();

    // The window is not over: a tick settles nothing.
    world.env.set_time(open_at + 399);
    world.tick(&c).unwrap();
    assert_eq!(world.circle(&c).phase, PHASE_OPEN);
    world.env.set_time(open_at + 400);
    world.tick(&c).unwrap();

    // Pot 400. The winner takes 300; a quarter is split three ways, one
    // atom is carried.
    let circle = world.circle(&c);
    assert_eq!(
        (circle.phase, circle.round, circle.last_winner),
        (PHASE_SETTLED, 2, 2)
    );
    assert_eq!((circle.pot, circle.carry), ([0, 0], [1, 0]));
    assert_eq!(
        (circle.last_discount_bps, circle.discounts[0]),
        (2_500, 2_500)
    );
    let winner = world.seat(&c, &m[2]);
    // A wallet with no finished circle has half held back, released over
    // the three rounds left.
    assert_eq!(
        (winner.won, winner.held[0], winner.release[0]),
        (1, 150 * ONE, 50 * ONE)
    );
    assert_eq!(winner.bal[0], 150 * ONE + 150 * ONE);
    for index in [0, 1, 3] {
        let seat = world.seat(&c, &m[index]);
        assert_eq!((seat.bal[0], seat.won), (150 * ONE + 33_333_333, 0));
    }
    assert_eq!(world.live(&c).due, 0);
    world.assert_solvent(&c, &m);

    // Round 2: the winner pays on time and a slice of the held payout is
    // released; the carried atom joins the pot.
    world.open(&c);
    let winner = world.seat(&c, &m[2]);
    assert_eq!((winner.held[0], winner.bal[0]), (100 * ONE, 250 * ONE));
    world.settle(&c);
    let circle = world.circle(&c);
    assert_eq!((circle.last_winner, circle.carry), (0, [0, 0]));
    let second = world.seat(&c, &m[0]);
    // 400.000001 at no discount, half of it held (an odd atom rounds down).
    assert_eq!(second.held[0], 200_000_000);
    assert_eq!(second.bal[0], 83_333_333 + 200_000_001);
    world.assert_solvent(&c, &m);
}

#[test]
fn an_established_member_has_less_held_back() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.forming(&t, USDC, 2_000 * ONE);
    // Seat 0 has a finished circle behind it.
    let mut circle = world.circle(&c);
    circle.seat[0].tier = TIER_ESTABLISHED;
    world.put_circle(&c, &circle);
    world.start(&c, [0; 32]).unwrap();
    world.in_seat_order(&c);
    world.activate(&c).unwrap();
    world.seal(&c).unwrap();
    world.fund(&c, &members, 250 * ONE);
    world.round(&c, &[]);
    let seat = world.seat(&c, &members[0].pubkey());
    assert_eq!(
        (seat.won, seat.held[0], seat.release[0]),
        (1, 80 * ONE, 26_666_666)
    );
    assert_eq!(seat.bal[0], 150 * ONE + 320 * ONE);
}

#[test]
fn a_circle_runs_to_its_end() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = funded(&mut world, &t, 500 * ONE);
    let m = keys(&members);
    // Not done, and not stalled.
    assert_err(world.finish(&c), Error::TooEarly);

    world.round(&c, &[(&members[3], 2_000)]);
    world.round(&c, &[(&members[1], 500), (&members[2], 500)]);
    world.round(&c, &[]);
    assert_err(world.finish(&c), Error::TooEarly);
    // The last round has one seat left; its bid costs it nothing.
    world.round(&c, &[(&members[2], 3_000)]);

    let circle = world.circle(&c);
    assert_eq!((circle.phase, circle.round), (PHASE_DONE, 4));
    assert_eq!([3, 1, 0, 2].map(|seat| circle.seat[seat].won), [1, 2, 3, 4]);
    assert_eq!(circle.discounts[..4], [2_000, 500, 0, 0]);
    assert_eq!((circle.pot, circle.carry), ([0, 0], [0, 0]));
    assert!(circle.seat[..4]
        .iter()
        .all(|seat| seat.status == SEAT_ACTIVE && seat.on_time == 4 && seat.paid_round == 4));
    world.assert_solvent(&c, &m);
    // Done: ticks do nothing.
    let before = world.env.data(&c);
    world.at(world.now() + 10_000);
    world.tick(&c).unwrap();
    assert_eq!(world.env.data(&c), before);

    world.finish(&c).unwrap();
    let circle = world.circle(&c);
    assert_eq!(circle.status, STATUS_CLOSED);
    let mut total = 0;
    for seat in &circle.seat[..4] {
        assert_eq!((seat.bal, seat.held, seat.stake), ([0, 0], [0, 0], 0));
        total += seat.withdrawn[0];
    }
    assert_eq!(
        total,
        4 * (500 * ONE + STAKE),
        "everything put in comes out"
    );
    // Whoever bid for the pot early paid the others for it: seat 3 gave up
    // 80 in round 1 and got 6.666666 back from seat 1's bid in round 2.
    let net = |i: usize| circle.seat[i].withdrawn[0] as i64 - (550 * ONE) as i64;
    assert_eq!(
        [0, 1, 2, 3].map(net),
        [33_333_334, 6_666_668, 33_333_332, -73_333_334]
    );
    world.assert_solvent(&c, &m);

    assert_err(world.finish(&c), Error::NotActive);
    assert_err(world.tick(&c), Error::NotActive);
    assert_err(world.credit(&c, &m[0]), Error::NotActive);
    assert_err(world.withdraw(&members[0], &c, 0, 1), Error::NotActive);
}

#[test]
fn a_session_key_pays_bids_and_withdraws() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = funded(&mut world, &t, 500 * ONE);
    let owner = &members[1];
    let o = owner.pubkey();
    let key = world.env.funded(Keypair::new());
    let k = key.pubkey();
    let s = Some(session(&o, &k));
    let hour = world.now() + 3_600;

    // What a grant may hold.
    assert_err(
        world.open_session(owner, &k, hour, 8),
        KitError::InvalidInstruction,
    );
    assert_err(
        world.open_session(owner, &k, world.now() + MAX_SESSION_SECONDS + 1, ACTION_BID),
        KitError::InvalidInstruction,
    );
    world
        .open_session(owner, &k, hour, ACTION_PAY | ACTION_BID)
        .unwrap();
    let state = world.env.get::<Session>(&session(&o, &k));
    assert_eq!(
        (state.owner, state.key, state.actions, state.expires_at),
        (o.to_bytes(), k.to_bytes(), ACTION_PAY | ACTION_BID, hour)
    );

    // Empty the seat so the round opens unpaid, then let the key pay.
    world.withdraw(owner, &c, 0, 500 * ONE).unwrap();
    world.pay(&c, &o, 0).unwrap();
    world.open(&c);
    world.deposit(owner, &c, 0, 300 * ONE).unwrap();
    // Without the session account the key is a stranger.
    assert_err(
        world.pay_due_as(&key, &o, &c, 0, u64::MAX, None),
        KitError::Unauthorized,
    );
    world.pay_due_as(&key, &o, &c, 0, u64::MAX, s).unwrap();
    assert_eq!(world.seat(&c, &o).paid_round, 1);

    // The key bids and reveals for its owner, and for nobody else.
    let commit = commitment(1_200, &salt(1), 1);
    world.commit_bid_as(&key, &c, 1, commit, s).unwrap();
    assert_err(
        world.commit_bid_as(&key, &c, 2, commit, s),
        KitError::Unauthorized,
    );
    let circle = world.circle(&c);
    world.env.set_time(reveals_at(&circle));
    world.reveal_bid_as(&key, &c, 1, 1_200, salt(1), s).unwrap();
    world.settle(&c);
    assert_eq!(world.circle(&c).last_winner, 1);

    // This grant does not cover withdrawals.
    assert_err(
        world.withdraw_as(&key, &o, &c, 0, ONE, s),
        KitError::Unauthorized,
    );
    let second = world.env.funded(Keypair::new());
    let k2 = second.pubkey();
    world
        .open_session(owner, &k2, hour, ACTION_WITHDRAW)
        .unwrap();
    let s2 = Some(session(&o, &k2));
    world.withdraw_as(&second, &o, &c, 0, 7 * ONE, s2).unwrap();
    assert_eq!(world.seat(&c, &o).withdrawn[0], 507 * ONE);
    // The payout still goes to the owner's own token account.
    let before = world.balance(&c, &o, 0);
    world.pay(&c, &o, 0).unwrap();
    assert_eq!(world.balance(&c, &o, 0), before + 7 * ONE);
    assert_eq!(world.balance(&c, &k2, 0), 0);
    // A withdraw-only key does not bid.
    world.open(&c);
    assert_err(
        world.commit_bid_as(&second, &c, 1, commit, s2),
        KitError::Unauthorized,
    );

    // Another member's session for the same key is not this owner's.
    world
        .open_session(&members[2], &k, hour, ALL_ACTIONS)
        .unwrap();
    assert_err(
        world.pay_due_as(
            &key,
            &o,
            &c,
            0,
            u64::MAX,
            Some(session(&members[2].pubkey(), &k)),
        ),
        KitError::Unauthorized,
    );
    // A session key does nothing that needs the wallet itself.
    let mut data = vec![DEPOSIT, 0];
    data.extend_from_slice(&ONE.to_le_bytes());
    let accounts = vec![
        rs(k),
        r(config()),
        r(c),
        w(receipt(&c, &o)),
        w(world.env.ata(&o, &USDC)),
        w(vault(&c, &USDC)),
        r(TOKEN_PROGRAM),
    ];
    assert_err(
        world.env.send(world.env.ix(data, accounts), &[&key]),
        Error::Unauthorized,
    );

    // Revoked: the owner closes the session and the key is a stranger.
    world.close_session(owner, &k).unwrap();
    assert!(!world.env.exists(&session(&o, &k)));
    assert_err(
        world.commit_bid_as(&key, &c, 1, commit, s),
        KitError::Unauthorized,
    );
    // Expired: at its last second the other key still works, then not.
    world.settle(&c);
    world.at(hour - 1);
    world.withdraw_as(&second, &o, &c, 0, ONE, s2).unwrap();
    world.at(hour);
    assert_err(
        world.withdraw_as(&second, &o, &c, 0, ONE, s2),
        KitError::Unauthorized,
    );
}

#[test]
fn a_session_does_only_what_its_bits_grant() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = funded(&mut world, &t, 500 * ONE);
    let owner = &members[1];
    let o = owner.pubkey();
    let hour = world.now() + 3_600;
    let key_for = |world: &mut World, actions: u8| {
        let key = world.env.funded(Keypair::new());
        world
            .open_session(owner, &key.pubkey(), hour, actions)
            .unwrap();
        let account = Some(session(&o, &key.pubkey()));
        (key, account)
    };
    let (pay, sp) = key_for(&mut world, ACTION_PAY);
    let (bid, sb) = key_for(&mut world, ACTION_BID);
    let (take, sw) = key_for(&mut world, ACTION_WITHDRAW);

    // The round opens with the seat unpaid.
    world.withdraw(owner, &c, 0, 500 * ONE).unwrap();
    world.open(&c);
    world.deposit(owner, &c, 0, 300 * ONE).unwrap();
    let commit = commitment(900, &salt(1), 1);

    // Paying: the pay key and no other.
    for (key, account) in [(&bid, sb), (&take, sw)] {
        assert_err(
            world.pay_due_as(key, &o, &c, 0, u64::MAX, account),
            KitError::Unauthorized,
        );
    }
    world.pay_due_as(&pay, &o, &c, 0, u64::MAX, sp).unwrap();
    assert_eq!(world.seat(&c, &o).paid_round, 1);

    // Bidding and revealing: the bid key and no other.
    for (key, account) in [(&pay, sp), (&take, sw)] {
        assert_err(
            world.commit_bid_as(key, &c, 1, commit, account),
            KitError::Unauthorized,
        );
    }
    world.commit_bid_as(&bid, &c, 1, commit, sb).unwrap();
    world.env.set_time(reveals_at(&world.circle(&c)));
    for (key, account) in [(&pay, sp), (&take, sw)] {
        assert_err(
            world.reveal_bid_as(key, &c, 1, 900, salt(1), account),
            KitError::Unauthorized,
        );
    }
    world.reveal_bid_as(&bid, &c, 1, 900, salt(1), sb).unwrap();

    // Asking for a withdrawal: the withdraw key and no other.
    for (key, account) in [(&pay, sp), (&bid, sb)] {
        assert_err(
            world.withdraw_as(key, &o, &c, 0, ONE, account),
            KitError::Unauthorized,
        );
    }
    world.withdraw_as(&take, &o, &c, 0, ONE, sw).unwrap();
    assert_eq!(world.seat(&c, &o).withdrawn[0], 501 * ONE);
}

#[test]
fn a_round_reopens_when_the_rollup_lost_its_live_account() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.active(&t, 2_000 * ONE);
    world.fund(&c, &members[..3], 300 * ONE);
    world.open(&c);
    let open_at = world.circle(&c).round_open_at;
    world.commit_bid(&members[1], &c, 1_000).unwrap();
    assert_eq!(world.circle(&c).pot[0], 3 * DUE);

    // The rollup restarted: the live account is new and empty, and seat 3
    // has funded itself meanwhile.
    let mut state = world.live(&c);
    (state.round, state.due, state.alt_px) = (0, 0, 0);
    world.env.set_data(world.live_of(&c), bytes_of(&state));
    world.deposit(&members[3], &c, 0, 300 * ONE).unwrap();
    world.credit(&c, &members[3].pubkey()).unwrap();
    // With no contribution on record nobody can pay by hand.
    assert_err(world.pay_due(&members[3], &c, 0), Error::RoundNotOpen);

    world.at(open_at + 250);
    world.tick(&c).unwrap();
    let circle = world.circle(&c);
    assert_eq!(
        (circle.phase, circle.round, circle.round_open_at),
        (PHASE_OPEN, 1, open_at + 250),
        "the same round, its window started again"
    );
    assert_eq!(circle.pot[0], 4 * DUE, "paid seats are not charged twice");
    assert_eq!((world.live(&c).round, world.live(&c).due), (1, DUE));
    assert_eq!(world.book(&c).count, 0, "bids are placed again");
    world.commit_bid(&members[1], &c, 1_000).unwrap();
    world.assert_solvent(&c, &keys(&members));
    // It settles at the end of the new window, not the old one.
    world.env.set_time(open_at + 400);
    world.tick(&c).unwrap();
    assert_eq!(world.circle(&c).phase, PHASE_OPEN);
    world.settle(&c);
    assert_eq!(world.circle(&c).round, 2);
}

/// A circle that also takes the other token, with nothing deposited yet.
fn with_alt(world: &mut World) -> (Address, Vec<Keypair>) {
    let t = Terms {
        alt_index: 0,
        ..terms(1, world.now())
    };
    world.active(&t, 2_000 * ONE)
}

fn deposit_alt(world: &mut World, c: &Address, member: &Keypair, amount: u64) {
    world.env.mint_to(&ALT, &member.pubkey(), amount);
    world.deposit(member, c, 1, amount).expect("deposit");
    world.credit(c, &member.pubkey()).expect("credit");
}

#[test]
fn the_other_token_pays_a_contribution() {
    let mut world = World::local();
    let (c, members) = with_alt(&mut world);
    let m = keys(&members);
    // 100 USDC is 5,000 of the other token at 0.02.
    world.fund(&c, &members[..1], 300 * ONE);
    deposit_alt(&mut world, &c, &members[1], 6_000 * ONE);
    deposit_alt(&mut world, &c, &members[2], 5_000 * ONE - 1);
    // Seat 3 holds both: USDC goes first.
    world.fund(&c, &members[3..], 100 * ONE);
    deposit_alt(&mut world, &c, &members[3], 9_000 * ONE);

    world.open(&c);
    let open_at = world.circle(&c).round_open_at;
    let circle = world.circle(&c);
    assert_eq!(circle.pot, [2 * DUE, 5_000 * ONE]);
    assert_eq!(world.live(&c).alt_px, ALT_PX as u64);
    assert_eq!(world.seat(&c, &m[1]).bal, [0, 1_000 * ONE]);
    assert_eq!(world.seat(&c, &m[1]).paid_total, DUE);
    assert_eq!(world.seat(&c, &m[3]).bal, [0, 9_000 * ONE]);
    let short = world.seat(&c, &m[2]);
    assert_eq!((short.paid_round, short.bal[1]), (0, 5_000 * ONE - 1));

    // By hand, at the price of the moment, within the caller's limit.
    assert_err(world.pay_due(&members[2], &c, 1), Error::InsufficientFunds);
    world.env.mint_to(&ALT, &m[2], 1);
    world.deposit(&members[2], &c, 1, 1).unwrap();
    assert_err(
        world.pay_due_as(&members[2], &m[2], &c, 1, 5_000 * ONE - 1, None),
        Error::InvalidAmount,
    );
    world.pay_due(&members[2], &c, 1).unwrap();
    assert_eq!(world.seat(&c, &m[2]).bal, [0, 0]);
    assert_eq!(world.circle(&c).pot, [2 * DUE, 10_000 * ONE]);
    world.assert_solvent(&c, &m);

    // Each token's pot is settled on its own.
    world.commit_bid(&members[1], &c, 2_000).unwrap();
    world.env.set_time(open_at + 300);
    world.reveal_bid(&members[1], &c, 2_000).unwrap();
    world.settle(&c);
    let winner = world.seat(&c, &m[1]);
    assert_eq!(winner.held, [80 * ONE, 4_000 * ONE]);
    assert_eq!(winner.bal, [80 * ONE, 1_000 * ONE + 4_000 * ONE]);
    assert_eq!(
        world.seat(&c, &m[0]).bal,
        [200 * ONE + 13_333_333, 666_666_666]
    );
    assert_eq!(world.circle(&c).carry, [1, 2]);
    world.assert_solvent(&c, &m);

    // The winner takes the other token out on mainnet.
    world.withdraw(&members[1], &c, 1, 5_000 * ONE).unwrap();
    world.pay(&c, &m[1], 1).unwrap();
    assert_eq!(world.balance(&c, &m[1], 1), 5_000 * ONE);
    assert_eq!(world.vault_balance(&c, 1), 20_000 * ONE - 5_000 * ONE);
    world.assert_solvent(&c, &m);
}

#[test]
fn the_other_token_is_refused_when_flagged_or_stale() {
    let mut world = World::local();
    let (c, members) = with_alt(&mut world);
    let m = keys(&members);
    world.fund(&c, &members[..3], 300 * ONE);
    deposit_alt(&mut world, &c, &members[3], 20_000 * ONE);

    // The reporter flags the token (frozen, or too thin to sell).
    let circle = world.circle(&c);
    world.env.set_time(opens_at(&circle) + 1);
    world.post(UNIT_USD as u8, USD_PX, 0).unwrap();
    world.post(UNIT_SLOTS as u8, ALT_PX, REF_REFUSE).unwrap();
    world.tick(&c).unwrap();
    assert_eq!(world.live(&c).alt_px, 0);
    assert_eq!(world.circle(&c).pot, [3 * DUE, 0]);
    assert_eq!(world.seat(&c, &m[3]).paid_round, 0);
    assert_err(world.pay_due(&members[3], &c, 1), Error::AltRefused);
    // Cleared: it pays again, by hand.
    world.env.set_time(world.now() + 1);
    world.post(UNIT_SLOTS as u8, ALT_PX, 0).unwrap();
    world.pay_due(&members[3], &c, 1).unwrap();
    assert_eq!(world.circle(&c).pot, [3 * DUE, 5_000 * ONE]);
    world.settle(&c);

    // Round 2 opens on a fresh dollar and a stale token price.
    let circle = world.circle(&c);
    world.env.set_time(opens_at(&circle));
    world.post(UNIT_USD as u8, USD_PX, 0).unwrap();
    world.tick(&c).unwrap();
    assert_eq!(world.live(&c).alt_px, 0);
    assert_eq!(world.seat(&c, &m[3]).paid_round, 1);
    assert_err(world.pay_due(&members[3], &c, 1), Error::AltRefused);
    world.assert_solvent(&c, &m);
}

/// What the settlement takes from a seat that did not pay is valued then,
/// not at the opening: the other token fell 10% during the window, and a
/// member who deposits what the opening price asks, then leaves it to the
/// settlement, must not pay with tokens worth 10% less than the
/// contribution and its late fee (by hand it costs more at the price of
/// the moment). The rest comes from its stake.
#[test]
fn a_late_payment_in_the_other_token_is_valued_at_its_price_then() {
    let mut world = World::local();
    let (c, members) = with_alt(&mut world);
    let m = keys(&members);
    world.fund(&c, &members[..3], 300 * ONE);
    world.open(&c);
    let circle = world.circle(&c);
    let need = DUE + late_fee(DUE, circle.late_bps);
    let at_open = alt_amount(need, ALT_PX as u64).unwrap();
    let fallen = ALT_PX * 9 / 10;
    world.env.set_time(circle.round_open_at + 100);
    world.post(UNIT_SLOTS as u8, fallen, 0).unwrap();
    deposit_alt(&mut world, &c, &members[3], at_open);
    assert_err(
        world.pay_due_as(&members[3], &m[3], &c, 1, at_open, None),
        Error::InvalidAmount,
    );
    // The price is posted again before the window ends, still fallen.
    world.env.set_time(closes_at(&circle) - 10);
    world.post(UNIT_SLOTS as u8, fallen, 0).unwrap();
    world.settle(&c);
    let seat = world.seat(&c, &m[3]);
    let worth = (u128::from(at_open) * fallen as u128 / PRICE_SCALE) as u64;
    assert_eq!(seat.bal[1], 0);
    assert_eq!(
        STAKE - seat.stake,
        need - worth,
        "the tokens were valued above their price at the settlement"
    );
    assert_eq!((seat.paid_round, seat.covered), (1, 1));
    world.assert_solvent(&c, &m);
}
