#![cfg(feature = "runtime-tests")]
//! Compute units of the instructions whose cost grows with the circle, at
//! the largest circle the program allows: 32 seats. A crank and a
//! post-commit action cannot raise their own compute limit, so `tick` must
//! fit the default 200,000 of one instruction and `pay` the 120,000 an
//! action gets, whatever the circle looks like.
//!
//! The ceilings are what was measured plus room, so a change that makes an
//! instruction much more expensive fails here. The measured numbers are
//! printed (`--nocapture`) and recorded in `docs/cost.md`. The MagicBlock
//! programs are mocks here: what a commit or a delegation costs inside the
//! real ones is not measured.

mod common;
use common::*;
use rollup_kit::magicblock::ACTION_COMPUTE_UNITS;

const SEATS: u8 = 32;
/// One instruction with no compute budget instruction beside it.
const DEFAULT_LIMIT: u64 = 200_000;
/// What a post-commit action gets.
const ACTION_LIMIT: u64 = ACTION_COMPUTE_UNITS as u64;

fn units(sent: Sent) -> u64 {
    sent.expect("the measured instruction succeeds")
        .compute_units_consumed
}

#[track_caller]
fn under(name: &str, used: u64, ceiling: u64) {
    println!("{name:<44} {used:>7} units (ceiling {ceiling})");
    assert!(used <= ceiling, "{name}: {used} units, ceiling {ceiling}");
}

fn big(world: &mut World, t: Terms) -> (Address, Vec<Keypair>) {
    world.forming(
        &Terms {
            seats_max: SEATS,
            ..t
        },
        USDC,
        10_000 * ONE,
    )
}

#[test]
fn a_circle_of_thirty_two_fits_the_default_limit() {
    let mut world = World::local();
    let t = Terms {
        sealing: SEALING_TEE,
        ..terms(1, world.now())
    };
    let (c, members) = big(&mut world, t);
    // The last seat: `join` has looked at every other one.
    world.leave(&members[31], &c).unwrap();
    under("join, seat 32", units(world.join(&members[31], &c)), 25_000);
    let guarantor = world.wallet(500 * ONE);
    under(
        "guarantee",
        units(world.guarantee(&guarantor, &c, 31, 100 * ONE)),
        20_000,
    );
    under(
        "start (draws 32 seats)",
        units(world.start(&c, [7; 32])),
        12_000,
    );
    under("activate", units(world.activate(&c)), 3_000);
    under("seal", units(world.seal(&c)), 15_000);
    world.fund(&c, &members, 5_000 * ONE);

    // Round 1: every seat pays at the open, every seat bids.
    world.at(opens_at(&world.circle(&c)));
    under("tick, open, 32 seats pay", units(world.tick(&c)), 8_000);
    for (i, member) in members.iter().enumerate() {
        world.plain_bid(member, &c, 100 + i as u16).unwrap();
    }
    under(
        "place_bid",
        units(world.plain_bid(&members[5], &c, 3_000)),
        3_000,
    );
    world.env.set_time(closes_at(&world.circle(&c)));
    under("tick, settle, 32 bids", units(world.tick(&c)), 15_000);
    assert_eq!(world.circle(&c).last_winner, 5);

    under(
        "request_withdrawal",
        units(world.withdraw(&members[5], &c, 0, ONE)),
        3_000,
    );
    under(
        "pay (the post-commit action)",
        units(world.pay(&c, &members[5].pubkey(), 0)),
        ACTION_LIMIT / 4,
    );

    // The rest of the circle, then the end.
    for _ in 1..SEATS {
        world.round(&c, &[]);
    }
    assert_eq!(world.circle(&c).phase, PHASE_DONE);
    under("finish, 32 seats", units(world.finish(&c)), 8_000);
    under("record", units(world.record_seat(&c, 31)), 3_000);
}

#[test]
fn a_round_nobody_paid_fits_the_default_limit() {
    // The most work a settlement can have: all 32 seats unpaid, each
    // covered from its stake, then the pot shared 31 ways.
    let mut world = World::local();
    let t = Terms {
        stake: 500 * ONE,
        ..terms(1, world.now())
    };
    let (c, _) = big(&mut world, t);
    world.start(&c, [7; 32]).unwrap();
    world.activate(&c).unwrap();
    world.seal(&c).unwrap();
    world.at(opens_at(&world.circle(&c)));
    under("tick, open, nobody can pay", units(world.tick(&c)), 8_000);
    world.env.set_time(closes_at(&world.circle(&c)));
    under(
        "tick, settle, 32 seats covered",
        units(world.tick(&c)),
        20_000,
    );
    let circle = world.circle(&c);
    assert!(circle.seat.iter().all(|seat| seat.covered == 1));
}

#[test]
fn the_rollup_paths_fit_too() {
    let mut world = World::new();
    let real = world.env.load_delegation_program();
    if !real {
        world.env.load_mock_delegation_program();
    }
    world.env.load_mock_magic_program();
    for program in [acl::PERMISSION_PROGRAM_ID, HYDRA, vrf::VRF_PROGRAM_ID] {
        world.env.load_recorder(program);
    }
    let which = if real { "real" } else { "mock" };
    world.init(VALIDATOR).expect("init_config");
    world.env.enter_rollup(&[sponsor()]);
    world.init_ref().unwrap();
    world.refresh();
    let t = Terms {
        sealing: SEALING_TEE,
        ..terms(1, world.now())
    };
    let (c, members) = big(&mut world, t);
    world.start(&c, [1; 32]).unwrap();
    // The VRF program decides what its callback may spend; 200,000 is the
    // most it could be given without a budget of its own.
    under(
        "on_draw (draws 32 seats)",
        units(world.deliver_draw(&c, [2; 32])),
        12_000,
    );
    // `activate` delegates 7,600 bytes in two accounts. Clients ask for
    // 400,000 units all the same: the real delegation program on a cluster
    // may not be this build.
    under(
        &format!("activate, delegating ({which} delegation program)"),
        units(world.activate(&c)),
        DEFAULT_LIMIT,
    );
    world.env.enter_rollup(&[c, book(&c)]);
    under(
        "seal, Live and the permission",
        units(world.seal(&c)),
        30_000,
    );
    under("schedule", units(world.schedule(&c)), 30_000);
    world.fund(&c, &members, 5_000 * ONE);
    world.at(opens_at(&world.circle(&c)));
    under("tick, open (rollup)", units(world.tick(&c)), 8_000);
    world.env.set_time(closes_at(&world.circle(&c)));
    // With the commit CPI into the mock Magic program.
    under(
        "tick, settle and commit (mock Magic)",
        units(world.tick(&c)),
        25_000,
    );
    under(
        "request_withdrawal with its action (mock Magic)",
        units(world.withdraw(&members[0], &c, 0, ONE)),
        20_000,
    );
}
