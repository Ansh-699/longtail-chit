#![cfg(feature = "runtime-tests")]
//! Rollup mode in LiteSVM: every path that only runs when the config names
//! a validator. The sponsor and the circle are delegated; the book of bids,
//! `Ref` and `Live` are ephemeral accounts; a settlement commits the circle; a
//! withdrawal commits it with an action that pays on mainnet; the finish
//! commits and undelegates; the VRF request, the private permission and
//! the crank are asked for.
//!
//! LiteSVM has no rollup and none of MagicBlock's programs, so:
//!
//! * Delegation runs against the REAL delegation program when its binary
//!   is found (`DLP_SO`, or `target/deploy/dlp.so` here or in rollup-kit);
//!   those tests print a notice and pass when it is not. The same checks
//!   always run against rollup-kit's mock delegation program.
//! * Commits and ephemeral accounts go to rollup-kit's mock Magic program,
//!   which records what it was sent. Each call is compared with the
//!   official crate's own serialisation.
//! * The VRF, permission and Hydra programs are recorders: they accept any
//!   call and log it. The test delivers the draw itself, as a transaction
//!   whose signatures LiteSVM is told not to check, because only the VRF
//!   program can sign for its callback identity.
//! * One ledger plays both layers: `enter_rollup` shows delegated accounts
//!   the way the rollup does, `leave_rollup` the way mainnet does.
//!
//! None of this shows what a real rollup does with what it is sent.

mod common;
use chit::config::SPONSOR_LAMPORTS;
use common::*;
use rollup_kit::magicblock::{
    encode_commit, fee_vault_address, ACTION_COMPUTE_UNITS, ACTION_ESCROW_INDEX,
};
use rollup_kit_test::magic::args::{
    ActionArgs, BaseActionArgs, CommitAndUndelegateArgs, CommitTypeArgs, MagicIntentBundleArgs,
    ShortAccountMeta, UndelegateTypeArgs,
};

#[derive(Clone, Copy, PartialEq)]
enum Dlp {
    Real,
    Mock,
}

/// The program with a delegation program, the mock Magic program and the
/// recorders, initialised for `VALIDATOR`. `None` when the real delegation
/// binary is asked for and missing.
fn bare(dlp: Dlp) -> Option<World> {
    let mut world = World::new();
    match dlp {
        Dlp::Real => {
            if !world.env.load_delegation_program() {
                eprintln!(
                    "skipped: no delegation program binary (set DLP_SO, see rollup-kit README)"
                );
                return None;
            }
        }
        Dlp::Mock => world.env.load_mock_delegation_program(),
    }
    world.env.load_mock_magic_program();
    for program in [acl::PERMISSION_PROGRAM_ID, HYDRA, vrf::VRF_PROGRAM_ID] {
        world.env.load_recorder(program);
    }
    world.init(VALIDATOR).expect("init_config in rollup mode");
    Some(world)
}

/// [`bare`], with the reference created in the rollup and every price posted.
fn world(dlp: Dlp) -> Option<World> {
    let mut world = bare(dlp)?;
    world.env.enter_rollup(&[sponsor()]);
    world.init_ref().expect("init_ref in rollup mode");
    world.refresh();
    Some(world)
}

/// A full circle, drawn through the callback, in seat order, delegated and
/// shown as the rollup sees it; not sealed.
fn delegated(world: &mut World, t: &Terms, funds: u64) -> (Address, Vec<Keypair>) {
    let (c, members) = world.forming(t, USDC, funds);
    world.start(&c, [1; 32]).expect("start");
    world.deliver_draw(&c, [2; 32]).expect("on_draw");
    world.in_seat_order(&c);
    world.activate(&c).expect("activate");
    world.env.enter_rollup(&[c]);
    (c, members)
}

/// A commit and reveal circle of four running in the rollup against the
/// mock delegation program: sealed, every member with 500 credited.
fn running() -> (World, Address, Vec<Keypair>) {
    let mut world = world(Dlp::Mock).expect("the mocks are always there");
    let t = terms(1, world.now());
    let (c, members) = delegated(&mut world, &t, 1_000 * ONE);
    world.seal(&c).expect("seal");
    world.fund(&c, &members, 500 * ONE);
    (world, c, members)
}

fn keys(members: &[Keypair]) -> Vec<Address> {
    members.iter().map(|m| m.pubkey()).collect()
}

fn seen(call: &MagicCall) -> Vec<(Address, bool, bool)> {
    call.accounts
        .iter()
        .map(|a| (a.address, a.is_signer, a.is_writable))
        .collect()
}

fn pk(address: &Address) -> magic::Pubkey {
    magic::Pubkey::new_from_array(address.to_bytes())
}

fn schedule_bytes(bundle: MagicIntentBundleArgs) -> Vec<u8> {
    bincode::serialize(&MagicBlockInstruction::ScheduleIntentBundle(bundle)).unwrap()
}

/// What the Magic program must see as accounts 0..3 of every commit: the
/// circle pays its own commit fees and signs for them.
#[track_caller]
fn assert_commit_accounts(call: &MagicCall, c: &Address) {
    let [payer, context, vault, ..] = &call.accounts[..] else {
        panic!("a commit has at least three accounts");
    };
    assert_eq!(
        (
            payer.address,
            payer.is_signer,
            payer.is_writable,
            payer.owner
        ),
        (*c, true, true, ID),
        "the circle signs and pays, as the rollup shows it"
    );
    assert_eq!(
        (context.address, context.is_writable),
        (MAGIC_CONTEXT, true)
    );
    assert_eq!(
        (vault.address, vault.is_writable),
        (fee_vault_address(&VALIDATOR), true)
    );
}

fn rent(world: &World, len: usize) -> u64 {
    world.env.svm.minimum_balance_for_rent_exemption(len)
}

// ---- setup ----

fn the_sponsor_is_delegated(dlp: Dlp) {
    let Some(world) = bare(dlp) else { return };
    assert!(world.env.is_delegated(&sponsor()));
    assert_eq!(
        world.env.owner(&config()),
        Some(ID),
        "the config stays on mainnet"
    );
    let state = world.env.get::<Config>(&config());
    assert!(state.rollup());
    assert_eq!(state.validator, VALIDATOR);
    // Delegation keeps the account's bytes and what it carries into the
    // rollup: the rent of `Ref`, twice.
    let state = world.env.get::<Sponsor>(&sponsor());
    assert_eq!((state.disc, state.version), (*b"CHITSPON", 1));
    assert_eq!(
        world.env.lamports(&sponsor()),
        rent(&world, size_of::<Sponsor>()) + SPONSOR_LAMPORTS
    );
    assert_eq!(SPONSOR_LAMPORTS, 2 * (1_040 + 60) * 32);
}

#[test]
fn init_config_delegates_the_sponsor_to_the_real_delegation_program() {
    the_sponsor_is_delegated(Dlp::Real);
}

#[test]
fn init_config_delegates_the_sponsor_to_the_mock_delegation_program() {
    the_sponsor_is_delegated(Dlp::Mock);
}

#[test]
fn init_config_refuses_a_wrong_delegation_tail() {
    let mut world = World::new();
    world.env.load_mock_delegation_program();
    let good = world.init_ix(VALIDATOR);
    let send = |world: &mut World, accounts: Vec<AccountMeta>| {
        world.env.send_payer(Instruction {
            accounts,
            ..good.clone()
        })
    };
    // No tail, or a short one.
    assert_err(
        send(&mut world, good.accounts[..5].to_vec()),
        ProgramError::NotEnoughAccountKeys,
    );
    assert_err(
        send(&mut world, good.accounts[..9].to_vec()),
        ProgramError::NotEnoughAccountKeys,
    );
    // Some other account as the buffer, the delegation program or this one.
    for (index, wrong) in [(5, w(config())), (8, r(SYSTEM)), (9, r(SYSTEM))] {
        let mut bad = good.accounts.clone();
        bad[index] = wrong;
        assert_err(send(&mut world, bad), KitError::MagicBlockInvalidAccount);
    }
    assert!(!world.env.exists(&config()) && !world.env.exists(&sponsor()));
    world
        .init(VALIDATOR)
        .expect("init_config with the right tail");
    assert!(world.env.is_delegated(&sponsor()));
}

#[test]
fn the_reference_is_an_ephemeral_account_paid_by_the_sponsor() {
    let mut world = bare(Dlp::Mock).unwrap();
    world.env.enter_rollup(&[sponsor()]);
    let stranger = world.env.funded(Keypair::new());
    assert_err(world.init_ref_as(&stranger), Error::Unauthorized);

    // Some other account as the vault or the Magic program.
    let reporter = world.reporter.insecure_clone();
    let nonce = world.nonce();
    let good = world.init_ref_ix(&reporter.pubkey(), nonce);
    for (index, wrong) in [(5, w(live_at(&SYSTEM, &[1; 8]))), (6, r(SYSTEM))] {
        let mut bad = good.clone();
        bad.accounts[index] = wrong;
        assert_err(
            world.env.send(bad, &[&reporter]),
            KitError::MagicBlockInvalidAccount,
        );
    }
    // The sponsor of another program's making.
    let mut bad = good.clone();
    bad.accounts[2] = w(config());
    assert_err(world.env.send(bad, &[&reporter]), KitError::InvalidAccount);

    let meta = world
        .init_ref_with(&reporter, nonce)
        .expect("init_ref in rollup mode");
    let calls = magic_calls(&meta);
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0].instruction(),
        MagicBlockInstruction::CreateEphemeralAccount {
            data_len: size_of::<Ref>() as u32
        }
    );
    assert_eq!(
        seen(&calls[0]),
        [
            (sponsor(), true, true),
            (ref_at(&nonce), true, true),
            (MAGIC_VAULT, false, true)
        ]
    );
    assert_eq!(world.ref_nonce(), nonce, "the sponsor keeps the nonce");
    assert_eq!(world.env.owner(&ref_at(&nonce)), Some(ID));
    assert_eq!(world.env.data(&ref_at(&nonce)).len(), size_of::<Ref>());
    assert_err(world.init_ref(), KitError::AlreadyInitialized);

    // Posting works as in local mode, and schedules nothing: a reference
    // value is never committed.
    let meta = world.post(UNIT_INR as u8, INR_PX, 0).unwrap();
    assert!(magic_calls(&meta).is_empty());
    let state = world.env.get::<Ref>(&ref_at(&nonce));
    assert_eq!(state.slots[UNIT_INR as usize].px.value, INR_PX);

    // The rollup restarted without it: made again at a fresh nonce, the
    // old one being public.
    world
        .env
        .install(ref_at(&nonce), vec![0; size_of::<Ref>()], MAGIC_PROGRAM);
    world.init_ref().expect("init_ref makes it again");
    assert_ne!(world.ref_nonce(), nonce);
    assert_eq!(world.env.owner(&world.reference()), Some(ID));
}

/// Anyone could fund `["ref"]` before `init_ref`, or a circle's crank at
/// its fixed seed before `schedule`, and the rollup then refused to make
/// them: no round of any circle could open, or the circle had no crank
/// (local rollup, 11 Dec 2026, both refused with `0x6b0a`). At a nonce
/// nobody can know first, a funded address is refused before anything is
/// made, and the next nonce goes through.
#[test]
fn a_stranger_cannot_stop_init_ref_or_schedule_by_funding_their_addresses() {
    let mut world = bare(Dlp::Mock).unwrap();
    world.env.enter_rollup(&[sponsor()]);
    let reporter = world.reporter.insecure_clone();
    world.env.squat(pda(&[REF_SEED]));
    let seen = world.nonce();
    world.env.squat(ref_at(&seen));
    assert_err(world.init_ref_with(&reporter, seen), KitError::AddressTaken);
    assert_eq!(world.ref_nonce(), [0; 8], "nothing changed");
    world.init_ref().expect("init_ref at a fresh nonce");
    world.refresh();

    let t = terms(1, world.now());
    let (c, members) = delegated(&mut world, &t, 1_000 * ONE);
    world.seal(&c).unwrap();
    world.fund(&c, &members, 500 * ONE);
    world.env.squat(crank::crank_address(&c, &CRANK_SEED));
    let seen = world.nonce();
    world.env.squat(crank_at(&c, &seen));
    let before = world.env.data(&c);
    assert_err(world.schedule_with(&c, seen), KitError::AddressTaken);
    assert_eq!(world.env.data(&c), before, "nothing changed");
    let meta = world.schedule(&c).expect("schedule at a fresh nonce");
    assert_eq!(recorded_calls(&meta, &HYDRA).len(), 1);
    assert_ne!(world.circle(&c).crank_nonce, [0; 8]);
    assert_ne!(world.circle(&c).crank_nonce, seen);
    world.open(&c);
}

// ---- the draw ----

#[test]
fn start_asks_for_randomness_and_the_callback_draws() {
    let mut world = world(Dlp::Mock).unwrap();
    let t = terms(1, world.now());
    let (c, _members) = world.forming(&t, USDC, 200 * ONE);
    assert_eq!(
        world.env.lamports(&c),
        rent(&world, size_of::<Circle>()) + CIRCLE_PREFUND,
        "the organiser prefunded the circle's fees in the rollup"
    );

    let identity = Address::new_from_array(PROGRAM_IDENTITY.0);
    assert_eq!(identity, pda(&[b"identity"]), "the compile-time PDA");
    // Some other account as the identity or the VRF program.
    for (index, wrong) in [(3, r(config())), (7, r(SYSTEM))] {
        let mut bad = world.start_ix(&c, [5; 32]);
        bad.accounts[index] = wrong;
        assert_err(world.env.send_payer(bad), KitError::InvalidAccount);
    }
    let mut short = world.start_ix(&c, [5; 32]);
    short.accounts.truncate(7);
    assert_err(
        world.env.send_payer(short),
        ProgramError::NotEnoughAccountKeys,
    );

    let meta = world.start(&c, [5; 32]).expect("start");
    assert_eq!(
        world.circle(&c).status,
        STATUS_FORMING,
        "nothing is drawn until the callback"
    );
    let calls = recorded_calls(&meta, &vrf::VRF_PROGRAM_ID);
    assert_eq!(calls.len(), 1);
    // The scoped request (10), then borsh: caller seed, callback program,
    // callback discriminator, callback accounts (address, signer,
    // writable), callback args.
    let mut expected = vec![10u8, 0, 0, 0, 0, 0, 0, 0];
    expected.extend_from_slice(&[5; 32]);
    expected.extend_from_slice(ID.as_ref());
    expected.extend_from_slice(&1u32.to_le_bytes());
    expected.push(ON_DRAW);
    expected.extend_from_slice(&1u32.to_le_bytes());
    expected.extend_from_slice(c.as_ref());
    expected.extend_from_slice(&[0, 1]);
    expected.extend_from_slice(&0u32.to_le_bytes());
    assert_eq!(calls[0].data, expected);
    assert_eq!(
        seen(&calls[0]),
        [
            (world.admin(), true, true),
            (identity, true, false),
            (vrf::DEFAULT_QUEUE, false, true),
            (SYSTEM, false, false),
            (slot_hashes(), false, false),
        ]
    );

    // The callback: the order is the shuffle of the delivered randomness.
    let mut expected = world.circle(&c);
    draw(&mut expected, &[42; 32]);
    world.deliver_draw(&c, [42; 32]).expect("on_draw");
    let circle = world.circle(&c);
    assert_eq!((circle.status, circle.rounds), (STATUS_DRAWN, 4));
    assert_eq!(circle.order, expected.order);
    // A second delivery changes nothing.
    assert_err(world.deliver_draw(&c, [43; 32]), Error::CircleNotForming);
    assert_eq!(world.circle(&c).order, expected.order);
    assert_err(world.start(&c, [5; 32]), Error::CircleNotForming);

    // A member who leaves between the request and the callback: the draw
    // is refused and the circle goes on forming.
    let t = terms(2, world.now());
    let (c, members_2) = world.forming(&t, USDC, 200 * ONE);
    world.start(&c, [6; 32]).unwrap();
    world.leave(&members_2[3], &c).unwrap();
    assert_err(world.deliver_draw(&c, [44; 32]), Error::TooEarly);
    assert_eq!(world.circle(&c).status, STATUS_FORMING);
}

#[test]
fn start_refuses_any_queue_but_the_default() {
    let mut world = world(Dlp::Mock).unwrap();
    let t = terms(1, world.now());
    let (c, _members) = world.forming(&t, USDC, 200 * ONE);
    // MagicBlock's other queues, and one an outsider's own oracle serves:
    // whoever runs the oracle knows the randomness before choosing the seed.
    let own = Address::new_from_array([9; 32]);
    for queue in [vrf::DEFAULT_TEST_QUEUE, vrf::DEFAULT_EPHEMERAL_QUEUE, own] {
        let mut ix = world.start_ix(&c, [5; 32]);
        assert_eq!(ix.accounts[4].pubkey, vrf::DEFAULT_QUEUE);
        ix.accounts[4] = w(queue);
        assert_err(world.env.send_payer(ix), KitError::InvalidAccount);
    }
    assert_eq!(world.circle(&c).status, STATUS_FORMING);
    let meta = world
        .start(&c, [5; 32])
        .expect("start on the default queue");
    assert_eq!(recorded_calls(&meta, &vrf::VRF_PROGRAM_ID).len(), 1);
}

// ---- activation ----

fn activation_delegates(dlp: Dlp) {
    let Some(mut world) = world(dlp) else { return };
    let t = terms(1, world.now());
    let (c, members) = world.forming(&t, USDC, 1_000 * ONE);
    let m = keys(&members);
    world.start(&c, [1; 32]).unwrap();
    world.deliver_draw(&c, [2; 32]).unwrap();
    let drawn = world.circle(&c);

    // The circle's tail is needed, and no other account's.
    let head = [ws(world.admin()), r(config()), w(c), r(SYSTEM)];
    let book_tail = world.env.delegation_tail(&book(&c));
    let send = |world: &mut World, tails: Vec<AccountMeta>| {
        let accounts = head.iter().cloned().chain(tails).collect();
        let payer = world.env.payer.insecure_clone();
        world.env.send_all(
            &[
                compute_limit(400_000),
                world.env.ix(vec![ACTIVATE], accounts),
            ],
            &[&payer],
        )
    };
    assert_err(send(&mut world, vec![]), ProgramError::NotEnoughAccountKeys);
    assert_err(
        send(&mut world, book_tail),
        KitError::MagicBlockInvalidAccount,
    );
    assert_eq!(world.circle(&c).status, STATUS_DRAWN, "nothing changed");

    world.env.set_time(world.now() + 30);
    world.activate(&c).expect("activate in rollup mode");
    assert!(world.env.is_delegated(&c));
    // The book is never delegated: bids in the rollup go into an ephemeral
    // account. The mainnet book stays the program's, empty.
    assert_eq!(world.env.owner(&book(&c)), Some(ID));
    let mainnet_book = world.env.get::<Book>(&book(&c));
    assert_eq!((mainnet_book.circle, mainnet_book.count), (c.to_bytes(), 0));
    // The delegation program holds the circle with its bytes.
    let circle = world.circle(&c);
    assert_eq!(
        (circle.status, circle.phase, circle.round, circle.start_at),
        (STATUS_ACTIVE, PHASE_SETTLED, 1, world.now())
    );
    assert_eq!(circle.order, drawn.order);
    for (seat, wallet) in circle.seat.iter().zip(&m) {
        assert_eq!((seat.member, seat.stake), (wallet.to_bytes(), STAKE));
    }
    assert_eq!(
        world.env.lamports(&c),
        rent(&world, size_of::<Circle>()) + CIRCLE_PREFUND,
        "the circle takes its fees into the rollup"
    );

    // Mainnet cannot write a delegated circle.
    assert_err(world.credit(&c, &m[0]), KitError::InvalidAccount);
    assert_err(world.tick(&c), KitError::InvalidAccount);
    assert_err(world.activate(&c), KitError::InvalidAccount);
    // It still takes deposits: only the receipt and the vault change.
    world.deposit(&members[0], &c, 0, 100 * ONE).unwrap();
    assert_eq!(world.receipt(&c, &m[0]).deposited[0], STAKE + 100 * ONE);
    assert_eq!(world.vault_balance(&c, 0), 4 * STAKE + 100 * ONE);
    // And pays what the committed circle says: nothing yet.
    world.pay(&c, &m[0], 0).unwrap();
    assert_eq!(world.receipt(&c, &m[0]).paid[0], 0);

    // In the rollup the deposit is credited from the mainnet receipt.
    world.env.enter_rollup(&[c]);
    world.credit(&c, &m[0]).unwrap();
    assert_eq!(world.seat(&c, &m[0]).bal[0], 100 * ONE);
}

#[test]
fn activation_delegates_the_circle_alone_to_the_real_delegation_program() {
    activation_delegates(Dlp::Real);
}

#[test]
fn activation_delegates_the_circle_alone_to_the_mock_delegation_program() {
    activation_delegates(Dlp::Mock);
}

// ---- sealing ----

/// A permission account as the permission program lays one out: `kind u8,
/// bump u8, account [32], private u8`, then the members.
fn install_permission(world: &mut World, of: &Address, account: &Address, private: bool) {
    let mut data = vec![0u8; acl::EphemeralPermission::size_of(0)];
    data[2..34].copy_from_slice(account.as_ref());
    data[34] = private as u8;
    world
        .env
        .install(permission_address(of), data, acl::PERMISSION_PROGRAM_ID);
}

#[test]
fn seal_creates_live_the_book_and_a_private_permission_with_no_members() {
    let mut world = world(Dlp::Mock).unwrap();
    let t = Terms {
        sealing: SEALING_TEE,
        ..terms(1, world.now())
    };
    let (c, members) = delegated(&mut world, &t, 1_000 * ONE);
    let nonce = world.nonce();
    let (book_at, live_here) = (bids_at(&c, &nonce), live_at(&c, &nonce));
    let permission = permission_address(&book_at);
    assert_eq!(
        permission,
        Address::find_program_address(
            &[b"permission:", book_at.as_ref()],
            &acl::PERMISSION_PROGRAM_ID
        )
        .0
    );

    // The mainnet book instead of the rollup's, the book or `Live` at
    // another nonce, or some other account as the vault, the Magic
    // program, the permission or the permission program.
    world.env.stage_ephemeral(live_here, size_of::<Live>());
    world.env.stage_ephemeral(book_at, size_of::<Book>());
    let good = world.seal_ix(&c, nonce);
    for (index, wrong, error) in [
        (3, w(book(&c)), KitError::InvalidAccount),
        (3, w(bids_at(&c, &[9; 8])), KitError::InvalidAccount),
        (4, w(live_at(&c, &[9; 8])), KitError::InvalidAccount),
        (
            6,
            w(live_at(&SYSTEM, &nonce)),
            KitError::MagicBlockInvalidAccount,
        ),
        (7, r(SYSTEM), KitError::MagicBlockInvalidAccount),
        (8, w(permission_address(&c)), KitError::InvalidAccount),
        (9, r(SYSTEM), KitError::MagicBlockInvalidAccount),
    ] {
        let mut bad = good.clone();
        bad.accounts[index] = wrong;
        assert_err(world.env.send_payer(bad), error);
    }
    assert_ne!(world.env.owner(&live_here), Some(ID), "nothing was created");
    assert_eq!(world.circle(&c).seal_nonce, [0; 8]);

    let meta = world.seal_with(&c, nonce).expect("seal in rollup mode");
    assert_eq!(
        world.circle(&c).seal_nonce,
        nonce,
        "the circle keeps the nonce"
    );
    // `Live` and the book are ephemeral accounts the circle pays for: no
    // commit can take an ephemeral account to mainnet, so no bid can go.
    let calls = magic_calls(&meta);
    assert_eq!(calls.len(), 2);
    for (call, account, len) in [
        (&calls[0], live_here, size_of::<Live>()),
        (&calls[1], book_at, size_of::<Book>()),
    ] {
        assert_eq!(
            call.instruction(),
            MagicBlockInstruction::CreateEphemeralAccount {
                data_len: len as u32
            }
        );
        assert_eq!(
            seen(call),
            [
                (c, true, true),
                (account, true, true),
                (MAGIC_VAULT, false, true)
            ]
        );
        assert_eq!(world.env.owner(&account), Some(ID));
    }
    assert_eq!(world.live(&c).circle, c.to_bytes());
    let book_state = world.book(&c);
    assert_eq!(
        (book_state.circle, book_state.round, book_state.count),
        (c.to_bytes(), 1, 0)
    );
    // The book's permission, in the same transaction: CreateEphemeralPermission
    // (6), private, and not one member. The circle pays, the book signs for
    // itself.
    let calls = recorded_calls(&meta, &acl::PERMISSION_PROGRAM_ID);
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].data, [6, 0, 0, 0, 0, 0, 0, 0, 1]);
    assert_eq!(
        seen(&calls[0]),
        [
            (c, true, true),
            (book_at, true, false),
            (permission, false, true),
            (MAGIC_VAULT, false, true),
            (MAGIC_PROGRAM, false, false),
        ]
    );

    // The recorder created no permission, which is what a rollup restart
    // that drops it leaves behind too: the round opens, but a plain bid is
    // refused until the book is sealed.
    world.fund(&c, &members, 500 * ONE);
    world.open(&c);
    assert_err(world.plain_bid(&members[1], &c, 900), Error::NotSealed);
    // What was sealed is checked, so a wrong account cannot pass for a
    // missing one and have the book thrown away while it is all there.
    let again = world.nonce();
    for index in [10, 11, 12] {
        let mut bad = world.seal_ix(&c, again);
        bad.accounts[index] = r(permission_address(&c));
        assert_err(world.env.send_payer(bad), KitError::InvalidAccount);
    }
    let mut short = world.seal_ix(&c, again);
    short.accounts.truncate(10);
    assert_err(
        world.env.send_payer(short),
        ProgramError::NotEnoughAccountKeys,
    );
    // `seal` makes everything again at a fresh nonce, the old one being
    // public, and seals the new book in the same transaction.
    let meta = world.seal_with(&c, again).expect("seal again");
    assert_eq!(world.circle(&c).seal_nonce, again);
    assert_eq!(magic_calls(&meta).len(), 2, "Live and the book, made again");
    assert_eq!(recorded_calls(&meta, &acl::PERMISSION_PROGRAM_ID).len(), 1);
    let book_at = bids_at(&c, &again);
    let permission = permission_address(&book_at);
    assert_eq!(
        recorded_calls(&meta, &acl::PERMISSION_PROGRAM_ID)[0].accounts[2].address,
        permission
    );
    // The new `Live` makes the next tick open the round again; whoever
    // paid stays paid.
    world.tick(&c).expect("tick opens the round again");
    assert_eq!(world.live(&c).round, world.circle(&c).round);

    // A public permission, or the private permission of another account
    // at the same address, does not seal the book.
    install_permission(&mut world, &book_at, &book_at, false);
    assert_err(world.plain_bid(&members[1], &c, 900), Error::NotSealed);
    install_permission(&mut world, &book_at, &c, true);
    assert_err(world.plain_bid(&members[1], &c, 900), Error::NotSealed);
    // Nor does an account at that address the permission program does not own.
    install_permission(&mut world, &book_at, &book_at, true);
    world.env.set_owner(permission, SYSTEM);
    assert_err(world.plain_bid(&members[1], &c, 900), Error::NotSealed);
    world.env.set_owner(permission, acl::PERMISSION_PROGRAM_ID);
    // Nor the right bytes at some other address of the permission program.
    let elsewhere = permission_address(&c);
    world.env.install(
        elsewhere,
        world.env.data(&permission),
        acl::PERMISSION_PROGRAM_ID,
    );
    let mut data = vec![PLACE_BID, 1];
    data.extend_from_slice(&900u16.to_le_bytes());
    let accounts = vec![
        rs(members[1].pubkey()),
        r(c),
        w(book_at),
        r(SYSTEM),
        r(config()),
        r(elsewhere),
    ];
    assert_err(
        world.env.send(world.env.ix(data, accounts), &[&members[1]]),
        Error::NotSealed,
    );

    // Neither the mainnet book nor the book at the old nonce takes a bid.
    for wrong in [book(&c), bids_at(&c, &nonce)] {
        let mut data = vec![PLACE_BID, 1];
        data.extend_from_slice(&900u16.to_le_bytes());
        let accounts = vec![
            rs(members[1].pubkey()),
            r(c),
            w(wrong),
            r(SYSTEM),
            r(config()),
            r(permission),
        ];
        assert_err(
            world.env.send(world.env.ix(data, accounts), &[&members[1]]),
            KitError::InvalidAccount,
        );
    }

    // Sealed: bids are written, and there is nothing left for `seal` to do.
    world.plain_bid(&members[1], &c, 900).expect("a sealed bid");
    assert_err(world.seal(&c), KitError::AlreadyInitialized);
    let entry = world.book(&c).entries[1];
    assert_eq!((entry.value, entry.commit), (900, [0; 32]));
    // Without the permission account the bid is not even looked at.
    let seat = world.seat_index(&c, &members[2].pubkey());
    let mut data = vec![PLACE_BID, seat];
    data.extend_from_slice(&700u16.to_le_bytes());
    let accounts = vec![
        rs(members[2].pubkey()),
        r(c),
        w(book_at),
        r(SYSTEM),
        r(config()),
    ];
    assert_err(
        world.env.send(world.env.ix(data, accounts), &[&members[2]]),
        ProgramError::NotEnoughAccountKeys,
    );

    // The settlement reads the sealed book and empties it. The mainnet
    // book never held a bid.
    world.settle(&c);
    let circle = world.circle(&c);
    assert_eq!((circle.last_winner, circle.last_discount_bps), (1, 900));
    assert_eq!(world.book(&c).count, 0);
    let mainnet_book = world.env.get::<Book>(&book(&c));
    assert!(mainnet_book.entries.iter().all(|entry| entry.at == 0));
}

#[test]
fn a_commit_and_reveal_circle_asks_for_no_permission() {
    let mut world = world(Dlp::Mock).unwrap();
    let t = terms(1, world.now());
    let (c, _) = delegated(&mut world, &t, 1_000 * ONE);
    // The mainnet book cannot stand in for the rollup's.
    let nonce = world.nonce();
    world
        .env
        .stage_ephemeral(live_at(&c, &nonce), size_of::<Live>());
    let mut bad = world.seal_ix(&c, nonce);
    bad.accounts[3] = w(book(&c));
    assert_err(world.env.send_payer(bad), KitError::InvalidAccount);
    let meta = world.seal_with(&c, nonce).expect("seal");
    assert_eq!(magic_calls(&meta).len(), 2, "Live and the book");
    assert!(recorded_calls(&meta, &acl::PERMISSION_PROGRAM_ID).is_empty());
    assert_err(world.seal(&c), KitError::AlreadyInitialized);
}

#[test]
fn a_rollup_that_lost_the_book_takes_the_open_rounds_bids_again() {
    let (mut world, c, members) = running();
    world.open(&c);
    world.commit_bid(&members[1], &c, 1_000).unwrap();

    // The rollup restarted without its ephemeral accounts: the book and the
    // bid in it are gone, and were never anywhere else. Nothing takes a bid
    // and no tick runs until `seal` makes the book again (the real Magic
    // program creates it; the mock hands over this account).
    let lost = world.book_of(&c);
    world
        .env
        .install(lost, vec![0; size_of::<Book>()], MAGIC_PROGRAM);
    assert_err(
        world.commit_bid(&members[2], &c, 500),
        KitError::InvalidAccount,
    );
    assert_err(world.tick(&c), KitError::InvalidAccount);
    let meta = world.seal(&c).expect("seal makes the book again");
    // At a fresh nonce: the old one is public, so a stranger could fund
    // the old addresses before the book is made again there.
    assert_eq!(magic_calls(&meta).len(), 2, "Live and the book, made again");
    assert_ne!(world.book_of(&c), lost);
    let book = world.book(&c);
    assert_eq!(
        (book.round, book.count),
        (world.circle(&c).round, 0),
        "the open round's book, empty"
    );

    // The new `Live` has the round opened again; it takes bids again and
    // settles on them alone.
    world.tick(&c).expect("tick opens the round again");
    world.bid_and_settle(&c, &[(&members[2], 500)]);
    let circle = world.circle(&c);
    assert_eq!((circle.last_winner, circle.last_discount_bps), (2, 500));
    world.assert_solvent(&c, &keys(&members));
}

/// Anyone could fund `["bids", circle]` and `["live", circle]` (and so the
/// book's permission) on Solana as soon as the circle existed, and the
/// rollup then refused to make them: `seal` failed for good, no round ever
/// opened, and the stakes stayed in the circle (local rollup, 11 Dec 2026,
/// `0x6b0a` with rollup-kit's round-5 check, "invalid account data" before).
/// At a nonce nobody can know before `seal` lands, a funded address is
/// refused before anything is made, and the next nonce goes through.
#[test]
fn a_stranger_cannot_stop_seal_by_funding_its_addresses() {
    let mut world = world(Dlp::Mock).unwrap();
    let t = Terms {
        sealing: SEALING_TEE,
        ..terms(1, world.now())
    };
    let (c, members) = delegated(&mut world, &t, 1_000 * ONE);
    // The addresses `seal` used before round 5, which anyone could work out.
    let fixed = pda(&[BIDS_SEED, c.as_ref()]);
    for address in [
        fixed,
        pda(&[LIVE_SEED, c.as_ref()]),
        permission_address(&fixed),
    ] {
        world.env.squat(address);
    }
    // Funding an address at a nonce someone saw (in a transaction that
    // failed, say), the book's, `Live`'s or the permission's: refused
    // before anything is made, and nothing changes.
    let mut seen = vec![];
    for which in 0..3 {
        let nonce = world.nonce();
        let at = [
            bids_at(&c, &nonce),
            live_at(&c, &nonce),
            permission_address(&bids_at(&c, &nonce)),
        ];
        world.env.squat(at[which]);
        let before = world.env.data(&c);
        assert_err(world.seal_with(&c, nonce), KitError::AddressTaken);
        assert_eq!(world.env.data(&c), before, "nothing changed");
        seen.push(nonce);
    }
    // A fresh nonce goes through, whoever funded what before.
    world.seal(&c).expect("seal at a fresh nonce");
    assert!(!seen.contains(&world.seal_nonce(&c)));
    world.fund(&c, &members, 500 * ONE);
    world.open(&c);
    assert_eq!(world.circle(&c).phase, PHASE_OPEN);
}

// ---- commits ----

#[test]
fn a_settlement_commits_the_circle_and_nothing_else_does() {
    let (mut world, c, members) = running();
    // Opening, paying and bidding schedule nothing.
    world.at(opens_at(&world.circle(&c)));
    let meta = world.tick(&c).expect("tick opens the round");
    assert!(magic_calls(&meta).is_empty());
    assert_eq!(world.circle(&c).phase, PHASE_OPEN);
    let meta = world.commit_bid(&members[2], &c, 1_500).unwrap();
    assert!(magic_calls(&meta).is_empty());
    world.env.set_time(reveals_at(&world.circle(&c)));
    world.reveal_bid(&members[2], &c, 1_500).unwrap();

    // The settlement needs the commit tail, and the right one.
    world.env.set_time(closes_at(&world.circle(&c)));
    let good = world.tick_ix(&c);
    let send = |world: &mut World, tail: Vec<AccountMeta>| {
        let mut ix = good.clone();
        ix.accounts.truncate(6);
        ix.accounts.extend(tail);
        world.env.send_payer(ix)
    };
    let tail = commit_tail(&VALIDATOR);
    assert_err(send(&mut world, vec![]), ProgramError::NotEnoughAccountKeys);
    let other_vault = commit_tail(&[8; 32])[1].clone();
    for (index, wrong) in [
        (0, w(MAGIC_VAULT)),
        (0, r(MAGIC_CONTEXT)),
        (1, other_vault),
        (2, r(SYSTEM)),
    ] {
        let mut bad = tail.clone();
        bad[index] = wrong;
        assert_err(send(&mut world, bad), KitError::MagicBlockInvalidAccount);
    }
    assert_eq!(
        world.circle(&c).phase,
        PHASE_OPEN,
        "a refused tick settles nothing"
    );

    let meta = world.tick(&c).expect("tick settles the round");
    let calls = magic_calls(&meta);
    assert_eq!(calls.len(), 1);
    assert_commit_accounts(&calls[0], &c);
    // The circle commits itself: it is the fee payer, account 0.
    assert_eq!(calls[0].accounts.len(), 3);
    assert_eq!(calls[0].data, encode_commit(0));
    assert_eq!(calls[0].committed(), [c]);
    assert!(calls[0].undelegated().is_empty() && calls[0].actions().is_empty());
    let circle = world.circle(&c);
    assert_eq!(
        (
            circle.round,
            circle.phase,
            circle.last_winner,
            circle.last_discount_bps
        ),
        (2, PHASE_SETTLED, 2, 1_500)
    );
    // The book is never part of a commit.
    assert_eq!(world.book(&c).count, 0);

    // A tick with nothing to do schedules nothing.
    let meta = world.tick(&c).unwrap();
    assert!(magic_calls(&meta).is_empty());
}

#[test]
fn a_withdrawal_commits_with_an_action_that_pays_on_mainnet() {
    let (mut world, c, members) = running();
    let m = keys(&members);
    let before = world.balance(&c, &m[0], 0);

    let meta = world
        .withdraw(&members[0], &c, 0, 120 * ONE)
        .expect("request_withdrawal in rollup mode");
    let calls = magic_calls(&meta);
    assert_eq!(calls.len(), 1);
    let call = &calls[0];
    assert_commit_accounts(call, &c);
    assert_eq!(call.accounts.len(), 4);
    let member = &call.accounts[3];
    assert_eq!(
        (member.address, member.is_writable, member.owner),
        (c, true, ID)
    );
    let meta_of = |address: Address, is_writable: bool| ShortAccountMeta {
        pubkey: pk(&address),
        is_writable,
    };
    let expected = schedule_bytes(MagicIntentBundleArgs {
        commit: Some(CommitTypeArgs::WithBaseActions {
            committed_accounts: vec![3],
            base_actions: vec![BaseActionArgs {
                args: ActionArgs {
                    escrow_index: ACTION_ESCROW_INDEX,
                    data: vec![PAY, 0],
                },
                compute_units: ACTION_COMPUTE_UNITS,
                escrow_authority: 0,
                destination_program: pk(&ID),
                accounts: vec![
                    meta_of(config(), false),
                    meta_of(c, false),
                    meta_of(receipt(&c, &m[0]), true),
                    meta_of(vault(&c, &USDC), true),
                    meta_of(world.env.ata(&m[0], &USDC), true),
                    meta_of(TOKEN_PROGRAM, false),
                ],
            }],
        }),
        ..Default::default()
    });
    assert_eq!(call.data, expected, "the bytes the official crate writes");
    assert_eq!(call.committed(), [c]);
    // The scheduled action is the `pay` a client would build.
    assert_eq!(call.actions(), [world.pay_ix(&c, &m[0], 0)]);

    // The ledger moved; the tokens have not.
    let seat = world.seat(&c, &m[0]);
    assert_eq!((seat.bal[0], seat.withdrawn[0]), (380 * ONE, 120 * ONE));
    assert_eq!(world.balance(&c, &m[0], 0), before);

    // The commit lands on mainnet, then the action runs there, inside the
    // compute budget an action gets.
    world.env.leave_rollup(&[c]);
    let ran = world.env.run_actions(call).expect("the scheduled pay");
    assert!(
        ran[0].compute_units_consumed < u64::from(ACTION_COMPUTE_UNITS),
        "pay used {} units",
        ran[0].compute_units_consumed
    );
    assert_eq!(world.balance(&c, &m[0], 0), before + 120 * ONE);
    assert_eq!(world.receipt(&c, &m[0]).paid[0], 120 * ONE);
    // The action is not atomic with the commit: sent again, by the
    // validator or by anyone, it pays nothing more.
    world.env.run_actions(call).unwrap();
    world.pay(&c, &m[0], 0).unwrap();
    assert_eq!(world.balance(&c, &m[0], 0), before + 120 * ONE);

    // A dropped action: the commit landed and nobody paid. Anyone does.
    world.env.enter_rollup(&[c]);
    world.withdraw(&members[1], &c, 0, 30 * ONE).unwrap();
    world.env.leave_rollup(&[c]);
    let before = world.balance(&c, &m[1], 0);
    let stranger = world.env.funded(Keypair::new());
    let ix = world.pay_ix(&c, &m[1], 0);
    world.env.send(ix, &[&stranger]).expect("pay by anyone");
    assert_eq!(world.balance(&c, &m[1], 0), before + 30 * ONE);
    world.env.enter_rollup(&[c]);
    world.assert_solvent(&c, &m);

    // Without the commit tail nothing is released.
    let mut data = vec![REQUEST_WITHDRAWAL, 0];
    data.extend_from_slice(&ONE.to_le_bytes());
    let accounts = vec![
        rs(m[1]),
        w(c),
        r(receipt(&c, &m[1])),
        r(config()),
        r(SYSTEM),
        r(vault(&c, &USDC)),
        r(world.env.ata(&m[1], &USDC)),
    ];
    assert_err(
        world.env.send(world.env.ix(data, accounts), &[&members[1]]),
        ProgramError::NotEnoughAccountKeys,
    );
    assert_eq!(world.seat(&c, &m[1]).withdrawn[0], 30 * ONE);
}

/// The circle pays for every commit in the rollup, so a member asking for
/// one atom at a time must not make it pay for a commit each time (a
/// drain of its lamports, then of the key that tops it up). A seat's first
/// withdrawal in a round commits; the rest of that round's reach mainnet
/// with the next commit, and `pay` sends them.
#[test]
fn a_seat_has_the_circle_pay_for_one_withdrawal_commit_a_round() {
    let (mut world, c, members) = running();
    let m = keys(&members);
    let meta = world.withdraw(&members[0], &c, 0, 1).unwrap();
    assert_eq!(magic_calls(&meta).len(), 1, "the first one commits");
    for _ in 0..5 {
        let meta = world.withdraw(&members[0], &c, 0, 1).unwrap();
        assert!(
            magic_calls(&meta).is_empty(),
            "another withdrawal this round made the circle pay for a commit"
        );
    }
    assert_eq!(world.seat(&c, &m[0]).withdrawn[0], 6);
    // Another seat's first one still commits.
    let meta = world.withdraw(&members[1], &c, 0, ONE).unwrap();
    assert_eq!(magic_calls(&meta).len(), 1);

    // The settlement commits the circle, and with it all six atoms.
    world.at(opens_at(&world.circle(&c)));
    world.tick(&c).unwrap();
    world.env.set_time(closes_at(&world.circle(&c)));
    let meta = world.tick(&c).expect("tick settles the round");
    assert_eq!(magic_calls(&meta).len(), 1);
    world.env.leave_rollup(&[c]);
    let before = world.balance(&c, &m[0], 0);
    world.pay(&c, &m[0], 0).unwrap();
    assert_eq!(world.balance(&c, &m[0], 0), before + 6);
    world.env.enter_rollup(&[c]);
    // A new round: the seat's first withdrawal commits again.
    let meta = world.withdraw(&members[0], &c, 0, 1).unwrap();
    assert_eq!(magic_calls(&meta).len(), 1);
    world.assert_solvent(&c, &m);
}

#[test]
fn a_finished_circle_returns_to_mainnet_and_closes() {
    let (mut world, c, members) = running();
    let m = keys(&members);
    let organiser = m[0];
    for _ in 0..4 {
        world.round(&c, &[]);
    }
    assert_eq!(world.circle(&c).phase, PHASE_DONE);

    let meta = world.finish(&c).expect("finish in rollup mode");
    let calls = magic_calls(&meta);
    assert_eq!(calls.len(), 1);
    assert_commit_accounts(&calls[0], &c);
    assert_eq!(
        calls[0].data,
        schedule_bytes(MagicIntentBundleArgs {
            commit_and_undelegate: Some(CommitAndUndelegateArgs {
                commit_type: CommitTypeArgs::Standalone(vec![3]),
                undelegate_type: UndelegateTypeArgs::Standalone,
            }),
            ..Default::default()
        })
    );
    // The circle alone: the book of bids is ephemeral and stays behind,
    // empty.
    assert_eq!(calls[0].undelegated(), [c]);
    assert_eq!(world.book(&c).count, 0);
    assert!(calls[0].committed().is_empty() && calls[0].actions().is_empty());

    // Closed in the rollup; mainnet has the committed bytes but has not
    // handed the accounts back yet. It already pays from them.
    world.env.leave_rollup(&[c]);
    assert_eq!(world.circle(&c).status, STATUS_CLOSED);
    assert_err(world.record_seat(&c, 0), KitError::InvalidAccount);
    world
        .pay(&c, &m[1], 0)
        .expect("pay from the committed copy");
    assert_eq!(world.receipt(&c, &m[1]).paid[0], 500 * ONE + STAKE);

    // The delegation program undelegates the circle: it calls back into
    // the program, which takes it back with its committed bytes.
    let committed = world.env.data(&c);
    // Seeds of another account are refused.
    assert!(world
        .env
        .mock_undelegate(&c, &[CIRCLE_SEED, organiser.as_ref(), &2u64.to_le_bytes()])
        .is_err());
    world
        .env
        .mock_undelegate(&c, &[CIRCLE_SEED, organiser.as_ref(), &1u64.to_le_bytes()])
        .expect("the circle comes back");
    assert_eq!(world.env.owner(&c), Some(ID));
    assert_eq!(world.env.data(&c), committed);

    // Mainnet finishes the job: everyone is paid, every seat recorded, the
    // vault is empty and the circle's rent goes back to the organiser.
    for wallet in &m {
        world.pay(&c, wallet, 0).unwrap();
        assert_eq!(world.balance(&c, wallet, 0), 1_000 * ONE);
    }
    assert_eq!(world.vault_balance(&c, 0), 0);
    world.assert_solvent(&c, &m);
    for seat in 0..4 {
        world.record_seat(&c, seat).unwrap();
    }
    assert_eq!(world.record(&m[2]).circles_done, 1);
    world
        .close_circle_as(&members[0], &c)
        .expect("close_circle");
    assert!(!world.env.exists(&c) && !world.env.exists(&vault(&c, &USDC)));
    world.assert_book_retired(&c);
}

// ---- the crank ----

#[test]
fn schedule_creates_the_crank_that_ticks() {
    let (mut world, c, _) = running();
    let nonce = world.nonce();
    let crank_address = crank_at(&c, &nonce);
    let good = world.schedule_ix(&c, nonce);
    // The crank of another sponsor or at another nonce, or some other vault,
    // Magic program or Hydra program.
    for (index, wrong) in [
        (6, w(crank_at(&world.book_of(&c), &nonce))),
        (6, w(crank_at(&c, &[9; 8]))),
        (7, w(live_at(&SYSTEM, &[1; 8]))),
        (8, r(SYSTEM)),
        (9, r(SYSTEM)),
    ] {
        let mut bad = good.clone();
        bad.accounts[index] = wrong;
        assert_err(
            world.env.send_payer(bad),
            KitError::MagicBlockInvalidAccount,
        );
    }
    // Every account the crank will pass to `tick` is checked now.
    for (index, wrong) in [
        (1, r(book(&c))),
        (1, r(bids_at(&c, &[9; 8]))),
        (3, r(config())),
        (4, r(config())),
        (4, r(ref_at(&[9; 8]))),
        (5, r(live_at(&c, &[9; 8]))),
    ] {
        let mut bad = good.clone();
        bad.accounts[index] = wrong;
        assert_err(world.env.send_payer(bad), KitError::InvalidAccount);
    }
    // A nonce of zeros, or none.
    let mut zeros = good.clone();
    zeros.data = vec![SCHEDULE, 0, 0, 0, 0, 0, 0, 0, 0];
    assert_err(world.env.send_payer(zeros), KitError::InvalidValue);
    let mut none = good.clone();
    none.data = vec![SCHEDULE];
    assert_err(world.env.send_payer(none), KitError::InvalidInstruction);

    // The rollup slot the crank is made in. Its first run is one interval
    // later: a start slot of 0 made Hydra run it once a slot to catch up.
    const SLOT: u64 = 500_000_000;
    world.env.svm.warp_to_slot(SLOT);
    let meta = world.schedule_with(&c, nonce).expect("schedule");
    assert_eq!(
        world.circle(&c).crank_nonce,
        nonce,
        "the circle keeps the nonce"
    );
    assert_eq!(world.crank_of(&c), crank_address);
    let calls = recorded_calls(&meta, &HYDRA);
    assert_eq!(calls.len(), 1);
    // Hydra `Create`: discriminator, seed (the crank seed ending with the
    // nonce), authority (the circle, which `finish` cancels it with), start
    // slot (one interval from now),
    // interval (60 s of 50 ms slots), remaining (one tick a minute for four
    // rounds of 600 s, and 120 spare), tip, compute limit, then the one
    // scheduled instruction: account count, data length, program, metas
    // (flag 2 = writable), data.
    let tick = world.tick_ix(&c);
    assert_eq!(tick_seconds(400), 60);
    let mut expected = vec![0u8];
    expected.extend_from_slice(&crank::nonce_seed(CRANK_SEED, &nonce));
    expected.extend_from_slice(c.as_ref());
    for value in [SLOT + 60 * 20, 60 * 20, 4 * 600 / 60 + 120, 0] {
        expected.extend_from_slice(&value.to_le_bytes());
    }
    expected.extend_from_slice(&0u32.to_le_bytes());
    expected.push(tick.accounts.len() as u8);
    expected.extend_from_slice(&2u16.to_le_bytes());
    expected.extend_from_slice(ID.as_ref());
    // The scheduled instruction is the `tick` a client would send, in the
    // quiet form that does not refuse for timing.
    assert_eq!(tick.accounts.len(), 9);
    for account in &tick.accounts {
        assert!(!account.is_signer, "a crank cannot sign");
        expected.push(if account.is_writable { 2 } else { 0 });
        expected.extend_from_slice(account.pubkey.as_ref());
    }
    expected.extend_from_slice(&[TICK, QUIET]);
    assert_eq!(calls[0].data, expected);
    // The circle pays for its crank and signs.
    assert_eq!(
        seen(&calls[0]),
        [
            (c, true, true),
            (crank_address, false, true),
            (MAGIC_VAULT, false, true),
            (MAGIC_PROGRAM, false, false),
        ]
    );

    // One crank at a time: while Hydra holds the account, no second one,
    // whatever its nonce, and the current one must be the circle's.
    world.env.install(crank_address, vec![1; 64], HYDRA);
    assert_err(world.schedule(&c), KitError::AlreadyInitialized);
    let mut bad = world.schedule_ix(&c, [8; 8]);
    bad.accounts[10] = r(crank_at(&c, &[9; 8]));
    assert_err(world.env.send_payer(bad), KitError::InvalidAccount);
    let mut short = world.schedule_ix(&c, [8; 8]);
    short.accounts.truncate(10);
    assert_err(
        world.env.send_payer(short),
        ProgramError::NotEnoughAccountKeys,
    );
}

/// Hydra retries a failed run and parks the crank for good after 10
/// failures in a row (rollup-kit `per::crank`), so the `tick` the crank runs
/// must not refuse for timing. A round due while the reference is older
/// than `MAX_REF_AGE` waits for a fresh value, and the crank opens it then.
#[test]
fn a_stale_reference_does_not_fail_the_cranks_tick() {
    let (mut world, c, _) = running();
    let meta = world.schedule(&c).expect("schedule");
    // The scheduled instruction as Hydra will send it: the data after the
    // header (101 bytes), account count, data length, program and metas.
    let call = &recorded_calls(&meta, &HYDRA)[0].data;
    let len = u16::from_le_bytes([call[102], call[103]]) as usize;
    let at = 136 + 33 * call[101] as usize;
    assert_eq!(call.len(), at + len);
    let crank_tick = Instruction {
        data: call[at..].to_vec(),
        ..world.tick_ix(&c)
    };

    // Round 1 is due and the last post is older than MAX_REF_AGE.
    let due = opens_at(&world.circle(&c)).max(world.now() + MAX_REF_AGE + 1);
    world.env.set_time(due);
    let before = world.env.data(&c);
    world
        .env
        .send_payer(crank_tick.clone())
        .expect("the crank's tick waits for a fresh value");
    assert_eq!(world.env.data(&c), before, "nothing changed");
    // A tick sent by anyone else still says why.
    assert_err(world.tick(&c), Error::StaleRef);

    world.refresh();
    world
        .env
        .send_payer(crank_tick)
        .expect("the crank opens the round on a fresh value");
    assert_eq!(world.circle(&c).phase, PHASE_OPEN);
}

/// After `finish` the crank's `tick` can only fail (the circle is closed,
/// and in a rollup no longer the rollup's to write), so Hydra runs it until
/// it parks it after 10 failures in a row (rollup-kit `per::crank`); with
/// no authority nobody could cancel it, and its rent stayed in it for good.
/// The circle is the crank's authority and `finish` cancels it: Hydra
/// closes it and refunds its rent to the circle, which goes back to
/// mainnet with it.
#[test]
fn finish_cancels_the_crank_and_its_rent_comes_back() {
    let (mut world, c, _) = running();
    let meta = world.schedule(&c).expect("schedule");
    let create = recorded_calls(&meta, &HYDRA)[0].data.clone();
    assert_eq!(
        &create[33..65],
        c.as_ref(),
        "the circle is the crank's authority"
    );
    let crank = world.crank_of(&c);
    let len = u16::from_le_bytes([create[102], create[103]]) as usize;
    let at = 136 + 33 * create[101] as usize;
    let crank_tick = Instruction {
        data: create[at..at + len].to_vec(),
        ..world.tick_ix(&c)
    };
    for _ in 0..4 {
        world.round(&c, &[]);
    }
    assert_eq!(world.circle(&c).phase, PHASE_DONE);
    // Hydra holds the crank (the recorder made none).
    world.env.install(crank, vec![1; 422], HYDRA);

    // The crank must go along, and be the circle's.
    let good = world.finish_ix(&c);
    let mut short = good.clone();
    short.accounts.truncate(6);
    assert_err(
        world.env.send_payer(short),
        ProgramError::NotEnoughAccountKeys,
    );
    for (index, wrong, error) in [
        (6, w(crank_at(&c, &[9; 8])), KitError::InvalidAccount),
        (
            7,
            w(live_at(&SYSTEM, &[1; 8])),
            KitError::MagicBlockInvalidAccount,
        ),
        (8, r(SYSTEM), KitError::MagicBlockInvalidAccount),
    ] {
        let mut bad = good.clone();
        bad.accounts[index] = wrong;
        assert_err(world.env.send_payer(bad), error);
    }

    let meta = world.finish(&c).expect("finish");
    let calls = recorded_calls(&meta, &HYDRA);
    assert_eq!(calls.len(), 1, "finish cancels the crank");
    // Hydra's ephemeral `Cancel` (2): the circle signing as authority and
    // taking the refund, the crank, the vault, the Magic program.
    assert_eq!(calls[0].data, [2]);
    assert_eq!(
        seen(&calls[0]),
        [
            (c, true, true),
            (crank, false, true),
            (c, true, true),
            (MAGIC_VAULT, false, true),
            (MAGIC_PROGRAM, false, false),
        ]
    );
    // Before the commit that hands the circle back.
    let magic = magic_calls(&meta);
    assert_eq!(magic.len(), 1);
    assert_eq!(magic[0].undelegated(), [c]);
    // Left running, the crank's `tick` could only fail from here on.
    assert_err(world.env.send_payer(crank_tick), Error::NotActive);
}

#[test]
fn a_finish_with_no_crank_cancels_nothing() {
    let (mut world, c, _) = running();
    for _ in 0..4 {
        world.round(&c, &[]);
    }
    let meta = world.finish(&c).expect("finish");
    assert!(recorded_calls(&meta, &HYDRA).is_empty());
    // A crank made and gone (Hydra closed it): nothing to cancel either.
    let (mut world, c, _) = running();
    world.schedule(&c).unwrap();
    for _ in 0..4 {
        world.round(&c, &[]);
    }
    let meta = world.finish(&c).expect("finish");
    assert!(recorded_calls(&meta, &HYDRA).is_empty());
}

/// The way out in a rollup: a circle whose book could never be made (it
/// was never sealed) unwinds once stalled, with no book, and goes back to
/// mainnet like a finished one; a running one cancels its crank as well.
#[test]
fn a_stalled_circle_unwinds_and_returns_to_mainnet() {
    let mut world = world(Dlp::Mock).unwrap();
    let t = terms(1, world.now());
    let (c, members) = delegated(&mut world, &t, 1_000 * ONE);
    let m = keys(&members);
    assert_eq!(world.seal_nonce(&c), [0; 8], "never sealed");
    world.env.set_time(stalled_at(&world.circle(&c)) - 1);
    assert_err(world.finish(&c), Error::TooEarly);
    world.env.set_time(stalled_at(&world.circle(&c)));
    let meta = world.finish(&c).expect("finish unwinds it");
    let calls = magic_calls(&meta);
    assert_eq!(calls.len(), 1);
    assert_commit_accounts(&calls[0], &c);
    assert_eq!(calls[0].undelegated(), [c]);
    let circle = world.circle(&c);
    assert!(circle.unwound() && circle.status == STATUS_CLOSED);
    // Nothing was credited in the rollup: every deposit comes back on
    // mainnet as uncredited, every stake as withdrawn.
    world.env.leave_rollup(&[c]);
    for wallet in &m {
        world.pay(&c, wallet, 0).unwrap();
        assert_eq!(world.balance(&c, wallet, 0), 1_000 * ONE);
    }
    assert_eq!(world.vault_balance(&c, 0), 0);

    // Sealed, a crank, a round played, then the reference stops.
    let (mut world, c, _) = running();
    world.schedule(&c).unwrap();
    world.round(&c, &[]);
    let crank = world.crank_of(&c);
    world.env.install(crank, vec![1; 422], HYDRA);
    world.env.set_time(stalled_at(&world.circle(&c)));
    let meta = world.finish(&c).expect("finish unwinds it");
    assert_eq!(
        recorded_calls(&meta, &HYDRA).len(),
        1,
        "the crank cancelled"
    );
    assert_eq!(magic_calls(&meta)[0].undelegated(), [c]);
    assert!(world.circle(&c).unwound());
}

/// A stalled circle whose rollup lost `Live` and the book of bids (a restart
/// that drops ephemeral accounts, which `seal` is written for): `finish`
/// needs the book at the circle's nonce and is refused until `seal` makes it
/// again, then it unwinds. So `chitd` seals such a circle before it sends
/// `finish` (`scheduler::decide`).
#[test]
fn a_stalled_circle_that_lost_its_book_is_sealed_again_before_it_unwinds() {
    let (mut world, c, _) = running();
    world.round(&c, &[]);
    for lost in [world.book_of(&c), world.live_of(&c)] {
        let len = world.env.data(&lost).len();
        world.env.install(lost, vec![0; len], MAGIC_PROGRAM);
    }
    world.env.set_time(stalled_at(&world.circle(&c)));
    assert_err(world.finish(&c), KitError::InvalidAccount);
    world.seal(&c).expect("seal makes the book again");
    world.finish(&c).expect("finish unwinds it");
    assert!(world.circle(&c).unwound());
}

/// A delegated fee payer holding only its rent cannot commit (rollup-kit's
/// spike 1 on the local rollup: `InsufficientFundsForRent`), so a settling
/// tick the circle cannot pay a commit for fails, and Hydra parks a crank
/// after 10 failed runs in a row, for good: a top-up afterwards does not
/// bring it back. The crank's tick waits instead, changing nothing, until
/// the circle holds its rent and `COMMIT_RESERVE` more; anyone's plain
/// tick still tries.
#[test]
fn the_cranks_tick_waits_for_lamports_to_pay_the_settlements_commit() {
    let (mut world, c, _) = running();
    let meta = world.schedule(&c).expect("schedule");
    let create = recorded_calls(&meta, &HYDRA)[0].data.clone();
    let len = u16::from_le_bytes([create[102], create[103]]) as usize;
    let at = 136 + 33 * create[101] as usize;
    let crank_tick = Instruction {
        data: create[at..at + len].to_vec(),
        ..world.tick_ix(&c)
    };
    world.open(&c);
    world.env.set_time(closes_at(&world.circle(&c)));
    // Its rent and one lamport short of the reserve.
    let floor = rent(&world, size_of::<Circle>()) + COMMIT_RESERVE;
    let mut account = world.env.svm.get_account(&c).unwrap();
    account.lamports = floor - 1;
    world.env.svm.set_account(c, account).unwrap();
    let before = world.env.data(&c);
    let meta = world
        .env
        .send_payer(crank_tick.clone())
        .expect("the crank's tick waits");
    assert!(magic_calls(&meta).is_empty(), "no commit asked for");
    assert_eq!(world.env.data(&c), before, "nothing changed");
    assert_eq!(world.circle(&c).phase, PHASE_OPEN);

    // Topped up: the crank settles and commits.
    let mut account = world.env.svm.get_account(&c).unwrap();
    account.lamports = floor;
    world.env.svm.set_account(c, account).unwrap();
    let meta = world.env.send_payer(crank_tick).expect("the crank settles");
    assert_eq!(magic_calls(&meta).len(), 1);
    assert_eq!(world.circle(&c).phase, PHASE_SETTLED);

    // Anyone's tick tries whatever the circle holds: the Magic program
    // decides (the mock takes it).
    world.open(&c);
    world.env.set_time(closes_at(&world.circle(&c)));
    let mut account = world.env.svm.get_account(&c).unwrap();
    account.lamports = floor - 1;
    world.env.svm.set_account(c, account).unwrap();
    let meta = world.tick(&c).expect("a plain tick settles");
    assert_eq!(magic_calls(&meta).len(), 1);
}

#[test]
fn local_mode_has_no_crank() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, _) = world.active(&t, 1_000 * ONE);
    assert_err(world.schedule(&c), Error::InvalidInstruction);
}
