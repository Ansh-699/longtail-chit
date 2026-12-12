#![cfg(feature = "runtime-tests")]
//! Fixtures for the TypeScript client (`clients/chit`): opcodes, error
//! codes, constants, layouts, PDAs, live account bytes with the values they
//! hold, vectors of the round maths, and every instruction, each taken from
//! a LiteSVM run in which it succeeded. `clients/chit/test` must reproduce
//! all of it byte for byte.
//!
//! ```sh
//! GENERATE_FIXTURES=1 cargo test -p chit --features runtime-tests --test abi_fixtures
//! ```
//! rewrites `clients/chit/fixtures/chit.json`; without the variable the
//! test fails when the committed file is stale.

mod common;
use chit::{
    circle::{MAX_DISCOUNT_BPS, MAX_LATE_BPS, MAX_PERIOD, MIN_PERIOD, MIN_WINDOW},
    round::{alt_worth, due_amount, split, BPS, SLOTS_PER_SECOND},
};
use common::*;
use core::mem::offset_of;
use serde_json::{json, Map, Value};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn key(bytes: &[u8; 32]) -> String {
    Address::new_from_array(*bytes).to_string()
}

/// 64-bit numbers travel as decimal strings: JSON numbers are doubles.
fn s(value: impl ToString) -> String {
    value.to_string()
}

fn pair(values: &[u64; TOKENS]) -> Value {
    json!([s(values[0]), s(values[1])])
}

fn ix_json(name: &str, ix: &Instruction) -> Value {
    let accounts: Vec<Value> = ix
        .accounts
        .iter()
        .map(|m| json!([m.pubkey.to_string(), m.is_signer, m.is_writable]))
        .collect();
    json!({"name": name, "data": hex(&ix.data), "accounts": accounts})
}

/// The last instruction the world sent to the program.
fn last(world: &World) -> Instruction {
    world.env.sent.last().expect("an instruction").clone()
}

macro_rules! layout {
    ($t:ty, $disc:expr, $($field:ident),+ $(,)?) => {{
        let mut fields = Map::new();
        $( fields.insert(stringify!($field).into(), json!(offset_of!($t, $field))); )+
        json!({"size": size_of::<$t>(), "disc": $disc, "fields": fields})
    }};
}

/// Every error of the program. The match has no wildcard, so a new variant
/// does not compile until it is added here and to the list below.
fn error_name(error: Error) -> &'static str {
    match error {
        Error::InvalidInstruction => "InvalidInstruction",
        Error::Unauthorized => "Unauthorized",
        Error::Paused => "Paused",
        Error::InvalidTerms => "InvalidTerms",
        Error::InvalidAmount => "InvalidAmount",
        Error::InsufficientFunds => "InsufficientFunds",
        Error::CircleNotForming => "CircleNotForming",
        Error::CircleFull => "CircleFull",
        Error::NotEligible => "NotEligible",
        Error::AlreadyWon => "AlreadyWon",
        Error::RoundNotOpen => "RoundNotOpen",
        Error::TooEarly => "TooEarly",
        Error::DueNotPaid => "DueNotPaid",
        Error::BidTooHigh => "BidTooHigh",
        Error::StaleRef => "StaleRef",
        Error::AltRefused => "AltRefused",
        Error::SgtRequired => "SgtRequired",
        Error::HasDefault => "HasDefault",
        Error::NothingOwed => "NothingOwed",
        Error::NotClosed => "NotClosed",
        Error::NotActive => "NotActive",
        Error::RevealMismatch => "RevealMismatch",
        Error::NotSealed => "NotSealed",
        Error::RecordsPending => "RecordsPending",
        Error::StillOwed => "StillOwed",
    }
}

const ERRORS: [Error; 25] = [
    Error::InvalidInstruction,
    Error::Unauthorized,
    Error::Paused,
    Error::InvalidTerms,
    Error::InvalidAmount,
    Error::InsufficientFunds,
    Error::CircleNotForming,
    Error::CircleFull,
    Error::NotEligible,
    Error::AlreadyWon,
    Error::RoundNotOpen,
    Error::TooEarly,
    Error::DueNotPaid,
    Error::BidTooHigh,
    Error::StaleRef,
    Error::AltRefused,
    Error::SgtRequired,
    Error::HasDefault,
    Error::NothingOwed,
    Error::NotClosed,
    Error::NotActive,
    Error::RevealMismatch,
    Error::NotSealed,
    Error::RecordsPending,
    Error::StillOwed,
];

fn opcodes() -> Value {
    json!({
        "initConfig": INIT_CONFIG, "setConfig": SET_CONFIG, "attest": ATTEST,
        "createCircle": CREATE_CIRCLE, "join": JOIN, "guarantee": GUARANTEE, "leave": LEAVE,
        "start": START, "onDraw": ON_DRAW, "activate": ACTIVATE, "deposit": DEPOSIT,
        "openSession": OPEN_SESSION, "closeSession": CLOSE_SESSION, "initRef": INIT_REF,
        "postRef": POST_REF, "seal": SEAL, "credit": CREDIT, "payDue": PAY_DUE,
        "placeBid": PLACE_BID, "revealBid": REVEAL_BID, "tick": TICK,
        "requestWithdrawal": REQUEST_WITHDRAWAL, "finish": FINISH, "pay": PAY, "record": RECORD,
        "closeCircle": CLOSE_CIRCLE, "cancel": CANCEL, "schedule": SCHEDULE,
        "closeReceipt": CLOSE_RECEIPT,
    })
}

fn constants() -> Value {
    let text = |seed: &[u8]| String::from_utf8(seed.to_vec()).unwrap();
    json!({
        "seeds": {
            "config": text(CONFIG_SEED), "sponsor": text(SPONSOR_SEED), "record": text(RECORD_SEED),
            "receipt": text(RECEIPT_SEED), "vault": text(VAULT_SEED), "circle": text(CIRCLE_SEED),
            "book": text(BOOK_SEED), "bids": text(BIDS_SEED), "ref": text(REF_SEED),
            "live": text(LIVE_SEED),
        },
        "crankSeed": hex(&CRANK_SEED),
        "maxSeats": MAX_SEATS, "minSeats": MIN_SEATS, "tokens": TOKENS,
        "noSeat": NO_SEAT, "noAlt": NO_ALT,
        "pause": {"circles": PAUSE_CIRCLES, "deposits": PAUSE_DEPOSITS, "payouts": PAUSE_PAYOUTS},
        "status": {
            "forming": STATUS_FORMING, "drawn": STATUS_DRAWN, "active": STATUS_ACTIVE,
            "closed": STATUS_CLOSED, "cancelled": STATUS_CANCELLED,
        },
        "phase": {"settled": PHASE_SETTLED, "open": PHASE_OPEN, "done": PHASE_DONE},
        "mode": {"auction": MODE_AUCTION, "lottery": MODE_LOTTERY},
        "sealing": {"tee": SEALING_TEE, "commitReveal": SEALING_COMMIT_REVEAL},
        "circleFlags": {"practice": CIRCLE_PRACTICE, "unwound": CIRCLE_UNWOUND},
        "seatStatus": {"vacant": SEAT_VACANT, "active": SEAT_ACTIVE, "defaulted": SEAT_DEFAULTED},
        "tier": {"new": TIER_NEW, "established": TIER_ESTABLISHED},
        "seatFlags": {"recorded": SEAT_RECORDED, "forced": SEAT_FORCED},
        "receiptKind": {"member": RECEIPT_MEMBER, "guarantor": RECEIPT_GUARANTOR},
        "refSlots": REF_SLOTS, "unitSlots": UNIT_SLOTS, "refRefuse": REF_REFUSE,
        "maxRefAge": MAX_REF_AGE, "priceScale": s(PRICE_SCALE), "bps": BPS,
        "action": {"pay": ACTION_PAY, "bid": ACTION_BID, "withdraw": ACTION_WITHDRAW, "all": ALL_ACTIONS},
        "maxSessionSeconds": MAX_SESSION_SECONDS,
        "maxDiscountBps": MAX_DISCOUNT_BPS, "maxLateBps": MAX_LATE_BPS,
        "minPeriod": MIN_PERIOD, "maxPeriod": MAX_PERIOD, "minWindow": MIN_WINDOW,
        "circlePrefund": s(CIRCLE_PREFUND), "slotsPerSecond": SLOTS_PER_SECOND,
        "minStall": MIN_STALL,
    })
}

fn layouts() -> Value {
    json!({
        "Config": layout!(Config, "CHITCONF", pause, admin, reporter, attester, validator,
            usdc_mint, practice_mint, alt_mints),
        "Record": layout!(Record, "CHITRECD", circles_done, rounds_on_time, rounds_late, covered,
            defaults, wallet, sgt_mint),
        "Receipt": layout!(Receipt, "CHITRCPT", kind, seat, circle, wallet, deposited, paid),
        "Circle": layout!(Circle, "CHITCIRC", status, phase, mode, sealing, seats, seats_max, round,
            rounds, last_winner, flags, vault_bumps, unit, max_discount_bps, late_bps,
            holdback_bps, holdback_new_bps, last_discount_bps, alt_index, order, organiser, mint,
            alt_mint, id, contribution_units, stake, guaranteed, period, window, on_time,
            start_at, round_open_at, fill_deadline, pot, carry, discounts, seal_nonce, crank_nonce,
            seat),
        "Sponsor": layout!(Sponsor, "CHITSPON", ref_nonce),
        "Seat": layout!(Seat, "", member, guarantor, bal, credited, withdrawn, held, release,
            stake, guarantee, paid_total, won, paid_round, status, tier, on_time, late, covered,
            flags),
        "Book": layout!(Book, "CHITBOOK", round, count, circle, entries),
        "Entry": layout!(Entry, "", value, at, commit),
        "Ref": layout!(Ref, "CHITREF_", slots),
        "RefSlot": layout!(RefSlot, "", px, flags),
        "Live": layout!(Live, "CHITLIVE", round, circle, due, alt_px),
    })
}

fn config_values(c: &Config) -> Value {
    json!({
        "pause": c.pause, "admin": key(&c.admin), "reporter": key(&c.reporter),
        "attester": key(&c.attester), "validator": key(&c.validator),
        "usdcMint": key(&c.usdc_mint), "practiceMint": key(&c.practice_mint),
        "altMints": [key(&c.alt_mints[0]), key(&c.alt_mints[1])],
    })
}

fn sponsor_values(s: &Sponsor) -> Value {
    json!({ "refNonce": hex(&s.ref_nonce) })
}

fn record_values(r: &Record) -> Value {
    json!({
        "circlesDone": r.circles_done, "roundsOnTime": r.rounds_on_time,
        "roundsLate": r.rounds_late, "covered": r.covered, "defaults": r.defaults,
        "wallet": key(&r.wallet), "sgtMint": key(&r.sgt_mint),
    })
}

fn receipt_values(r: &Receipt) -> Value {
    json!({
        "kind": r.kind, "seat": r.seat, "circle": key(&r.circle), "wallet": key(&r.wallet),
        "deposited": pair(&r.deposited), "paid": pair(&r.paid),
    })
}

fn seat_values(seat: &Seat) -> Value {
    json!({
        "member": key(&seat.member), "guarantor": key(&seat.guarantor),
        "bal": pair(&seat.bal), "credited": pair(&seat.credited),
        "withdrawn": pair(&seat.withdrawn), "held": pair(&seat.held),
        "release": pair(&seat.release), "stake": s(seat.stake), "guarantee": s(seat.guarantee),
        "paidTotal": s(seat.paid_total), "won": seat.won, "paidRound": seat.paid_round,
        "status": seat.status, "tier": seat.tier, "onTime": seat.on_time, "late": seat.late,
        "covered": seat.covered, "flags": seat.flags,
    })
}

fn circle_values(c: &Circle) -> Value {
    let seats: Vec<Value> = c.seat[..c.seats_max as usize]
        .iter()
        .map(seat_values)
        .collect();
    json!({
        "status": c.status, "phase": c.phase, "mode": c.mode, "sealing": c.sealing,
        "seats": c.seats, "seatsMax": c.seats_max, "round": c.round, "rounds": c.rounds,
        "lastWinner": c.last_winner, "flags": c.flags, "vaultBumps": c.vault_bumps,
        "unit": c.unit, "maxDiscountBps": c.max_discount_bps, "lateBps": c.late_bps,
        "holdbackBps": c.holdback_bps, "holdbackNewBps": c.holdback_new_bps,
        "lastDiscountBps": c.last_discount_bps, "altIndex": c.alt_index,
        "order": c.order.to_vec(), "organiser": key(&c.organiser), "mint": key(&c.mint),
        "altMint": key(&c.alt_mint), "id": s(c.id),
        "contributionUnits": s(c.contribution_units), "stake": s(c.stake),
        "guaranteed": s(c.guaranteed), "period": s(c.period), "window": s(c.window),
        "onTime": s(c.on_time), "startAt": s(c.start_at), "roundOpenAt": s(c.round_open_at),
        "fillDeadline": s(c.fill_deadline), "pot": pair(&c.pot), "carry": pair(&c.carry),
        "discounts": c.discounts.to_vec(), "sealNonce": hex(&c.seal_nonce),
        "crankNonce": hex(&c.crank_nonce), "seat": seats,
    })
}

fn book_values(b: &Book) -> Value {
    let entries: Vec<Value> = b
        .entries
        .iter()
        .map(|e| json!({"value": s(e.value), "at": s(e.at), "commit": hex(&e.commit)}))
        .collect();
    json!({"round": b.round, "count": b.count, "circle": key(&b.circle), "entries": entries})
}

fn ref_values(r: &Ref) -> Value {
    let slots: Vec<Value> = r
        .slots
        .iter()
        .map(|slot| {
            json!({
                "value": s(slot.px.value), "confidence": s(slot.px.confidence),
                "publishTime": s(slot.px.publish_time), "sequence": s(slot.px.sequence),
                "flags": slot.flags,
            })
        })
        .collect();
    json!({"slots": slots})
}

fn live_values(l: &Live) -> Value {
    json!({"round": l.round, "circle": key(&l.circle), "due": s(l.due), "altPx": s(l.alt_px)})
}

fn sample(world: &World, address: &Address, values: Value) -> Value {
    json!({"address": address.to_string(), "hex": hex(&world.env.data(address)), "values": values})
}

fn terms_json(t: &Terms) -> Value {
    json!({
        "id": s(t.id), "unit": t.unit, "seatsMax": t.seats_max, "mode": t.mode,
        "sealing": t.sealing, "altIndex": t.alt_index,
        "contributionUnits": s(t.contribution_units), "stake": s(t.stake),
        "period": s(t.period), "window": s(t.window), "onTime": s(t.on_time),
        "fillDeadline": s(t.fill_deadline), "maxDiscountBps": t.max_discount_bps,
        "lateBps": t.late_bps, "holdbackBps": t.holdback_bps,
        "holdbackNewBps": t.holdback_new_bps,
    })
}

/// The round maths the app shows before a member signs, from the program's
/// own functions.
fn vectors() -> Value {
    let commitments: Vec<Value> = [
        (1_200u16, [0x11u8; 32], 0u8),
        (0, [0; 32], 31),
        (4_000, [0xAB; 32], 7),
    ]
    .iter()
    .map(|(bps, salt, seat)| {
        json!({
            "discountBps": bps, "salt": hex(salt), "seat": seat,
            "commit": hex(&commitment(*bps, salt, *seat)),
        })
    })
    .collect();
    let splits: Vec<Value> = [
        (400_000_000u64, 2_500u16, 3u32),
        (1_000, 1_000, 3),
        (1_000, 3_000, 0),
        (3_199_999_999, 4_000, 31),
        (u64::MAX, 4_000, 31),
        (0, 500, 4),
    ]
    .iter()
    .map(|&(pot, bps, others)| {
        let parts = split(pot, bps, others);
        json!({
            "pot": s(pot), "discountBps": bps, "others": others, "payout": s(parts.payout),
            "share": s(parts.share), "carry": s(parts.carry),
        })
    })
    .collect();
    let dues: Vec<Value> = [
        (100_000_000u64, USD_PX),
        (5_000_000_000, INR_PX),
        (1_000, 100_000 * USD_PX),
        (1, INR_PX),
        (100_000_000, 0),
        (u64::MAX, i64::MAX),
    ]
    .iter()
    .map(|&(units, value)| {
        json!({
            "contributionUnits": s(units), "unitValue": s(value),
            "due": due_amount(units, value).ok().map(s),
        })
    })
    .collect();
    let alts: Vec<Value> = [
        (DUE, ALT_PX as u64),
        (1, 333_333_333_333),
        (105_000_000, 19_999_999_999),
        (DUE, 0),
        (u64::MAX, 1),
    ]
    .iter()
    .map(|&(amount, px)| {
        json!({
            "amount": s(amount), "altPx": s(px), "altAmount": alt_amount(amount, px).ok().map(s),
            "worth": s(alt_worth(amount, px)),
        })
    })
    .collect();
    let fees: Vec<Value> = [(DUE, 500u16), (DUE, 0), (99, 2_000), (u64::MAX, 2_000)]
        .iter()
        .map(|&(due, bps)| json!({"due": s(due), "lateBps": bps, "fee": s(late_fee(due, bps))}))
        .collect();
    let ticks: Vec<Value> = [20i64, 40, 400, 86_400]
        .iter()
        .map(|&window| json!({"window": window, "seconds": tick_seconds(window)}))
        .collect();
    json!({
        "commitments": commitments, "splits": splits, "dues": dues, "alts": alts,
        "lateFees": fees, "tickSeconds": ticks,
    })
}

fn build() -> Value {
    let mut world = World::new();
    world.env.load_mock_delegation_program();
    world.env.load_mock_magic_program();
    for program in [acl::PERMISSION_PROGRAM_ID, HYDRA, vrf::VRF_PROGRAM_ID] {
        world.env.load_recorder(program);
    }
    let mut ixs: Vec<Value> = vec![];
    let mut samples = Map::new();
    macro_rules! rec {
        ($name:expr) => {
            ixs.push(ix_json($name, &last(&world)))
        };
    }

    // ---- setup ----
    world.init(VALIDATOR).unwrap();
    rec!("initConfig");
    let pause = PAUSE_DEPOSITS | PAUSE_PAYOUTS;
    world.pause(pause);
    rec!("setConfig");
    samples.insert(
        "config".into(),
        sample(&world, &config(), config_values(&world.env.get(&config()))),
    );
    world.pause(0);
    world.env.enter_rollup(&[sponsor()]);
    world.init_ref().unwrap();
    rec!("initRef");
    samples.insert(
        "sponsor".into(),
        sample(
            &world,
            &sponsor(),
            sponsor_values(&world.env.get(&sponsor())),
        ),
    );
    world.refresh();
    rec!("postRef");
    let post_time = world.now();
    samples.insert(
        "ref".into(),
        sample(
            &world,
            &world.reference(),
            ref_values(&world.env.get(&world.reference())),
        ),
    );

    // ---- circle 1: three seats, commit and reveal, accepts the other token ----
    let t = Terms {
        seats_max: 3,
        alt_index: 0,
        ..terms(1, world.now())
    };
    let organiser = world.wallet(2_000 * ONE);
    let o = organiser.pubkey();
    world.attest(&o);
    rec!("attest");
    world.create_circle(&organiser, &t, USDC).unwrap();
    rec!("createCircle");
    let c = circle_pda(&o, t.id);
    let (m1, m2) = (world.member(2_000 * ONE), world.member(2_000 * ONE));
    world.join(&organiser, &c).unwrap();
    rec!("join");
    world.join(&m1, &c).unwrap();
    world.join(&m2, &c).unwrap();
    let guarantor = world.wallet(500 * ONE);
    world
        .guarantee_for(&guarantor, &c, 1, 20 * ONE, Some(m1.pubkey()))
        .unwrap();
    rec!("firstGuarantee");
    world.guarantee(&guarantor, &c, 1, 20 * ONE).unwrap();
    rec!("guarantee");
    world.leave(&m2, &c).unwrap();
    rec!("leave");
    world.join(&m2, &c).unwrap();
    let start_seed = [9u8; 32];
    world.start(&c, start_seed).unwrap();
    rec!("start");
    world.deliver_draw(&c, [2; 32]).unwrap();
    world.in_seat_order(&c);
    world.activate(&c).unwrap();
    rec!("activate");
    world.deposit(&organiser, &c, 0, 500 * ONE).unwrap();
    rec!("deposit");
    world.deposit(&m1, &c, 0, 500 * ONE).unwrap();
    world.deposit(&m2, &c, 0, 500 * ONE).unwrap();
    world.env.mint_to(&ALT, &m2.pubkey(), 50_000 * ONE);
    world.deposit(&m2, &c, 1, 20_000 * ONE).unwrap();
    let session_key = world.env.funded(Keypair::new_from_array([21; 32]));
    let sk = session_key.pubkey();
    let session_pda = session(&o, &sk);
    let expires = world.now() + 3_600;
    world
        .open_session(&organiser, &sk, expires, ALL_ACTIONS)
        .unwrap();
    rec!("openSession");

    world.env.enter_rollup(&[c]);
    world.seal(&c).unwrap();
    rec!("seal");
    let seal_nonce = world.seal_nonce(&c);
    world.schedule(&c).unwrap();
    rec!("schedule");
    let crank_nonce = world.circle(&c).crank_nonce;
    world.credit(&c, &m1.pubkey()).unwrap();
    rec!("credit");
    world.credit(&c, &m2.pubkey()).unwrap();
    // Round 1 opens before the organiser's deposit is credited, so its
    // session key pays by hand, bids, reveals and asks for a withdrawal.
    world.open(&c);
    rec!("tick");
    samples.insert(
        "live".into(),
        sample(&world, &world.live_of(&c), live_values(&world.live(&c))),
    );
    world
        .pay_due_as(&session_key, &o, &c, 0, DUE, Some(session_pda))
        .unwrap();
    rec!("payDue");
    let (bid_bps, bid_salt) = (1_200u16, [0x11u8; 32]);
    let commit = commitment(bid_bps, &bid_salt, 0);
    world
        .commit_bid_as(&session_key, &c, 0, commit, Some(session_pda))
        .unwrap();
    rec!("placeBid");
    samples.insert(
        "book".into(),
        sample(&world, &world.book_of(&c), book_values(&world.book(&c))),
    );
    world.env.set_time(reveals_at(&world.circle(&c)));
    world
        .reveal_bid_as(&session_key, &c, 0, bid_bps, bid_salt, Some(session_pda))
        .unwrap();
    rec!("revealBid");
    world.settle(&c);
    world
        .withdraw_as(&session_key, &o, &c, 0, 25 * ONE, Some(session_pda))
        .unwrap();
    rec!("requestWithdrawal");
    samples.insert(
        "circle".into(),
        sample(&world, &c, circle_values(&world.circle(&c))),
    );
    world.env.leave_rollup(&[c]);
    world.pay(&c, &o, 0).unwrap();
    rec!("pay");
    samples.insert(
        "receipt".into(),
        sample(
            &world,
            &receipt(&c, &o),
            receipt_values(&world.receipt(&c, &o)),
        ),
    );
    world.env.enter_rollup(&[c]);
    world.round(&c, &[]);
    world.round(&c, &[]);
    world.finish(&c).unwrap();
    rec!("finish");
    world.env.leave_rollup(&[c]);
    world
        .env
        .mock_undelegate(&c, &[CIRCLE_SEED, o.as_ref(), &t.id.to_le_bytes()])
        .unwrap();
    for wallet in [o, m1.pubkey(), m2.pubkey(), guarantor.pubkey()] {
        for k in 0..TOKENS as u8 {
            world.pay(&c, &wallet, k).unwrap();
        }
    }
    world.record_seat(&c, 0).unwrap();
    rec!("record");
    world.record_seat(&c, 1).unwrap();
    world.record_seat(&c, 2).unwrap();
    samples.insert(
        "record".into(),
        sample(&world, &record(&o), record_values(&world.record(&o))),
    );
    world.close_receipt(&m1, &c).unwrap();
    rec!("closeReceipt");
    world.close_circle_as(&organiser, &c).unwrap();
    rec!("closeCircle");
    world.close_session(&organiser, &sk).unwrap();
    rec!("closeSession");

    // ---- circle 2: plain bids into a sealed book ----
    let tee_terms = Terms {
        seats_max: 3,
        sealing: SEALING_TEE,
        ..terms(2, world.now())
    };
    let (tee, tee_members) = world.forming(&tee_terms, USDC, 1_000 * ONE);
    world.start(&tee, [3; 32]).unwrap();
    world.deliver_draw(&tee, [4; 32]).unwrap();
    world.in_seat_order(&tee);
    world.activate(&tee).unwrap();
    world.env.enter_rollup(&[tee]);
    world.seal(&tee).unwrap();
    rec!("sealTee");
    // The permission program is a recorder here: write what it would have.
    let mut permission = vec![0u8; acl::EphemeralPermission::size_of(0)];
    permission[2..34].copy_from_slice(world.book_of(&tee).as_ref());
    permission[34] = 1;
    world.env.install(
        permission_address(&world.book_of(&tee)),
        permission,
        acl::PERMISSION_PROGRAM_ID,
    );
    world.fund(&tee, &tee_members, 300 * ONE);
    world.open(&tee);
    world.plain_bid(&tee_members[1], &tee, 700).unwrap();
    rec!("placeBidPlain");

    // ---- circle 3: never fills ----
    let lonely_terms = terms(3, world.now());
    let lonely = world.member(100 * ONE);
    world.create_circle(&lonely, &lonely_terms, USDC).unwrap();
    let cancelled = circle_pda(&lonely.pubkey(), 3);
    world.join(&lonely, &cancelled).unwrap();
    world.env.set_time(lonely_terms.fill_deadline + 1);
    world.cancel(&cancelled).unwrap();
    rec!("cancel");

    // ---- local mode: the same instructions without the rollup tails ----
    let mut local = World::local();
    ixs.push(ix_json("initConfigLocal", &local.env.sent[0]));
    let local_terms = terms(1, local.now());
    let (lc, lm) = local.forming(&local_terms, USDC, 1_000 * ONE);
    local.start(&lc, start_seed).unwrap();
    ixs.push(ix_json("startLocal", &last(&local)));
    local.in_seat_order(&lc);
    local.activate(&lc).unwrap();
    ixs.push(ix_json("activateLocal", &last(&local)));
    local.seal(&lc).unwrap();
    ixs.push(ix_json("sealLocal", &last(&local)));
    local.fund(&lc, &lm, 500 * ONE);
    local.open(&lc);
    ixs.push(ix_json("tickLocal", &last(&local)));
    // A bid into the mainnet book, as local mode has it.
    let local_seat = local.seat_index(&lc, &lm[1].pubkey());
    local.commit_bid(&lm[1], &lc, 400).unwrap();
    ixs.push(ix_json("placeBidLocal", &last(&local)));
    local.env.set_time(reveals_at(&local.circle(&lc)));
    local.reveal_bid(&lm[1], &lc, 400).unwrap();
    ixs.push(ix_json("revealBidLocal", &last(&local)));
    local.withdraw(&lm[0], &lc, 0, ONE).unwrap();
    ixs.push(ix_json("requestWithdrawalLocal", &last(&local)));
    local.settle(&lc);
    for _ in 0..3 {
        local.round(&lc, &[]);
    }
    local.finish(&lc).unwrap();
    ixs.push(ix_json("finishLocal", &last(&local)));

    let errors: Map<String, Value> = ERRORS
        .iter()
        .map(|e| (error_name(*e).to_string(), json!(*e as u32)))
        .collect();
    let pdas = json!({
        "config": config().to_string(),
        "sponsor": sponsor().to_string(),
        "ref": world.reference().to_string(),
        "record": record(&o).to_string(),
        "circle": c.to_string(),
        "book": book(&c).to_string(),
        "bids": bids_at(&c, &seal_nonce).to_string(),
        "live": live_at(&c, &seal_nonce).to_string(),
        "receipt": receipt(&c, &o).to_string(),
        "vault": vault(&c, &USDC).to_string(),
        "altVault": vault(&c, &ALT).to_string(),
        "session": session_pda.to_string(),
        "crank": crank_at(&c, &crank_nonce).to_string(),
        "permission": permission_address(&bids_at(&c, &seal_nonce)).to_string(),
        "programIdentity": Address::new_from_array(PROGRAM_IDENTITY.0).to_string(),
        "vrfCallbackSigner": VRF_CALLBACK_SIGNER.to_string(),
        "vrfProgram": vrf::VRF_PROGRAM_ID.to_string(),
        "vrfQueue": vrf::DEFAULT_QUEUE.to_string(),
        "slotHashes": slot_hashes().to_string(),
        "hydraProgram": HYDRA.to_string(),
        "permissionProgram": acl::PERMISSION_PROGRAM_ID.to_string(),
    });
    let inputs = json!({
        "admin": world.admin().to_string(),
        "reporter": world.reporter.pubkey().to_string(),
        "attester": world.attester.pubkey().to_string(),
        "validator": key(&VALIDATOR),
        "usdcMint": USDC.to_string(),
        "practiceMint": PRACTICE.to_string(),
        "altMint": ALT.to_string(),
        "pause": pause,
        "organiser": o.to_string(),
        "sealNonce": hex(&seal_nonce),
        "crankNonce": hex(&crank_nonce),
        "refNonce": hex(&world.ref_nonce()),
        "member1": m1.pubkey().to_string(),
        "member2": m2.pubkey().to_string(),
        "guarantor": guarantor.pubkey().to_string(),
        "sgtMint": key(&[0x51; 32]),
        "terms": terms_json(&t),
        "guarantee": {"seat": 1, "amount": s(20 * ONE)},
        "startSeed": hex(&start_seed),
        "deposit": {"k": 0, "amount": s(500 * ONE)},
        "sessionKey": sk.to_string(),
        "sessionExpiresAt": s(expires),
        "postRef": {
            "slot": UNIT_SLOTS, "value": s(ALT_PX), "confidence": "0",
            "publishTime": s(post_time), "flags": 0,
        },
        "payDue": {"k": 0, "maxAmount": s(DUE)},
        "bid": {"seat": 0, "discountBps": bid_bps, "salt": hex(&bid_salt), "commit": hex(&commit)},
        "withdrawal": {"k": 0, "amount": s(25 * ONE)},
        "tee": {
            "circle": tee.to_string(), "member": tee_members[1].pubkey().to_string(),
            "seat": 1, "discountBps": 700, "sealNonce": hex(&world.seal_nonce(&tee)),
        },
        "cancelled": cancelled.to_string(),
        "local": {
            "admin": local.admin().to_string(),
            "circle": lc.to_string(),
            "sealNonce": hex(&local.seal_nonce(&lc)),
            "refNonce": hex(&local.ref_nonce()),
            "member": lm[0].pubkey().to_string(),
            "withdrawal": {"k": 0, "amount": s(ONE)},
            "bidder": lm[1].pubkey().to_string(),
            "bid": {
                "seat": local_seat, "discountBps": 400, "salt": hex(&salt(local_seat)),
                "commit": hex(&commitment(400, &salt(local_seat), local_seat)),
            },
        },
    });
    json!({
        "programId": ID.to_string(),
        "opcodes": opcodes(),
        "errors": errors,
        "constants": constants(),
        "layouts": layouts(),
        "inputs": inputs,
        "pdas": pdas,
        "samples": samples,
        "vectors": vectors(),
        "instructions": ixs,
    })
}

#[test]
fn client_fixtures_are_current() {
    let json = serde_json::to_string_pretty(&build()).unwrap() + "\n";
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../clients/chit/fixtures/chit.json");
    if std::env::var("GENERATE_FIXTURES").is_ok() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, json).unwrap();
        return;
    }
    let committed = std::fs::read_to_string(&path).expect("run with GENERATE_FIXTURES=1 first");
    assert!(
        committed == json,
        "clients/chit/fixtures/chit.json is stale: rerun with GENERATE_FIXTURES=1"
    );
}
