#![cfg(feature = "runtime-tests")]
//! Setup and the life of a circle outside its rounds, in local mode:
//! config, attestation, creation, joining, guarantees, leaving, the draw,
//! activation and cancelling. Every refusal next to what it refuses.

mod common;
use common::*;
use rollup_kit::account::program_data_address;

/// SPL Token errors the program lets through.
const TOKEN_INSUFFICIENT_FUNDS: u32 = 1;
const TOKEN_HAS_BALANCE: u32 = 11;

fn token_error(code: u32) -> ProgramError {
    ProgramError::Custom(code)
}

/// A wallet's seat-independent view of one circle: what it holds outside.
fn held(world: &World, c: &Address, wallet: &Keypair) -> u64 {
    world.balance(c, &wallet.pubkey(), 0)
}

#[test]
fn init_config_sets_the_roles_once() {
    let mut world = World::new();
    let admin = world.admin();
    let init = |world: &mut World, data: Vec<u8>, accounts: Vec<AccountMeta>| {
        world.env.send_payer(world.env.ix(data, accounts))
    };
    let mut data = vec![INIT_CONFIG];
    data.extend_from_slice(&LOCAL);
    data.extend_from_slice(world.reporter.pubkey().as_ref());
    data.extend_from_slice(world.attester.pubkey().as_ref());
    for mint in [USDC, PRACTICE, ALT] {
        data.extend_from_slice(mint.as_ref());
    }
    data.extend_from_slice(&[0; 32]);
    let accounts = world.init_accounts();

    // Some other account as the config or the sponsor.
    for index in [1, 2] {
        let mut bad = accounts.clone();
        bad[index] = w(record(&admin));
        assert_err(
            init(&mut world, data.clone(), bad),
            KitError::InvalidAccount,
        );
    }
    // Short or trailing data; no main mint; the same mint twice.
    assert_err(
        init(
            &mut world,
            data[..data.len() - 1].to_vec(),
            accounts.clone(),
        ),
        KitError::InvalidInstruction,
    );
    let mut long = data.clone();
    long.push(0);
    assert_err(
        init(&mut world, long, accounts.clone()),
        KitError::InvalidInstruction,
    );
    let mut no_usdc = data.clone();
    no_usdc[97..129].fill(0);
    assert_err(
        init(&mut world, no_usdc, accounts.clone()),
        Error::InvalidInstruction,
    );
    let mut twice = data.clone();
    twice[193..225].copy_from_slice(USDC.as_ref());
    assert_err(
        init(&mut world, twice, accounts.clone()),
        Error::InvalidInstruction,
    );
    // The admin must sign.
    let stranger = world.env.funded(Keypair::new());
    let mut unsigned = accounts.clone();
    unsigned[0] = w(admin);
    let ix = world.env.ix(data.clone(), unsigned);
    assert_err(
        world.env.send(ix, &[&stranger]),
        ProgramError::MissingRequiredSignature,
    );

    init(&mut world, data.clone(), accounts.clone()).expect("init_config");
    let state = world.env.get::<Config>(&config());
    assert_eq!(state.admin, admin.to_bytes());
    assert_eq!(state.reporter, world.reporter.pubkey().to_bytes());
    assert_eq!(state.attester, world.attester.pubkey().to_bytes());
    assert_eq!((state.validator, state.pause), (LOCAL, 0));
    assert_eq!(
        (state.usdc_mint, state.practice_mint, state.alt_mints),
        (
            USDC.to_bytes(),
            PRACTICE.to_bytes(),
            [ALT.to_bytes(), [0; 32]]
        )
    );
    assert!(!state.rollup());
    assert_eq!(world.env.owner(&sponsor()), Some(ID), "not delegated");
    assert_err(
        init(&mut world, data, accounts),
        KitError::AlreadyInitialized,
    );
}

#[test]
fn only_the_upgrade_authority_initialises() {
    let mut world = World::new();
    let admin = world.env.payer.insecure_clone();
    let good = world.init_ix(LOCAL);
    let send = |world: &mut World, accounts: Vec<AccountMeta>, signers: &[&Keypair]| {
        let ix = Instruction {
            accounts,
            ..good.clone()
        };
        world.env.send(ix, signers)
    };

    // Not the program's ProgramData account: the program account itself,
    // another program's ProgramData, an account the loader does not own.
    let other = Address::new_from_array([44; 32]);
    world.env.add_program(other, program_so!("chit"));
    for wrong in [ID, program_data_address(&other), config()] {
        let mut accounts = good.accounts.clone();
        accounts[4] = r(wrong);
        assert_err(
            send(&mut world, accounts, &[&admin]),
            KitError::InvalidAccount,
        );
    }
    // Someone else as the admin, or the upgrade authority not signing.
    let squatter = world.env.funded(Keypair::new());
    let mut accounts = good.accounts.clone();
    accounts[0] = ws(squatter.pubkey());
    assert_err(
        send(&mut world, accounts, &[&squatter]),
        KitError::Unauthorized,
    );
    let mut accounts = good.accounts.clone();
    accounts[0] = w(admin.pubkey());
    assert_err(
        send(&mut world, accounts, &[&squatter]),
        ProgramError::MissingRequiredSignature,
    );
    // Upgrades disabled: nobody can initialise.
    world.env.set_upgrade_authority(None);
    assert_err(
        send(&mut world, good.accounts.clone(), &[&admin]),
        KitError::Unauthorized,
    );
    assert!(!world.env.exists(&config()) && !world.env.exists(&sponsor()));

    world.env.set_upgrade_authority(Some(admin.pubkey()));
    send(&mut world, good.accounts.clone(), &[&admin])
        .expect("init_config by the upgrade authority");
    assert_eq!(
        world.env.get::<Config>(&config()).admin,
        admin.pubkey().to_bytes()
    );
}

#[test]
fn only_the_admin_changes_the_config() {
    let mut world = World::local();
    let admin = world.env.payer.insecure_clone();
    let stranger = world.env.funded(Keypair::new());
    assert_err(
        world.set_config_as(&stranger, [0; 32], PAUSE_CIRCLES),
        Error::Unauthorized,
    );
    // A pause bit the program does not know.
    assert_err(
        world.set_config_as(&admin, [0; 32], 8),
        Error::InvalidInstruction,
    );
    world
        .set_config_as(&admin, [0; 32], PAUSE_CIRCLES | PAUSE_PAYOUTS)
        .unwrap();
    let state = world.env.get::<Config>(&config());
    assert_eq!(state.pause, PAUSE_CIRCLES | PAUSE_PAYOUTS);
    assert_eq!(
        state.admin,
        admin.pubkey().to_bytes(),
        "zero keeps the admin"
    );

    // The admin hands the role over and loses it.
    world
        .set_config_as(&admin, stranger.pubkey().to_bytes(), 0)
        .unwrap();
    assert_err(world.set_config_as(&admin, [0; 32], 0), Error::Unauthorized);
    world
        .set_config_as(&stranger, [0; 32], PAUSE_DEPOSITS)
        .unwrap();
    assert_eq!(world.env.get::<Config>(&config()).pause, PAUSE_DEPOSITS);
}

#[test]
fn the_attester_writes_the_genesis_token_into_the_record() {
    let mut world = World::local();
    let wallet = world.wallet(0).pubkey();
    let attester = world.attester.insecure_clone();
    let stranger = world.env.funded(Keypair::new());
    assert_err(
        world.attest_as(&stranger, &wallet, [9; 32]),
        Error::Unauthorized,
    );
    assert_err(
        world.attest_as(&attester, &wallet, [0; 32]),
        Error::InvalidInstruction,
    );
    assert_err(
        world.attest_as(&attester, &SYSTEM, [9; 32]),
        Error::InvalidInstruction,
    );
    assert!(!world.env.exists(&record(&wallet)));

    world.attest_as(&attester, &wallet, [9; 32]).unwrap();
    let state = world.record(&wallet);
    assert_eq!((state.wallet, state.sgt_mint), (wallet.to_bytes(), [9; 32]));
    assert_eq!((state.circles_done, state.defaults), (0, 0));
    // A second attestation replaces the mint and keeps the history.
    let mut history = world.record(&wallet);
    history.rounds_on_time = 12;
    world.env.set_data(record(&wallet), bytes_of(&history));
    world.attest_as(&attester, &wallet, [8; 32]).unwrap();
    let state = world.record(&wallet);
    assert_eq!((state.sgt_mint, state.rounds_on_time), ([8; 32], 12));

    // The record of some other wallet in the record's place.
    let other = world.wallet(0).pubkey();
    let mut data = vec![ATTEST];
    data.extend_from_slice(other.as_ref());
    data.extend_from_slice(&[9; 32]);
    let accounts = vec![
        ws(attester.pubkey()),
        r(config()),
        w(record(&wallet)),
        r(SYSTEM),
    ];
    assert_err(
        world.env.send(world.env.ix(data, accounts), &[&attester]),
        KitError::InvalidAccount,
    );
}

#[test]
fn create_circle_writes_the_terms_and_opens_the_vault() {
    let mut world = World::local();
    let organiser = world.member(0);
    let o = organiser.pubkey();
    let t = terms(7, world.now());
    let c = circle_pda(&o, 7);
    let before = world.env.lamports(&o);
    world.create_circle(&organiser, &t, USDC).unwrap();

    let circle = world.circle(&c);
    assert_eq!(
        (circle.status, circle.mode, circle.sealing),
        (STATUS_FORMING, MODE_AUCTION, SEALING_COMMIT_REVEAL)
    );
    assert_eq!((circle.seats, circle.seats_max, circle.rounds), (0, 4, 0));
    assert_eq!((circle.organiser, circle.id), (o.to_bytes(), 7));
    assert_eq!(
        (circle.mint, circle.alt_mint, circle.alt_index),
        (USDC.to_bytes(), [0; 32], NO_ALT)
    );
    assert_eq!(
        (circle.contribution_units, circle.stake, circle.unit),
        (100_000_000, STAKE, UNIT_USD)
    );
    assert_eq!(
        (circle.period, circle.window, circle.on_time),
        (600, 400, 100)
    );
    assert_eq!(circle.fill_deadline, t.fill_deadline);
    assert_eq!(
        (
            circle.max_discount_bps,
            circle.late_bps,
            circle.holdback_bps,
            circle.holdback_new_bps
        ),
        (3_000, 500, 2_000, 5_000)
    );
    assert_eq!(circle.order, [NO_SEAT; MAX_SEATS]);
    assert_eq!((circle.last_winner, circle.flags), (NO_SEAT, 0));
    assert!(circle.seat.iter().all(|seat| seat.status == SEAT_VACANT));

    let state = world.book(&c);
    assert_eq!(
        (state.circle, state.round, state.count),
        (c.to_bytes(), 0, 0)
    );
    // The vault is a token account of the mint that is its own authority.
    let v = vault(&c, &USDC);
    assert_eq!(world.env.owner(&v), Some(TOKEN_PROGRAM));
    let data = world.env.data(&v);
    assert_eq!(&data[..32], USDC.as_ref());
    assert_eq!(&data[32..64], v.as_ref());
    assert_eq!(world.vault_balance(&c, 0), 0);
    // Local mode: the organiser paid rent and the fee, no prefund.
    let rent: u64 = [c, book(&c), v].iter().map(|a| world.env.lamports(a)).sum();
    assert_eq!(world.env.lamports(&o), before - rent - 5_000);
    assert_eq!(
        world.env.lamports(&c),
        world
            .env
            .svm
            .minimum_balance_for_rent_exemption(size_of::<Circle>())
    );

    assert_err(
        world.create_circle(&organiser, &t, USDC),
        KitError::AlreadyInitialized,
    );
}

#[test]
fn create_circle_refuses_bad_terms_mints_and_accounts() {
    let mut world = World::local();
    let organiser = world.member(0);
    let o = organiser.pubkey();
    let now = world.now();
    let t = terms(1, now);

    for bad in [
        Terms { seats_max: 2, ..t },
        Terms { seats_max: 33, ..t },
        Terms {
            max_discount_bps: 4_001,
            ..t
        },
        Terms {
            fill_deadline: now,
            ..t
        },
        Terms {
            window: t.period + 1,
            ..t
        },
        Terms { unit: 14, ..t },
    ] {
        assert_err(
            world.create_circle(&organiser, &bad, USDC),
            Error::InvalidTerms,
        );
    }
    // The main mint is USDC or the practice mint, nothing else.
    assert_err(
        world.create_circle(&organiser, &t, ALT),
        KitError::InvalidAccount,
    );
    // An other-token slot the config leaves empty.
    assert_err(
        world.create_circle(&organiser, &Terms { alt_index: 1, ..t }, USDC),
        KitError::InvalidAccount,
    );

    let c = circle_pda(&o, 1);
    let accounts = vec![
        ws(o),
        r(config()),
        w(c),
        w(book(&c)),
        w(vault(&c, &USDC)),
        r(USDC),
        r(SYSTEM),
        r(SYSTEM),
        r(TOKEN_PROGRAM),
        r(SYSTEM),
    ];
    let send = |world: &mut World, t: &Terms, accounts: Vec<AccountMeta>| {
        world
            .env
            .send(world.env.ix(terms_data(t), accounts), &[&organiser])
    };
    // The configured other token, but another mint's account for it.
    let mut wrong_alt = accounts.clone();
    wrong_alt[6] = w(vault(&c, &ALT));
    wrong_alt[7] = r(PRACTICE);
    assert_err(
        send(&mut world, &Terms { alt_index: 0, ..t }, wrong_alt),
        KitError::InvalidAccount,
    );
    // Some other address as the circle, the book, the vault or the token program.
    for (index, wrong) in [
        (2, w(circle_pda(&o, 2))),
        (3, w(book(&o))),
        (4, w(vault(&c, &PRACTICE))),
        (8, r(SYSTEM)),
    ] {
        let mut bad = accounts.clone();
        bad[index] = wrong;
        assert_err(send(&mut world, &t, bad), KitError::InvalidAccount);
    }
    // Trailing data.
    let mut data = terms_data(&t);
    data.push(0);
    assert_err(
        world
            .env
            .send(world.env.ix(data, accounts.clone()), &[&organiser]),
        KitError::InvalidInstruction,
    );
    // Someone naming an organiser who did not sign.
    let stranger = world.env.funded(Keypair::new());
    let mut unsigned = accounts.clone();
    unsigned[0] = w(o);
    let ix = world.env.ix(terms_data(&t), unsigned);
    assert_err(
        world.env.send(ix, &[&stranger]),
        ProgramError::MissingRequiredSignature,
    );

    world.pause(PAUSE_CIRCLES);
    assert_err(send(&mut world, &t, accounts.clone()), Error::Paused);
    world.pause(0);
    assert!(!world.env.exists(&c), "nothing was left behind");
    send(&mut world, &t, accounts).expect("create_circle");
}

#[test]
fn a_circle_may_accept_one_other_token() {
    let mut world = World::local();
    let organiser = world.member(0);
    let t = Terms {
        alt_index: 0,
        ..terms(1, world.now())
    };
    world.create_circle(&organiser, &t, USDC).unwrap();
    let c = circle_pda(&organiser.pubkey(), 1);
    let circle = world.circle(&c);
    assert_eq!((circle.alt_index, circle.alt_mint), (0, ALT.to_bytes()));
    assert!(circle.has_alt());
    let v = vault(&c, &ALT);
    assert_eq!(world.env.owner(&v), Some(TOKEN_PROGRAM));
    assert_eq!(&world.env.data(&v)[..32], ALT.as_ref());
}

#[test]
fn joining_takes_a_seat_and_moves_the_stake() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let organiser = world.member(200 * ONE);
    world.create_circle(&organiser, &t, USDC).unwrap();
    let c = circle_pda(&organiser.pubkey(), 1);

    world.join(&organiser, &c).unwrap();
    let seat = world.seat(&c, &organiser.pubkey());
    assert_eq!(
        (seat.status, seat.tier, seat.stake, seat.credited),
        (SEAT_ACTIVE, TIER_NEW, STAKE, [STAKE, 0])
    );
    assert_eq!((seat.bal, seat.guarantor), ([0, 0], [0; 32]));
    let state = world.receipt(&c, &organiser.pubkey());
    assert_eq!(
        (state.kind, state.seat, state.deposited, state.paid),
        (RECEIPT_MEMBER, 0, [STAKE, 0], [0, 0])
    );
    assert_eq!(
        (state.circle, state.wallet),
        (c.to_bytes(), organiser.pubkey().to_bytes())
    );
    assert_eq!(world.vault_balance(&c, 0), STAKE);
    assert_eq!(held(&world, &c, &organiser), 150 * ONE);
    assert_eq!(world.circle(&c).seats, 1);

    // The same wallet again.
    assert_err(world.join(&organiser, &c), Error::NotEligible);
    // No Genesis Token attested.
    let unknown = world.wallet(200 * ONE);
    assert_err(world.join(&unknown, &c), Error::SgtRequired);
    // A record with no Genesis Token on it. `attest` never writes one that
    // way; the program checks all the same.
    let blank = world.member(200 * ONE);
    let mut history = world.record(&blank.pubkey());
    history.sgt_mint = [0; 32];
    world
        .env
        .set_data(record(&blank.pubkey()), bytes_of(&history));
    assert_err(world.join(&blank, &c), Error::SgtRequired);
    // A default on the record.
    let defaulter = world.member(200 * ONE);
    let mut history = world.record(&defaulter.pubkey());
    history.defaults = 1;
    world
        .env
        .set_data(record(&defaulter.pubkey()), bytes_of(&history));
    assert_err(world.join(&defaulter, &c), Error::HasDefault);
    // Not enough tokens for the stake.
    let poor = world.member(STAKE - 1);
    assert_err(world.join(&poor, &c), token_error(TOKEN_INSUFFICIENT_FUNDS));
    assert!(!world.env.exists(&receipt(&c, &poor.pubkey())));

    // A finished circle on the record makes an established member.
    let regular = world.member(200 * ONE);
    let mut history = world.record(&regular.pubkey());
    history.circles_done = 2;
    world
        .env
        .set_data(record(&regular.pubkey()), bytes_of(&history));
    world.join(&regular, &c).unwrap();
    let seat = world.seat(&c, &regular.pubkey());
    assert_eq!(
        (seat.tier, world.seat_index(&c, &regular.pubkey())),
        (TIER_ESTABLISHED, 1)
    );

    world.pause(PAUSE_CIRCLES);
    let late = world.member(200 * ONE);
    assert_err(world.join(&late, &c), Error::Paused);
    world.pause(0);

    // Another circle's vault, or another wallet's record.
    let other_circle = {
        let other = world.member(0);
        world
            .create_circle(&other, &terms(2, world.now()), USDC)
            .unwrap();
        circle_pda(&other.pubkey(), 2)
    };
    let key = late.pubkey();
    let accounts = vec![
        ws(key),
        r(config()),
        w(c),
        w(receipt(&c, &key)),
        r(record(&key)),
        w(world.env.ata(&key, &USDC)),
        w(vault(&c, &USDC)),
        r(TOKEN_PROGRAM),
        r(SYSTEM),
    ];
    let mut wrong_vault = accounts.clone();
    wrong_vault[6] = w(vault(&other_circle, &USDC));
    assert_err(
        world
            .env
            .send(world.env.ix(vec![JOIN], wrong_vault), &[&late]),
        KitError::InvalidAccount,
    );
    let mut borrowed_record = accounts.clone();
    borrowed_record[4] = r(record(&regular.pubkey()));
    assert_err(
        world
            .env
            .send(world.env.ix(vec![JOIN], borrowed_record), &[&late]),
        Error::SgtRequired,
    );

    world.join(&late, &c).unwrap();
    let last = world.member(200 * ONE);
    world.join(&last, &c).unwrap();
    assert_eq!(world.circle(&c).seats, 4);
    let extra = world.member(200 * ONE);
    assert_err(world.join(&extra, &c), Error::CircleFull);
    assert_eq!(world.vault_balance(&c, 0), 4 * STAKE);
}

#[test]
fn a_practice_circle_asks_for_no_genesis_token() {
    let mut world = World::local();
    let organiser = world.wallet(200 * ONE);
    let t = terms(1, world.now());
    world.create_circle(&organiser, &t, PRACTICE).unwrap();
    let c = circle_pda(&organiser.pubkey(), 1);
    assert!(world.circle(&c).practice());
    // No record at all, and a record with a default: both may practise.
    world.join(&organiser, &c).unwrap();
    assert_eq!(world.seat(&c, &organiser.pubkey()).tier, TIER_NEW);
    let defaulter = world.member(200 * ONE);
    let mut history = world.record(&defaulter.pubkey());
    history.defaults = 3;
    world
        .env
        .set_data(record(&defaulter.pubkey()), bytes_of(&history));
    world.join(&defaulter, &c).unwrap();
    assert_eq!(world.vault_balance(&c, 0), 2 * STAKE);
    assert_eq!(
        world.env.token_balance(&vault(&c, &PRACTICE)),
        2 * STAKE,
        "the stake is in the practice mint"
    );
}

#[test]
fn leaving_refunds_everything_and_frees_the_seat() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = {
        let organiser = world.member(200 * ONE);
        world.create_circle(&organiser, &t, USDC).unwrap();
        let c = circle_pda(&organiser.pubkey(), 1);
        let others = [world.member(200 * ONE), world.member(200 * ONE)];
        let mut members = vec![organiser];
        members.extend(others);
        for member in &members {
            world.join(member, &c).unwrap();
        }
        (c, members)
    };
    let leaver = &members[1];
    world.deposit(leaver, &c, 0, 30 * ONE).unwrap();
    assert_eq!(held(&world, &c, leaver), 120 * ONE);
    assert_eq!(world.vault_balance(&c, 0), 3 * STAKE + 30 * ONE);

    // A stranger has no receipt; a member cannot use another's.
    let stranger = world.member(0);
    assert_err(world.leave(&stranger, &c), KitError::InvalidAccount);
    let key = members[2].pubkey();
    let accounts = vec![
        ws(key),
        w(c),
        w(receipt(&c, &leaver.pubkey())),
        w(world.env.ata(&key, &USDC)),
        w(vault(&c, &USDC)),
        w(world.env.ata(&key, &ALT)),
        w(vault(&c, &ALT)),
        r(TOKEN_PROGRAM),
    ];
    assert_err(
        world
            .env
            .send(world.env.ix(vec![LEAVE], accounts), &[&members[2]]),
        Error::Unauthorized,
    );

    let lamports = world.env.lamports(&leaver.pubkey());
    let rent = world.env.lamports(&receipt(&c, &leaver.pubkey()));
    world.leave(leaver, &c).unwrap();
    assert_eq!(held(&world, &c, leaver), 200 * ONE, "stake and deposit");
    assert_eq!(world.vault_balance(&c, 0), 2 * STAKE);
    assert!(!world.env.exists(&receipt(&c, &leaver.pubkey())));
    assert_eq!(
        world.env.lamports(&leaver.pubkey()),
        lamports + rent - 5_000
    );
    let circle = world.circle(&c);
    assert_eq!(circle.seats, 2);
    assert_eq!(circle.seat[1].status, SEAT_VACANT);
    assert_eq!(circle.seat[1].member, [0; 32]);
    assert_err(world.leave(leaver, &c), KitError::InvalidAccount);

    // The freed seat is the next one taken, and the leaver may come back.
    let newcomer = world.member(200 * ONE);
    world.join(&newcomer, &c).unwrap();
    assert_eq!(world.seat_index(&c, &newcomer.pubkey()), 1);
    world.join(leaver, &c).unwrap();
    assert_eq!(world.seat_index(&c, &leaver.pubkey()), 3);

    // Once drawn nobody leaves.
    world.start(&c, [1; 32]).unwrap();
    assert_err(world.leave(leaver, &c), Error::CircleNotForming);
}

#[test]
fn a_guarantor_stands_behind_one_seat() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let organiser = world.member(200 * ONE);
    world.create_circle(&organiser, &t, USDC).unwrap();
    let c = circle_pda(&organiser.pubkey(), 1);
    let member = world.member(200 * ONE);
    world.join(&organiser, &c).unwrap();
    world.join(&member, &c).unwrap();
    let guarantor = world.wallet(500 * ONE);
    let g = guarantor.pubkey();

    assert_err(world.guarantee(&guarantor, &c, 1, 0), Error::InvalidAmount);
    assert_err(
        world.guarantee(&guarantor, &c, 2, 10 * ONE),
        Error::NotEligible,
    );
    assert_err(
        world.guarantee(&guarantor, &c, 40, 10 * ONE),
        Error::NotEligible,
    );
    // A member of the circle guarantees nobody in it.
    assert_err(
        world.guarantee(&organiser, &c, 1, 10 * ONE),
        Error::NotEligible,
    );

    world.guarantee(&guarantor, &c, 1, 80 * ONE).unwrap();
    world.guarantee(&guarantor, &c, 1, 20 * ONE).unwrap();
    let seat = world.seat(&c, &member.pubkey());
    assert_eq!((seat.guarantor, seat.guarantee), (g.to_bytes(), 100 * ONE));
    assert_eq!(seat.stake, STAKE, "the member's own stake is separate");
    assert_eq!(world.circle(&c).guaranteed, 100 * ONE);
    let state = world.receipt(&c, &g);
    assert_eq!(
        (state.kind, state.seat, state.deposited),
        (RECEIPT_GUARANTOR, 1, [100 * ONE, 0])
    );
    assert_eq!(world.vault_balance(&c, 0), 2 * STAKE + 100 * ONE);
    world.assert_solvent(&c, &[organiser.pubkey(), member.pubkey(), g]);

    // One guarantor a seat, one seat a guarantor, and never a member too.
    let second = world.wallet(500 * ONE);
    assert_err(
        world.guarantee(&second, &c, 1, 10 * ONE),
        Error::NotEligible,
    );
    assert_err(
        world.guarantee(&guarantor, &c, 0, 10 * ONE),
        Error::NotEligible,
    );
    world.attest(&g);
    assert_err(world.join(&guarantor, &c), KitError::AlreadyInitialized);
    // While the circle runs the guarantee is locked.
    world.pay(&c, &g, 0).unwrap();
    assert_eq!(world.receipt(&c, &g).paid, [0, 0]);
    assert_err(world.close_receipt(&guarantor, &c), Error::NotClosed);

    world.pause(PAUSE_DEPOSITS);
    assert_err(world.guarantee(&second, &c, 0, 10 * ONE), Error::Paused);
    world.pause(0);
}

#[test]
fn first_guarantee_requires_the_reviewed_member_and_an_empty_slot() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let member = world.member(200 * ONE);
    let next = world.member(200 * ONE);
    let guarantor = world.wallet(500 * ONE);
    world.create_circle(&member, &t, USDC).unwrap();
    let c = circle_pda(&member.pubkey(), 1);
    world.join(&member, &c).unwrap();

    // The seat changed hands while the wallet prompt was open.
    world.leave(&member, &c).unwrap();
    world.join(&next, &c).unwrap();
    assert_err(
        world.guarantee_for(&guarantor, &c, 0, 10 * ONE, Some(member.pubkey())),
        Error::NotEligible,
    );
    assert_eq!(world.vault_balance(&c, 0), STAKE);

    world
        .guarantee_for(&guarantor, &c, 0, 10 * ONE, Some(next.pubkey()))
        .unwrap();
    assert_err(
        world.guarantee_for(&guarantor, &c, 0, 10 * ONE, Some(next.pubkey())),
        Error::NotEligible,
    );
    assert_eq!(world.vault_balance(&c, 0), STAKE + 10 * ONE);
    assert_eq!(
        world.receipt(&c, &guarantor.pubkey()).deposited,
        [10 * ONE, 0]
    );
    world.assert_solvent(&c, &[next.pubkey(), guarantor.pubkey()]);
}

#[test]
fn a_guarantor_is_refunded_when_its_member_leaves() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let organiser = world.member(200 * ONE);
    world.create_circle(&organiser, &t, USDC).unwrap();
    let c = circle_pda(&organiser.pubkey(), 1);
    let member = world.member(200 * ONE);
    world.join(&organiser, &c).unwrap();
    world.join(&member, &c).unwrap();
    let guarantor = world.wallet(500 * ONE);
    let g = guarantor.pubkey();
    world.guarantee(&guarantor, &c, 1, 80 * ONE).unwrap();

    world.leave(&member, &c).unwrap();
    assert_eq!(world.circle(&c).guaranteed, 0);
    world.assert_solvent(&c, &[organiser.pubkey(), g]);
    // The next member of that seat is not guaranteed by the old receipt.
    let next = world.member(200 * ONE);
    world.join(&next, &c).unwrap();
    assert_eq!(world.seat(&c, &next.pubkey()).guarantee, 0);
    assert_err(
        world.guarantee(&guarantor, &c, 1, 10 * ONE),
        Error::NotEligible,
    );
    assert_err(world.close_receipt(&guarantor, &c), Error::StillOwed);

    // Anyone sends the refund; it goes to the guarantor's own account.
    world.pay(&c, &g, 0).unwrap();
    assert_eq!(world.balance(&c, &g, 0), 500 * ONE);
    assert_eq!(world.receipt(&c, &g).paid, [80 * ONE, 0]);
    world.pay(&c, &g, 0).unwrap();
    assert_eq!(world.balance(&c, &g, 0), 500 * ONE, "paid once");
    world.assert_solvent(&c, &[organiser.pubkey(), next.pubkey(), g]);

    // With the receipt closed the wallet can stand behind a seat again.
    world.close_receipt(&guarantor, &c).unwrap();
    assert!(!world.env.exists(&receipt(&c, &g)));
    world.guarantee(&guarantor, &c, 1, 10 * ONE).unwrap();
    assert_eq!(world.seat(&c, &next.pubkey()).guarantee, 10 * ONE);
}

#[test]
fn a_circle_starts_when_full_or_after_its_deadline() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let organiser = world.member(200 * ONE);
    world.create_circle(&organiser, &t, USDC).unwrap();
    let c = circle_pda(&organiser.pubkey(), 1);
    let second = world.member(200 * ONE);
    world.join(&organiser, &c).unwrap();
    world.join(&second, &c).unwrap();

    assert_err(world.start(&c, [5; 32]), Error::TooEarly);
    world.env.set_time(t.fill_deadline + 1);
    // Past the deadline, but two seats are not a circle.
    assert_err(world.start(&c, [5; 32]), Error::TooEarly);
    world.env.set_time(t.fill_deadline - 10);
    let third = world.member(200 * ONE);
    world.join(&third, &c).unwrap();
    assert_err(world.start(&c, [5; 32]), Error::TooEarly);
    world.env.set_time(t.fill_deadline);
    assert_err(world.start(&c, [5; 32]), Error::TooEarly);
    // Nothing but the seed after the opcode.
    let mut long = world.start_ix(&c, [5; 32]);
    long.data.push(0);
    world.env.set_time(t.fill_deadline + 1);
    assert_err(world.env.send_payer(long), KitError::InvalidInstruction);

    world.start(&c, [5; 32]).unwrap();
    let circle = world.circle(&c);
    assert_eq!(
        (circle.status, circle.rounds, circle.seats),
        (STATUS_DRAWN, 3, 3)
    );
    let mut order = circle.order[..3].to_vec();
    order.sort();
    assert_eq!(order, [0, 1, 2]);
    assert!(circle.order[3..].iter().all(|&seat| seat == NO_SEAT));
    // The program drew what the same function draws on the host.
    let mut expected = world.circle(&c);
    expected.status = STATUS_FORMING;
    draw(&mut expected, &[5; 32]);
    assert_eq!(circle.order, expected.order);

    assert_err(world.start(&c, [6; 32]), Error::CircleNotForming);
    let late = world.member(200 * ONE);
    assert_err(world.join(&late, &c), Error::CircleNotForming);
    assert_err(
        world.guarantee(&late, &c, 0, 10 * ONE),
        Error::CircleNotForming,
    );
    assert_err(world.cancel(&c), Error::CircleNotForming);
}

#[test]
fn a_full_circle_starts_before_its_deadline() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, _) = world.forming(&t, USDC, 200 * ONE);
    world.start(&c, [9; 32]).unwrap();
    let circle = world.circle(&c);
    assert_eq!((circle.status, circle.rounds), (STATUS_DRAWN, 4));
    // Different seeds draw different orders (these two do).
    let mut other = world.circle(&c);
    other.status = STATUS_FORMING;
    draw(&mut other, &[10; 32]);
    assert_ne!(circle.order, other.order);
}

#[test]
fn only_the_vrf_program_delivers_a_draw() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.forming(&t, USDC, 200 * ONE);
    let mut data = vec![ON_DRAW];
    data.extend_from_slice(&[42; 32]);
    // The VRF program's signer for this program: its address is known, but
    // only the VRF program can sign for it.
    assert_eq!(
        VRF_CALLBACK_SIGNER,
        Address::find_program_address(&[b"identity", ID.as_ref()], &vrf::VRF_PROGRAM_ID).0
    );
    let unsigned = world
        .env
        .ix(data.clone(), vec![r(VRF_CALLBACK_SIGNER), w(c)]);
    assert_err(world.env.send_payer(unsigned), Error::Unauthorized);
    let impostor = world.env.ix(data, vec![rs(members[0].pubkey()), w(c)]);
    assert_err(
        world.env.send(impostor, &[&members[0]]),
        Error::Unauthorized,
    );
    assert_eq!(world.circle(&c).status, STATUS_FORMING);
}

#[test]
fn activation_starts_the_clock_of_round_one() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.forming(&t, USDC, 200 * ONE);
    assert_err(world.activate(&c), Error::NotEligible);
    world.start(&c, [3; 32]).unwrap();
    world.env.set_time(world.now() + 77);

    world.activate(&c).unwrap();
    let circle = world.circle(&c);
    assert_eq!(
        (circle.status, circle.phase, circle.round),
        (STATUS_ACTIVE, PHASE_SETTLED, 1)
    );
    assert_eq!(circle.start_at, world.now());
    assert_eq!(opens_at(&circle), world.now());
    assert_eq!(
        world.env.owner(&c),
        Some(ID),
        "local mode delegates nothing"
    );
    assert_err(world.activate(&c), Error::NotEligible);
    assert_err(world.leave(&members[0], &c), Error::CircleNotForming);
    assert_err(world.start(&c, [3; 32]), Error::CircleNotForming);
}

#[test]
fn a_circle_that_never_filled_is_cancelled_and_refunded() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let organiser = world.member(200 * ONE);
    let o = organiser.pubkey();
    world.create_circle(&organiser, &t, USDC).unwrap();
    let c = circle_pda(&o, 1);
    let member = world.member(200 * ONE);
    let m = member.pubkey();
    world.join(&organiser, &c).unwrap();
    world.join(&member, &c).unwrap();
    world.deposit(&member, &c, 0, 40 * ONE).unwrap();
    let guarantor = world.wallet(500 * ONE);
    let g = guarantor.pubkey();
    world.guarantee(&guarantor, &c, 1, 80 * ONE).unwrap();
    let wallets = [o, m, g];

    assert_err(world.cancel(&c), Error::TooEarly);
    world.env.set_time(t.fill_deadline);
    assert_err(world.cancel(&c), Error::TooEarly);
    world.env.set_time(t.fill_deadline + 1);
    // Nothing is paid out of a circle that is still forming.
    world.pay(&c, &m, 0).unwrap();
    assert_eq!(world.receipt(&c, &m).paid, [0, 0]);
    assert_err(world.close_circle_as(&organiser, &c), Error::NotClosed);

    world.cancel(&c).unwrap();
    assert_eq!(world.circle(&c).status, STATUS_CANCELLED);
    assert_err(world.cancel(&c), Error::CircleNotForming);
    assert_err(world.join(&guarantor, &c), Error::CircleNotForming);
    assert_err(world.deposit(&member, &c, 0, ONE), Error::NotEligible);
    assert_err(world.start(&c, [0; 32]), Error::CircleNotForming);
    world.assert_solvent(&c, &wallets);

    // Closing needs the vault empty: the token program refuses otherwise.
    assert_err(
        world.close_circle_as(&organiser, &c),
        token_error(TOKEN_HAS_BALANCE),
    );
    assert_err(world.close_receipt(&member, &c), Error::StillOwed);

    for wallet in &wallets {
        world.pay(&c, wallet, 0).unwrap();
        world.pay(&c, wallet, 0).unwrap();
    }
    assert_eq!(
        (
            world.balance(&c, &o, 0),
            world.balance(&c, &m, 0),
            world.balance(&c, &g, 0)
        ),
        (200 * ONE, 200 * ONE, 500 * ONE)
    );
    assert_eq!(world.vault_balance(&c, 0), 0);
    world.assert_solvent(&c, &wallets);

    // Receipts close to their own wallets only.
    let key = m;
    let accounts = vec![ws(key), r(c), w(receipt(&c, &g))];
    assert_err(
        world
            .env
            .send(world.env.ix(vec![CLOSE_RECEIPT], accounts), &[&member]),
        Error::Unauthorized,
    );
    world.close_receipt(&member, &c).unwrap();
    world.close_receipt(&guarantor, &c).unwrap();

    assert_err(world.close_circle_as(&member, &c), Error::Unauthorized);
    let before = world.env.lamports(&o);
    let rent: u64 = [c, book(&c), vault(&c, &USDC)]
        .iter()
        .map(|a| world.env.lamports(a))
        .sum();
    world.close_circle_as(&organiser, &c).unwrap();
    for account in [c, vault(&c, &USDC)] {
        assert!(!world.env.exists(&account));
    }
    let kept = world.assert_book_retired(&c);
    assert_eq!(world.env.lamports(&o), before + rent - kept - 5_000);
    // With the circle gone its last receipt still closes.
    world.close_receipt(&organiser, &c).unwrap();
    assert!(!world.env.exists(&receipt(&c, &o)));
}

#[test]
fn a_circle_with_three_seats_is_not_cancelled() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let organiser = world.member(200 * ONE);
    world.create_circle(&organiser, &t, USDC).unwrap();
    let c = circle_pda(&organiser.pubkey(), 1);
    world.join(&organiser, &c).unwrap();
    for _ in 0..2 {
        let member = world.member(200 * ONE);
        world.join(&member, &c).unwrap();
    }
    world.env.set_time(t.fill_deadline + 1);
    assert_err(world.cancel(&c), Error::NotEligible);
    world.start(&c, [0; 32]).unwrap();
}

#[test]
fn unknown_instructions_are_refused() {
    let mut world = World::local();
    for data in [vec![], vec![29], vec![195], vec![255]] {
        let ix = world.env.ix(data, vec![w(config())]);
        assert_err(world.env.send_payer(ix), Error::InvalidInstruction);
    }
    // Every instruction refuses an account list that is too short.
    for opcode in 0..=28u8 {
        let ix = world.env.ix(vec![opcode], vec![]);
        assert_err(world.env.send_payer(ix), ProgramError::NotEnoughAccountKeys);
    }
}

/// Once a circle is closed its address is an empty system account that
/// anyone may send lamports to. That must not stop the receipts still
/// left from closing: nothing can be owed on them any more.
#[test]
fn lamports_sent_to_a_closed_circle_do_not_lock_its_receipts() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let organiser = world.member(200 * ONE);
    world.create_circle(&organiser, &t, USDC).unwrap();
    let c = circle_pda(&organiser.pubkey(), 1);
    let member = world.member(200 * ONE);
    world.join(&organiser, &c).unwrap();
    world.join(&member, &c).unwrap();
    world.env.set_time(t.fill_deadline + 1);
    world.cancel(&c).unwrap();
    for wallet in [organiser.pubkey(), member.pubkey()] {
        world.pay(&c, &wallet, 0).unwrap();
    }
    world.close_circle_as(&organiser, &c).unwrap();
    assert!(!world.env.exists(&c));

    // A stranger funds the empty address with an account's rent.
    let stranger = world.env.funded(Keypair::new());
    let mut data = vec![2, 0, 0, 0];
    data.extend_from_slice(&1_000_000u64.to_le_bytes());
    let transfer = Instruction {
        program_id: SYSTEM,
        accounts: vec![ws(stranger.pubkey()), w(c)],
        data,
    };
    world.env.send(transfer, &[&stranger]).unwrap();
    assert_eq!(world.env.owner(&c), Some(SYSTEM));

    world.close_receipt(&member, &c).unwrap();
    world.close_receipt(&organiser, &c).unwrap();
    assert!(!world.env.exists(&receipt(&c, &member.pubkey())));
}
