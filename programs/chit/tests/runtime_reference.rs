#![cfg(feature = "runtime-tests")]
//! The reference account in local mode: who creates it, who posts, and
//! what a post may do. The move, confidence and time rules are rollup-kit's
//! (`reference::check_post`); here they are checked through the program.

mod common;
use common::*;

fn slot(world: &World, index: usize) -> RefSlot {
    world.env.get::<Ref>(&world.reference()).slots[index]
}

#[test]
fn the_reporter_creates_the_reference_once() {
    let mut world = World::new();
    world.init(LOCAL).unwrap();
    let stranger = world.env.funded(Keypair::new());
    assert_err(world.init_ref_as(&stranger), Error::Unauthorized);
    // The admin is not the reporter either.
    let admin = world.env.payer.insecure_clone();
    assert_err(world.init_ref_as(&admin), Error::Unauthorized);

    // Some other address as the reference account, `Ref` at another nonce
    // than the data's, a nonce of zeros, or none.
    let reporter = world.reporter.insecure_clone();
    let nonce = [1; 8];
    let good = world.init_ref_ix(&reporter.pubkey(), nonce);
    for (wrong, data, error) in [
        (
            w(live_at(&SYSTEM, &nonce)),
            good.data.clone(),
            KitError::InvalidAccount,
        ),
        (
            w(ref_at(&[2; 8])),
            good.data.clone(),
            KitError::InvalidAccount,
        ),
        (
            w(ref_at(&[0; 8])),
            vec![INIT_REF, 0, 0, 0, 0, 0, 0, 0, 0],
            KitError::InvalidValue,
        ),
        (
            w(ref_at(&nonce)),
            vec![INIT_REF],
            KitError::InvalidInstruction,
        ),
    ] {
        let mut accounts = good.accounts.clone();
        accounts[3] = wrong;
        assert_err(
            world.env.send(world.env.ix(data, accounts), &[&reporter]),
            error,
        );
    }

    world.init_ref_with(&reporter, nonce).expect("init_ref");
    assert_eq!(world.ref_nonce(), nonce, "the sponsor keeps the nonce");
    assert_eq!(world.env.owner(&ref_at(&nonce)), Some(ID));
    assert_eq!(world.env.data(&ref_at(&nonce)).len(), size_of::<Ref>());
    let state = world.env.get::<Ref>(&ref_at(&nonce));
    assert!(state
        .slots
        .iter()
        .all(|slot| slot.px.value == 0 && slot.px.sequence == 0 && slot.flags == 0));
    // A second one only once the first is gone, whatever its nonce, and the
    // current one must be the one the sponsor names.
    assert_err(world.init_ref(), KitError::AlreadyInitialized);
    let mut bad = world.init_ref_ix(&reporter.pubkey(), [3; 8]);
    bad.accounts[7] = r(ref_at(&[2; 8]));
    assert_err(world.env.send(bad, &[&reporter]), KitError::InvalidAccount);
    let mut short = world.init_ref_ix(&reporter.pubkey(), [3; 8]);
    short.accounts.truncate(7);
    assert_err(
        world.env.send(short, &[&reporter]),
        ProgramError::NotEnoughAccountKeys,
    );
}

#[test]
fn only_the_reporter_posts() {
    let mut world = World::new();
    world.init(LOCAL).unwrap();
    world.init_ref().unwrap();
    let now = world.now();
    let stranger = world.env.funded(Keypair::new());
    assert_err(
        world.post_ref_as(&stranger, 0, USD_PX, 0, now, 0),
        Error::Unauthorized,
    );
    let admin = world.env.payer.insecure_clone();
    assert_err(
        world.post_ref_as(&admin, 0, USD_PX, 0, now, 0),
        Error::Unauthorized,
    );
    // The reporter's address without its signature.
    let mut data = vec![POST_REF, 0];
    data.extend_from_slice(&USD_PX.to_le_bytes());
    data.extend_from_slice(&0u64.to_le_bytes());
    data.extend_from_slice(&now.to_le_bytes());
    data.push(0);
    let unsigned = vec![
        r(world.reporter.pubkey()),
        r(config()),
        r(sponsor()),
        w(world.reference()),
    ];
    assert_err(
        world
            .env
            .send(world.env.ix(data.clone(), unsigned), &[&stranger]),
        Error::Unauthorized,
    );
    assert_eq!(slot(&world, 0).px.value, 0, "nothing was posted");

    // Another program's account as the reference.
    let reporter = world.reporter.insecure_clone();
    let wrong = vec![
        rs(reporter.pubkey()),
        r(config()),
        r(sponsor()),
        w(config()),
    ];
    assert_err(
        world
            .env
            .send(world.env.ix(data.clone(), wrong), &[&reporter]),
        KitError::InvalidAccount,
    );
    // `Ref` at another nonce than the sponsor's, or something else as the sponsor.
    for (index, wrong) in [(3, w(ref_at(&[5; 8]))), (2, r(config()))] {
        let mut accounts = vec![
            rs(reporter.pubkey()),
            r(config()),
            r(sponsor()),
            w(world.reference()),
        ];
        accounts[index] = wrong;
        assert_err(
            world
                .env
                .send(world.env.ix(data.clone(), accounts), &[&reporter]),
            KitError::InvalidAccount,
        );
    }

    world.post(0, USD_PX, 0).expect("the reporter posts");
    let posted = slot(&world, 0);
    assert_eq!(
        (
            posted.px.value,
            posted.px.confidence,
            posted.px.publish_time,
            posted.px.sequence
        ),
        (USD_PX, 0, now, 1)
    );
}

#[test]
fn a_post_names_a_slot_and_known_flags_and_nothing_more() {
    let mut world = World::new();
    world.init(LOCAL).unwrap();
    world.init_ref().unwrap();
    let now = world.now();
    let reporter = world.reporter.insecure_clone();
    // Sixteen slots, one flag bit.
    assert_err(
        world.post_ref_as(&reporter, REF_SLOTS as u8, USD_PX, 0, now, 0),
        Error::InvalidInstruction,
    );
    assert_err(
        world.post_ref_as(&reporter, 0, USD_PX, 0, now, 2),
        Error::InvalidInstruction,
    );
    // Trailing or missing data.
    let mut data = vec![POST_REF, 0];
    data.extend_from_slice(&USD_PX.to_le_bytes());
    data.extend_from_slice(&0u64.to_le_bytes());
    data.extend_from_slice(&now.to_le_bytes());
    let accounts = vec![
        rs(reporter.pubkey()),
        r(config()),
        r(sponsor()),
        w(world.reference()),
    ];
    let send = |world: &mut World, data: Vec<u8>| {
        world
            .env
            .send(world.env.ix(data, accounts.clone()), &[&reporter])
    };
    assert_err(send(&mut world, data.clone()), KitError::InvalidInstruction);
    let mut long = data.clone();
    long.extend_from_slice(&[0, 0]);
    assert_err(send(&mut world, long), KitError::InvalidInstruction);

    // A price from before registration must not be inherited by a new mint.
    assert_err(
        world.post_ref_as(&reporter, 15, ALT_PX, 7, now, REF_REFUSE),
        Error::InvalidInstruction,
    );
    let admin = world.env.payer.insecure_clone();
    let mints = [ALT.to_bytes(), [0xA4; 32]];
    world
        .set_config_with_alts(&admin, [0; 32], 0, mints)
        .unwrap();
    // The last slot, with the refuse flag.
    world
        .post_ref_as(&reporter, 15, ALT_PX, 7, now, REF_REFUSE)
        .unwrap();
    let posted = slot(&world, 15);
    assert_eq!(
        (posted.px.value, posted.px.confidence, posted.flags),
        (ALT_PX, 7, REF_REFUSE)
    );
    // A later post clears it again.
    world.env.set_time(now + 1);
    world
        .post_ref_as(&reporter, 15, ALT_PX, 0, now + 1, 0)
        .unwrap();
    assert_eq!(
        (slot(&world, 15).flags, slot(&world, 15).px.sequence),
        (0, 2)
    );
    // Other slots were not touched.
    assert_eq!(slot(&world, 14).px.sequence, 0);
    for change in [
        [mints[0], [0; 32]],
        [mints[0], [0xA5; 32]],
        [mints[1], mints[0]],
    ] {
        assert_err(
            world.set_config_with_alts(&admin, [0; 32], 0, change),
            Error::InvalidInstruction,
        );
    }
    assert_eq!(world.env.get::<Config>(&config()).alt_mints, mints);
}

#[test]
fn a_post_cannot_jump_be_vague_or_lie_about_its_time() {
    let mut world = World::new();
    world.init(LOCAL).unwrap();
    world.init_ref().unwrap();
    let reporter = world.reporter.insecure_clone();
    let start = world.now();
    // The first post may be anything positive and certain enough.
    assert_err(
        world.post_ref_as(&reporter, 0, 0, 0, start, 0),
        KitError::InvalidValue,
    );
    assert_err(
        world.post_ref_as(&reporter, 0, -5, 0, start, 0),
        KitError::InvalidValue,
    );
    // Confidence above 1% of the value.
    assert_err(
        world.post_ref_as(&reporter, 0, USD_PX, USD_PX as u64 / 100 + 1, start, 0),
        KitError::ConfidenceTooWide,
    );
    // More than two seconds ahead of the clock.
    assert_err(
        world.post_ref_as(&reporter, 0, USD_PX, 0, start + 3, 0),
        KitError::StalePost,
    );
    world
        .post_ref_as(&reporter, 0, USD_PX, USD_PX as u64 / 100, start, 0)
        .unwrap();

    // Not newer than the last post.
    assert_err(
        world.post_ref_as(&reporter, 0, USD_PX, 0, start, 0),
        KitError::StalePost,
    );
    assert_err(
        world.post_ref_as(&reporter, 0, USD_PX, 0, start - 1, 0),
        KitError::StalePost,
    );
    // Ten seconds later a post may move 0.5% and 0.1% a second: 1.5%.
    world.env.set_time(start + 10);
    let limit = USD_PX / 10_000 * 150;
    for value in [USD_PX + limit + 1, USD_PX - limit - 1] {
        assert_err(
            world.post_ref_as(&reporter, 0, value, 0, start + 10, 0),
            KitError::MoveTooLarge,
        );
    }
    assert_eq!(
        slot(&world, 0).px.value,
        USD_PX,
        "a refused post writes nothing"
    );
    world
        .post_ref_as(&reporter, 0, USD_PX + limit, 0, start + 10, 0)
        .expect("a move at the cap");
    assert_eq!(slot(&world, 0).px.value, USD_PX + limit);
    // However long the silence, never more than 10% at once.
    world.env.set_time(start + 100_000);
    let previous = USD_PX + limit;
    assert_err(
        world.post_ref_as(
            &reporter,
            0,
            previous + previous / 10 + 1,
            0,
            start + 100_000,
            0,
        ),
        KitError::MoveTooLarge,
    );
    world
        .post_ref_as(
            &reporter,
            0,
            previous + previous / 10,
            0,
            start + 100_000,
            0,
        )
        .unwrap();
    // A slot's cap is its own: another slot starts from nothing.
    world
        .post_ref_as(&reporter, 1, INR_PX, 0, start + 100_000, 0)
        .unwrap();
    assert_eq!(slot(&world, 1).px.sequence, 1);
}
