#![cfg(feature = "runtime-tests")]
//! Where the tokens are, in local mode: deposits, the credit into the
//! rollup ledger, withdrawals requested there and paid on mainnet, and the
//! end of a circle with an empty vault.

mod common;
use common::*;

const TOKEN_INSUFFICIENT_FUNDS: u32 = 1;
const TOKEN_HAS_BALANCE: u32 = 11;

fn keys(members: &[Keypair]) -> Vec<Address> {
    members.iter().map(|m| m.pubkey()).collect()
}

fn deposit_accounts(world: &World, c: &Address, wallet: &Address) -> Vec<AccountMeta> {
    vec![
        rs(*wallet),
        r(config()),
        r(*c),
        w(receipt(c, wallet)),
        w(world.env.ata(wallet, &USDC)),
        w(vault(c, &USDC)),
        r(TOKEN_PROGRAM),
    ]
}

fn deposit_data(k: u8, amount: u64) -> Vec<u8> {
    let mut data = vec![DEPOSIT, k];
    data.extend_from_slice(&amount.to_le_bytes());
    data
}

#[test]
fn a_deposit_raises_the_receipt_and_moves_the_tokens() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.forming(&t, USDC, 1_000 * ONE);
    let (alice, a) = (&members[0], members[0].pubkey());

    // While the circle is forming a deposit waits on the receipt.
    world.deposit(alice, &c, 0, 120 * ONE).unwrap();
    let state = world.receipt(&c, &a);
    assert_eq!(
        (state.deposited, state.paid),
        ([STAKE + 120 * ONE, 0], [0, 0])
    );
    assert_eq!(world.vault_balance(&c, 0), 4 * STAKE + 120 * ONE);
    assert_eq!(world.balance(&c, &a, 0), 1_000 * ONE - STAKE - 120 * ONE);
    assert_eq!(world.seat(&c, &a).bal, [0, 0], "not credited yet");
    assert_err(world.credit(&c, &a), Error::NotActive);

    assert_err(world.deposit(alice, &c, 0, 0), Error::InvalidAmount);
    // This circle has no other token.
    assert_err(world.deposit(alice, &c, 1, ONE), Error::InvalidAmount);
    assert_err(world.deposit(alice, &c, 2, ONE), Error::InvalidAmount);
    assert_err(
        world.deposit(alice, &c, 0, 2_000 * ONE),
        ProgramError::Custom(TOKEN_INSUFFICIENT_FUNDS),
    );
    // Trailing data.
    let mut long = deposit_data(0, ONE);
    long.push(0);
    let accounts = deposit_accounts(&world, &c, &a);
    assert_err(
        world
            .env
            .send(world.env.ix(long, accounts.clone()), &[alice]),
        KitError::InvalidInstruction,
    );
    // Another member's receipt, a stranger's missing one, another circle's
    // vault, some other program as the token program.
    let bob = members[1].pubkey();
    let other = {
        let organiser = world.member(0);
        world
            .create_circle(&organiser, &terms(2, world.now()), USDC)
            .unwrap();
        circle_pda(&organiser.pubkey(), 2)
    };
    for (index, wrong, error) in [
        (
            3,
            w(receipt(&c, &bob)),
            ProgramError::from(Error::Unauthorized),
        ),
        (3, w(receipt(&other, &a)), KitError::InvalidAccount.into()),
        (5, w(vault(&other, &USDC)), KitError::InvalidAccount.into()),
        (6, r(SYSTEM), KitError::InvalidAccount.into()),
        (2, r(other), KitError::InvalidAccount.into()),
    ] {
        let mut bad = accounts.clone();
        bad[index] = wrong;
        assert_err(
            world
                .env
                .send(world.env.ix(deposit_data(0, ONE), bad), &[alice]),
            error,
        );
    }
    // A guarantor's receipt is not a seat.
    let guarantor = world.wallet(500 * ONE);
    world.guarantee(&guarantor, &c, 1, 10 * ONE).unwrap();
    assert_err(world.deposit(&guarantor, &c, 0, ONE), Error::NotEligible);

    world.pause(PAUSE_DEPOSITS);
    assert_err(world.deposit(alice, &c, 0, ONE), Error::Paused);
    world.pause(0);
    assert_eq!(world.receipt(&c, &a).deposited[0], STAKE + 120 * ONE);
}

#[test]
fn credit_copies_deposits_into_the_seat_once() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.forming(&t, USDC, 1_000 * ONE);
    let (alice, a) = (&members[0], members[0].pubkey());
    world.deposit(alice, &c, 0, 120 * ONE).unwrap();
    let guarantor = world.wallet(500 * ONE);
    world.guarantee(&guarantor, &c, 1, 10 * ONE).unwrap();
    world.start(&c, [0; 32]).unwrap();
    world.activate(&c).unwrap();
    world.seal(&c).unwrap();

    // Anyone credits anyone; the stake is not a balance.
    world.credit(&c, &a).unwrap();
    let seat = world.seat(&c, &a);
    assert_eq!(
        (seat.bal, seat.credited, seat.stake),
        ([120 * ONE, 0], [STAKE + 120 * ONE, 0], STAKE)
    );
    world.credit(&c, &a).unwrap();
    assert_eq!(world.seat(&c, &a).bal[0], 120 * ONE);
    // A deposit while the circle runs.
    world.deposit(alice, &c, 0, 30 * ONE).unwrap();
    assert_eq!(world.seat(&c, &a).bal[0], 120 * ONE);
    world.credit(&c, &a).unwrap();
    assert_eq!(world.seat(&c, &a).bal[0], 150 * ONE);

    // A guarantor's receipt credits nothing, nor does another circle's.
    assert_err(world.credit(&c, &guarantor.pubkey()), Error::NotEligible);
    let (other, others) = world.active(&terms(2, world.now()), 1_000 * ONE);
    let accounts = vec![w(c), r(receipt(&other, &others[0].pubkey()))];
    assert_err(
        world.env.send_payer(world.env.ix(vec![CREDIT], accounts)),
        KitError::InvalidAccount,
    );
    let mut wallets = keys(&members);
    wallets.push(guarantor.pubkey());
    world.assert_solvent(&c, &wallets);
}

#[test]
fn a_withdrawal_is_requested_in_the_ledger_and_paid_from_the_vault() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.active(&t, 1_000 * ONE);
    let (alice, a) = (&members[0], members[0].pubkey());
    let bob = members[1].pubkey();
    world.deposit(alice, &c, 0, 300 * ONE).unwrap();

    assert_err(world.withdraw(alice, &c, 0, 0), Error::InvalidAmount);
    assert_err(world.withdraw(alice, &c, 1, ONE), Error::InvalidAmount);
    // The request credits the deposit on its way; the stake is not free.
    assert_err(
        world.withdraw(alice, &c, 0, 300 * ONE + 1),
        Error::InsufficientFunds,
    );
    assert_err(
        world.withdraw_as(alice, &bob, &c, 0, ONE, None),
        KitError::Unauthorized,
    );
    world.withdraw(alice, &c, 0, 120 * ONE).unwrap();
    let seat = world.seat(&c, &a);
    assert_eq!(
        (seat.bal[0], seat.withdrawn[0], seat.stake),
        (180 * ONE, 120 * ONE, STAKE)
    );
    // Nothing has moved yet.
    assert_eq!(world.balance(&c, &a, 0), 650 * ONE);
    world.assert_solvent(&c, &keys(&members));

    // Mainnet pays what the circle says, to the member's own account.
    let pay = world.pay_ix(&c, &a, 0);
    for (index, wrong) in [
        // Another wallet's token account, another circle's vault, another
        // member's receipt with this member's token account.
        (4, w(world.env.ata(&bob, &USDC))),
        (3, w(vault(&a, &USDC))),
        (2, w(receipt(&c, &bob))),
        (5, r(SYSTEM)),
    ] {
        let mut bad = pay.clone();
        bad.accounts[index] = wrong;
        assert_err(world.env.send_payer(bad), KitError::InvalidAccount);
    }
    // A token account alice owns that is not her associated one.
    let spare = Address::new_from_array([0xEE; 32]);
    let mut data = vec![0u8; 165];
    data[..32].copy_from_slice(USDC.as_ref());
    data[32..64].copy_from_slice(a.as_ref());
    data[108] = 1;
    world.env.install(spare, data, TOKEN_PROGRAM);
    let mut bad = pay.clone();
    bad.accounts[4] = w(spare);
    assert_err(world.env.send_payer(bad), KitError::InvalidAccount);
    let mut bad = pay.clone();
    bad.data = vec![PAY, 1];
    assert_err(world.env.send_payer(bad), Error::InvalidAmount);

    world.pause(PAUSE_PAYOUTS);
    assert_err(world.env.send_payer(pay.clone()), Error::Paused);
    world.pause(0);

    // A stranger sends it; the money goes to alice.
    let stranger = world.env.funded(Keypair::new());
    world.env.send(pay.clone(), &[&stranger]).unwrap();
    assert_eq!(world.balance(&c, &a, 0), 770 * ONE);
    assert_eq!(world.receipt(&c, &a).paid, [120 * ONE, 0]);
    assert_eq!(world.vault_balance(&c, 0), 4 * STAKE + 180 * ONE);
    // Sending it again pays nothing.
    world.env.send_payer(pay.clone()).unwrap();
    world.env.send(pay, &[&stranger]).unwrap();
    assert_eq!(world.balance(&c, &a, 0), 770 * ONE);
    assert_eq!(world.receipt(&c, &a).paid, [120 * ONE, 0]);
    world.assert_solvent(&c, &keys(&members));

    // Two more requests are paid together.
    world.withdraw(alice, &c, 0, 30 * ONE).unwrap();
    world.withdraw(alice, &c, 0, 50 * ONE).unwrap();
    world.pay(&c, &a, 0).unwrap();
    assert_eq!(world.balance(&c, &a, 0), 850 * ONE);
    assert_eq!(world.seat(&c, &a).bal[0], 100 * ONE);
    world.assert_solvent(&c, &keys(&members));
}

#[test]
fn one_circle_never_pays_from_another() {
    let mut world = World::local();
    let (c1, members) = world.active(&terms(1, world.now()), 1_000 * ONE);
    let alice = &members[0];
    let a = alice.pubkey();
    // Alice sits in a second circle too, with more money in its vault.
    let t2 = terms(2, world.now());
    world.create_circle(alice, &t2, USDC).unwrap();
    let c2 = circle_pda(&a, 2);
    world.join(alice, &c2).unwrap();
    let mut others = vec![];
    for _ in 0..3 {
        let member = world.member(1_000 * ONE);
        world.join(&member, &c2).unwrap();
        others.push(member);
    }
    world.start(&c2, [0; 32]).unwrap();
    world.activate(&c2).unwrap();
    world.seal(&c2).unwrap();
    world.fund(&c2, &others, 500 * ONE);

    world.deposit(alice, &c1, 0, 100 * ONE).unwrap();
    world.withdraw(alice, &c1, 0, 100 * ONE).unwrap();
    let pay = world.pay_ix(&c1, &a, 0);
    // Circle 1's claim against circle 2's vault, or with circle 2's receipt.
    let mut bad = pay.clone();
    bad.accounts[3] = w(vault(&c2, &USDC));
    assert_err(world.env.send_payer(bad), KitError::InvalidAccount);
    let mut bad = pay.clone();
    bad.accounts[2] = w(receipt(&c2, &a));
    assert_err(world.env.send_payer(bad), KitError::InvalidAccount);
    // Circle 2 owes her nothing: its own pay sends nothing.
    world.pay(&c2, &a, 0).unwrap();
    assert_eq!(world.vault_balance(&c2, 0), 4 * STAKE + 1_500 * ONE);
    let before = world.balance(&c1, &a, 0);
    world.env.send_payer(pay).unwrap();
    assert_eq!(world.balance(&c1, &a, 0), before + 100 * ONE);
    assert_eq!(world.vault_balance(&c1, 0), 4 * STAKE);
}

#[test]
fn a_finished_circle_pays_everyone_and_closes_empty() {
    let mut world = World::local();
    let t = terms(1, world.now());
    let (c, members) = world.active(&t, 1_000 * ONE);
    world.fund(&c, &members, 500 * ONE);
    let m = keys(&members);
    let organiser = &members[0];
    for _ in 0..4 {
        world.round(&c, &[]);
    }
    // A deposit the rollup never credited, made just before the end.
    world.deposit(&members[3], &c, 0, 25 * ONE).unwrap();
    assert_err(world.close_circle_as(organiser, &c), Error::NotClosed);
    assert_err(world.close_receipt(&members[1], &c), Error::NotClosed);
    world.finish(&c).unwrap();
    assert_err(world.deposit(&members[3], &c, 0, ONE), Error::NotEligible);
    world.assert_solvent(&c, &m);

    // Closing waits for the vault to be empty and every seat recorded.
    assert_err(world.close_circle_as(organiser, &c), Error::RecordsPending);
    for seat in 0..4 {
        world.record_seat(&c, seat).unwrap();
    }
    assert_err(
        world.close_circle_as(organiser, &c),
        ProgramError::Custom(TOKEN_HAS_BALANCE),
    );
    assert_err(world.close_receipt(&members[1], &c), Error::StillOwed);

    // No bids: everyone gets back the 500 and the stake, and seat 3 its
    // uncredited deposit as well.
    for (index, wallet) in m.iter().enumerate() {
        world.pay(&c, wallet, 0).unwrap();
        world.pay(&c, wallet, 0).unwrap();
        let extra = if index == 3 { 25 * ONE } else { 0 };
        assert_eq!(world.balance(&c, wallet, 0), 1_000 * ONE);
        assert_eq!(world.receipt(&c, wallet).paid[0], 500 * ONE + STAKE + extra);
    }
    assert_eq!(world.vault_balance(&c, 0), 0);
    world.assert_solvent(&c, &m);

    for member in &members[1..] {
        world.close_receipt(member, &c).unwrap();
    }
    assert_err(world.close_circle_as(&members[1], &c), Error::Unauthorized);
    let o = organiser.pubkey();
    let before = world.env.lamports(&o);
    let accounts = [c, vault(&c, &USDC), world.live_of(&c)];
    let rent: u64 = accounts.iter().map(|a| world.env.lamports(a)).sum();
    let book_rent = world.env.lamports(&book(&c));
    world.close_circle_as(organiser, &c).unwrap();
    for account in accounts {
        assert!(!world.env.exists(&account));
    }
    let kept = world.assert_book_retired(&c);
    assert_eq!(
        world.env.lamports(&o),
        before + rent + book_rent - kept - 5_000
    );
    world.close_receipt(organiser, &c).unwrap();
    assert!(!world.env.exists(&receipt(&c, &o)));
}

#[test]
fn the_other_vault_closes_with_the_circle() {
    let mut world = World::local();
    let t = Terms {
        alt_index: 0,
        seats_max: 3,
        ..terms(1, world.now())
    };
    let (c, members) = world.active(&t, 1_000 * ONE);
    world.fund(&c, &members, 300 * ONE);
    // Seat 1 also leaves some of the other token in its seat.
    world.env.mint_to(&ALT, &members[1].pubkey(), 700 * ONE);
    world.deposit(&members[1], &c, 1, 700 * ONE).unwrap();
    world.credit(&c, &members[1].pubkey()).unwrap();
    for _ in 0..3 {
        world.round(&c, &[]);
    }
    world.finish(&c).unwrap();
    for seat in 0..3 {
        world.record_seat(&c, seat).unwrap();
    }
    for member in &members {
        world.pay(&c, &member.pubkey(), 0).unwrap();
    }
    // The other vault still holds seat 1's tokens.
    assert_eq!(world.vault_balance(&c, 1), 700 * ONE);
    assert_err(
        world.close_circle_as(&members[0], &c),
        ProgramError::Custom(TOKEN_HAS_BALANCE),
    );
    world.pay(&c, &members[1].pubkey(), 1).unwrap();
    assert_eq!(world.balance(&c, &members[1].pubkey(), 1), 700 * ONE);
    // The wrong account as the other vault.
    let accounts = vec![
        ws(members[0].pubkey()),
        w(c),
        w(book(&c)),
        w(vault(&c, &USDC)),
        w(vault(&c, &USDC)),
        w(world.live_of(&c)),
        r(TOKEN_PROGRAM),
    ];
    assert_err(
        world
            .env
            .send(world.env.ix(vec![CLOSE_CIRCLE], accounts), &[&members[0]]),
        KitError::InvalidAccount,
    );
    world.close_circle_as(&members[0], &c).unwrap();
    assert!(!world.env.exists(&vault(&c, &ALT)) && !world.env.exists(&vault(&c, &USDC)));
}
