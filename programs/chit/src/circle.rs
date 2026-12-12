//! A circle's life outside its rounds: created, filled, drawn and moved to
//! the rollup, then cancelled or closed. All on mainnet.

use pinocchio::{
    cpi::{Seed, Signer},
    error::ProgramError,
    instruction::InstructionAccount,
    sysvars::{rent::Rent, Sysvar},
    AccountView, Address, ProgramResult, Resize,
};
use pinocchio_system::instructions::Transfer as SystemTransfer;
use pinocchio_token::instructions::{CloseAccount, InitializeAccount3, Transfer};
use rollup_kit::{
    account::{bytes_mut, close_account, create_pda, init_header, load, now, Layout},
    magicblock::{self, DelegationTail},
    per::vrf,
    seeds, Error as KitError, Reader,
};

use crate::{custody, error::Error, sealed, state::*, PROGRAM_IDENTITY, VRF_CALLBACK_SIGNER};

pub const MAX_DISCOUNT_BPS: u16 = 4_000;
pub const MAX_LATE_BPS: u16 = 2_000;
pub const MIN_PERIOD: i64 = 60;
pub const MAX_PERIOD: i64 = 400 * 24 * 3_600;
pub const MIN_WINDOW: i64 = 20;
/// What `create_circle` adds to the circle in rollup mode, for the rent of
/// its ephemeral accounts and its commit fees (0.03 SOL).
pub const CIRCLE_PREFUND: u64 = 30_000_000;
const TOKEN_ACCOUNT_LEN: usize = 165;

/// The one VRF queue `start` asks: MagicBlock's default queue, which only
/// MagicBlock's oracle serves. The `local-vrf` feature puts in its place the
/// queue the `vrf-oracle` of MagicBlock's local validators serves
/// (`DEFAULT_TEST_QUEUE`, oracle `paywJi…`), because no local oracle can
/// answer the default one (seen on a local rollup, 10 Dec 2026). That
/// oracle's key ships inside the binary, so anyone can run it: a build with
/// the feature is for a local rollup only and must never be deployed.
#[cfg(not(feature = "local-vrf"))]
pub const VRF_QUEUE: Address = vrf::DEFAULT_QUEUE;
#[cfg(feature = "local-vrf")]
pub const VRF_QUEUE: Address = vrf::DEFAULT_TEST_QUEUE;

/// The circle's own address seeds, copied out of the account: delegation
/// zeroes the account's data while the seeds are still in use.
pub struct CircleKey {
    pub organiser: [u8; 32],
    pub id: [u8; 8],
    pub bump: [u8; 1],
}

impl CircleKey {
    pub fn of(circle: &Circle) -> Self {
        Self {
            organiser: circle.organiser,
            id: circle.id.to_le_bytes(),
            bump: [circle.bump],
        }
    }
    pub fn seeds(&self) -> [Seed<'_>; 4] {
        seeds!(CIRCLE_SEED, &self.organiser, &self.id, &self.bump)
    }
}

/// What the organiser chooses. The instruction data of `create_circle`, in
/// this order.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Terms {
    pub id: u64,
    pub unit: u16,
    pub seats_max: u8,
    pub mode: u8,
    pub sealing: u8,
    pub alt_index: u8,
    pub contribution_units: u64,
    pub stake: u64,
    pub period: i64,
    pub window: i64,
    pub on_time: i64,
    pub fill_deadline: i64,
    pub max_discount_bps: u16,
    pub late_bps: u16,
    pub holdback_bps: u16,
    pub holdback_new_bps: u16,
}

impl Terms {
    pub fn read(data: &mut Reader) -> Result<Self, ProgramError> {
        let terms = Self {
            id: data.u64()?,
            unit: data.u16()?,
            seats_max: data.u8()?,
            mode: data.u8()?,
            sealing: data.u8()?,
            alt_index: data.u8()?,
            contribution_units: data.u64()?,
            stake: data.u64()?,
            period: data.i64()?,
            window: data.i64()?,
            on_time: data.i64()?,
            fill_deadline: data.i64()?,
            max_discount_bps: data.u16()?,
            late_bps: data.u16()?,
            holdback_bps: data.u16()?,
            holdback_new_bps: data.u16()?,
        };
        data.end()?;
        Ok(terms)
    }

    pub fn check(&self, now: i64) -> Result<(), Error> {
        let ok = (MIN_SEATS..=MAX_SEATS as u8).contains(&self.seats_max)
            && self.mode <= MODE_LOTTERY
            && self.sealing <= SEALING_COMMIT_REVEAL
            && (self.unit as usize) < UNIT_SLOTS
            && (self.alt_index == NO_ALT || self.alt_index < 2)
            && self.contribution_units > 0
            && (MIN_PERIOD..=MAX_PERIOD).contains(&self.period)
            && (MIN_WINDOW..=self.period).contains(&self.window)
            && (1..=self.window).contains(&self.on_time)
            && self.fill_deadline > now
            && self.max_discount_bps <= MAX_DISCOUNT_BPS
            && self.late_bps <= MAX_LATE_BPS
            && self.holdback_bps <= 10_000
            && self.holdback_new_bps <= 10_000;
        if ok {
            Ok(())
        } else {
            Err(Error::InvalidTerms)
        }
    }
}

/// Creates the vault of `mint`: a token account at `["vault", circle,
/// mint]` that is its own authority. Returns its bump.
fn create_vault(
    payer: &AccountView,
    vault: &AccountView,
    mint: &AccountView,
    circle: &Address,
    program_id: &Address,
) -> Result<u8, ProgramError> {
    let (address, bump) = Address::find_program_address(
        &[VAULT_SEED, circle.as_ref(), mint.address().as_ref()],
        program_id,
    );
    if *vault.address() != address || !mint.owned_by(&pinocchio_token::ID) {
        return Err(KitError::InvalidAccount.into());
    }
    let b = [bump];
    let vault_seeds = seeds!(VAULT_SEED, circle.as_ref(), mint.address().as_ref(), &b);
    create_pda(
        payer,
        vault,
        TOKEN_ACCOUNT_LEN,
        &pinocchio_token::ID,
        &[Signer::from(&vault_seeds)],
    )?;
    InitializeAccount3::new(vault, mint, vault.address()).invoke()?;
    Ok(bump)
}

/// 3 `create_circle` (mainnet; the organiser): `[organiser (s,w), config,
/// circle (w), book (w), vault (w), mint, alt_vault (w), alt_mint,
/// token_program, system_program]`, data: the [`Terms`]. `alt_vault` and
/// `alt_mint` are any accounts when `alt_index` is `NO_ALT`.
///
/// The mint is USDC or the practice mint; a practice circle asks its
/// members for no Genesis Token and writes no record.
pub fn create_circle(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [organiser, config, circle, book, vault, mint, alt_vault, alt_mint, token_program, _system, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let terms = Terms::read(data)?;
    if !organiser.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let config = load_config(config, program_id)?;
    if config.pause & PAUSE_CIRCLES != 0 {
        return Err(Error::Paused.into());
    }
    let now = now()?;
    terms.check(now)?;
    let mint_key = mint.address().to_bytes();
    let practice = config.practice_mint != [0; 32] && mint_key == config.practice_mint;
    if (!practice && mint_key != config.usdc_mint)
        || *token_program.address() != pinocchio_token::ID
    {
        return Err(KitError::InvalidAccount.into());
    }
    let alt_key = match terms.alt_index {
        NO_ALT => [0; 32],
        index => {
            let key = config.alt_mints[index as usize];
            if key == [0; 32] || alt_mint.address().to_bytes() != key {
                return Err(KitError::InvalidAccount.into());
            }
            key
        }
    };

    let organiser_key = organiser.address().to_bytes();
    let id = terms.id.to_le_bytes();
    let (circle_address, circle_bump) =
        Address::find_program_address(&[CIRCLE_SEED, &organiser_key, &id], program_id);
    let (book_address, book_bump) =
        Address::find_program_address(&[BOOK_SEED, circle_address.as_ref()], program_id);
    if *circle.address() != circle_address || *book.address() != book_address {
        return Err(KitError::InvalidAccount.into());
    }
    let cb = [circle_bump];
    create_pda(
        organiser,
        circle,
        Circle::LEN,
        program_id,
        &[Signer::from(&seeds!(CIRCLE_SEED, &organiser_key, &id, &cb))],
    )?;
    let bb = [book_bump];
    create_pda(
        organiser,
        book,
        Book::LEN,
        program_id,
        &[Signer::from(&seeds!(
            BOOK_SEED,
            circle_address.as_ref(),
            &bb
        ))],
    )?;
    init_header::<Book>(bytes_mut(book), book_bump)?.circle = circle_address.to_bytes();

    let vault_bump = create_vault(organiser, vault, mint, &circle_address, program_id)?;
    let alt_vault_bump = if terms.alt_index == NO_ALT {
        0
    } else {
        create_vault(organiser, alt_vault, alt_mint, &circle_address, program_id)?
    };
    if config.rollup() {
        SystemTransfer {
            from: organiser,
            to: circle,
            lamports: CIRCLE_PREFUND,
        }
        .invoke()?;
    }

    let state = init_header::<Circle>(bytes_mut(circle), circle_bump)?;
    state.status = STATUS_FORMING;
    state.mode = terms.mode;
    state.sealing = terms.sealing;
    state.seats_max = terms.seats_max;
    state.last_winner = NO_SEAT;
    state.flags = if practice { CIRCLE_PRACTICE } else { 0 };
    state.vault_bumps = [vault_bump, alt_vault_bump];
    state.unit = terms.unit;
    state.max_discount_bps = terms.max_discount_bps;
    state.late_bps = terms.late_bps;
    state.holdback_bps = terms.holdback_bps;
    state.holdback_new_bps = terms.holdback_new_bps;
    state.alt_index = terms.alt_index;
    state.order = [NO_SEAT; MAX_SEATS];
    state.organiser = organiser_key;
    state.mint = mint_key;
    state.alt_mint = alt_key;
    state.id = terms.id;
    state.contribution_units = terms.contribution_units;
    state.stake = terms.stake;
    state.period = terms.period;
    state.window = terms.window;
    state.on_time = terms.on_time;
    state.fill_deadline = terms.fill_deadline;
    Ok(())
}

/// The tier a wallet joins with, after checking it may join at all. A real
/// circle needs an attested Genesis Token and a record with no default; a
/// practice circle needs nothing.
fn tier_of(
    practice: bool,
    record: &AccountView,
    wallet: &[u8; 32],
    program_id: &Address,
) -> Result<u8, Error> {
    let Ok(record) = load::<Record, 2>(record, &[RECORD_SEED, wallet], program_id, false) else {
        return if practice {
            Ok(TIER_NEW)
        } else {
            Err(Error::SgtRequired)
        };
    };
    if !practice {
        if record.sgt_mint == [0; 32] {
            return Err(Error::SgtRequired);
        }
        if record.defaults != 0 {
            return Err(Error::HasDefault);
        }
    }
    Ok(if record.circles_done > 0 && record.defaults == 0 {
        TIER_ESTABLISHED
    } else {
        TIER_NEW
    })
}

/// 4 `join` (mainnet; the wallet): `[wallet (s,w), config, circle (w),
/// receipt (w), record, wallet_token (w), vault (w), token_program,
/// system_program]`. Takes the first free seat, moves the stake into the
/// vault and opens the wallet's receipt. `record` is the wallet's record;
/// a practice circle accepts a wallet without one.
pub fn join(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [wallet, config, circle_view, receipt, record, wallet_token, vault, token_program, _system, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !wallet.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let config = load_config(config, program_id)?;
    if config.pause & PAUSE_CIRCLES != 0 {
        return Err(Error::Paused.into());
    }
    let circle = load_circle_mut(circle_view, program_id)?;
    if circle.status != STATUS_FORMING {
        return Err(Error::CircleNotForming.into());
    }
    let key = wallet.address().to_bytes();
    if circle.seat_of(&key).is_some() {
        return Err(Error::NotEligible.into());
    }
    // The first free seat; a full circle has none.
    let index = circle.seat[..circle.seats_max as usize]
        .iter()
        .position(|seat| seat.status == SEAT_VACANT)
        .ok_or(Error::CircleFull)?;
    let tier = tier_of(circle.practice(), record, &key, program_id)?;

    // A guarantor of this circle already holds the receipt address, so
    // creating it refuses a wallet that is both.
    let (receipt_address, receipt_bump) = Address::find_program_address(
        &[RECEIPT_SEED, circle_view.address().as_ref(), &key],
        program_id,
    );
    if *receipt.address() != receipt_address {
        return Err(KitError::InvalidAccount.into());
    }
    let rb = [receipt_bump];
    create_pda(
        wallet,
        receipt,
        Receipt::LEN,
        program_id,
        &[Signer::from(&seeds!(
            RECEIPT_SEED,
            circle_view.address().as_ref(),
            &key,
            &rb
        ))],
    )?;
    let stake = circle.stake;
    let state = init_header::<Receipt>(bytes_mut(receipt), receipt_bump)?;
    state.kind = RECEIPT_MEMBER;
    state.seat = index as u8;
    state.circle = circle_view.address().to_bytes();
    state.wallet = key;
    state.deposited[0] = stake;

    custody::check_vault(
        circle,
        circle_view.address(),
        0,
        vault,
        token_program,
        program_id,
    )?;
    if stake > 0 {
        Transfer::<&AccountView>::new(wallet_token, vault, wallet, stake).invoke()?;
    }
    let seat = &mut circle.seat[index];
    *seat = unsafe { core::mem::zeroed() };
    seat.member = key;
    seat.status = SEAT_ACTIVE;
    seat.tier = tier;
    seat.stake = stake;
    seat.credited[0] = stake;
    circle.seats += 1;
    Ok(())
}

/// 5 `guarantee` (mainnet; the guarantor): `[guarantor (s,w), config,
/// circle (w), receipt (w), guarantor_token (w), vault (w), token_program,
/// system_program]`, data `seat u8, amount u64`. While the circle is
/// forming, a wallet that is not a member stands behind one seat: what it
/// posts covers that seat's unpaid contributions after the member's stake
/// and held payout. What is not used returns to it at the end.
/// A trailing 32-byte member address requests a first guarantee for that
/// exact occupant. This protects a wallet approval across seat changes or
/// a repeated send. The original seat-only form also supports top-ups.
pub fn guarantee(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [guarantor, config, circle_view, receipt, guarantor_token, vault, token_program, _system, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let index = data.u8()? as usize;
    let amount = data.u64()?;
    let first_for = if data.0.is_empty() {
        None
    } else {
        Some(data.key()?)
    };
    data.end()?;
    if !guarantor.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let config = load_config(config, program_id)?;
    if config.pause & PAUSE_DEPOSITS != 0 {
        return Err(Error::Paused.into());
    }
    let circle = load_circle_mut(circle_view, program_id)?;
    if circle.status != STATUS_FORMING {
        return Err(Error::CircleNotForming.into());
    }
    if amount == 0 {
        return Err(Error::InvalidAmount.into());
    }
    let key = guarantor.address().to_bytes();
    let target = circle
        .seat
        .get(index)
        .filter(|seat| seat.status == SEAT_ACTIVE)
        .ok_or(Error::NotEligible)?;
    let taken = target.guarantor;
    if first_for.is_some_and(|member| member != target.member || taken != [0; 32]) {
        return Err(Error::NotEligible.into());
    }
    if circle.seat_of(&key).is_some() || (taken != [0; 32] && taken != key) {
        return Err(Error::NotEligible.into());
    }

    let state = if receipt.owned_by(program_id) {
        // A second amount for the same seat. A receipt left from a seat
        // whose member has gone is not reused: `pay` refunds it.
        let state = load_receipt_mut(receipt, circle_view.address(), program_id)?;
        if state.wallet != key
            || state.kind != RECEIPT_GUARANTOR
            || state.seat as usize != index
            || taken != key
        {
            return Err(Error::NotEligible.into());
        }
        state
    } else {
        let (receipt_address, receipt_bump) = Address::find_program_address(
            &[RECEIPT_SEED, circle_view.address().as_ref(), &key],
            program_id,
        );
        if *receipt.address() != receipt_address {
            return Err(KitError::InvalidAccount.into());
        }
        let rb = [receipt_bump];
        create_pda(
            guarantor,
            receipt,
            Receipt::LEN,
            program_id,
            &[Signer::from(&seeds!(
                RECEIPT_SEED,
                circle_view.address().as_ref(),
                &key,
                &rb
            ))],
        )?;
        let state = init_header::<Receipt>(bytes_mut(receipt), receipt_bump)?;
        state.kind = RECEIPT_GUARANTOR;
        state.seat = index as u8;
        state.circle = circle_view.address().to_bytes();
        state.wallet = key;
        state
    };
    custody::check_vault(
        circle,
        circle_view.address(),
        0,
        vault,
        token_program,
        program_id,
    )?;
    Transfer::<&AccountView>::new(guarantor_token, vault, guarantor, amount).invoke()?;
    let overflow = KitError::ArithmeticOverflow;
    state.deposited[0] = state.deposited[0].checked_add(amount).ok_or(overflow)?;
    let seat = &mut circle.seat[index];
    seat.guarantor = key;
    seat.guarantee = seat.guarantee.checked_add(amount).ok_or(overflow)?;
    circle.guaranteed = circle.guaranteed.checked_add(amount).ok_or(overflow)?;
    Ok(())
}

/// 6 `leave` (mainnet; the wallet; while the circle is forming): `[wallet
/// (s,w), circle (w), receipt (w), wallet_token (w), vault (w),
/// wallet_alt_token (w), alt_vault (w), token_program]`. Returns the stake
/// and every deposit, frees the seat and closes the receipt. A guarantor of
/// the seat takes its money back with `pay`.
pub fn leave(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [wallet, circle_view, receipt_view, wallet_token, vault, wallet_alt_token, alt_vault, token_program, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !wallet.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let circle = load_circle_mut(circle_view, program_id)?;
    if circle.status != STATUS_FORMING {
        return Err(Error::CircleNotForming.into());
    }
    let receipt = load_receipt_mut(receipt_view, circle_view.address(), program_id)?;
    if receipt.wallet != wallet.address().to_bytes() {
        return Err(Error::Unauthorized.into());
    }
    let index = custody::member_seat(circle, receipt)?;
    for (k, (to, from)) in [(wallet_token, vault), (wallet_alt_token, alt_vault)]
        .into_iter()
        .enumerate()
    {
        let refund = receipt.deposited[k].saturating_sub(receipt.paid[k]);
        if refund == 0 {
            continue;
        }
        receipt.paid[k] = receipt.deposited[k];
        custody::pay_out(
            circle,
            circle_view.address(),
            k,
            from,
            to,
            token_program,
            refund,
            program_id,
        )?;
    }
    let seat = &mut circle.seat[index];
    circle.guaranteed -= seat.guarantee;
    *seat = unsafe { core::mem::zeroed() };
    circle.seats -= 1;
    close_account(receipt_view, wallet)
}

/// The circle may start: full, or past its fill deadline with at least
/// three seats.
pub fn ready(circle: &Circle, now: i64) -> Result<(), Error> {
    if circle.status != STATUS_FORMING {
        return Err(Error::CircleNotForming);
    }
    let full = circle.seats == circle.seats_max;
    if !full && !(now > circle.fill_deadline && circle.seats >= MIN_SEATS) {
        return Err(Error::TooEarly);
    }
    Ok(())
}

/// Draws the order the seats win in when nobody bids: a Fisher-Yates
/// shuffle of the occupied seats, one hash of the seed per swap. One round
/// per seat.
pub fn draw(circle: &mut Circle, seed: &[u8; 32]) {
    let mut count = 0;
    circle.order = [NO_SEAT; MAX_SEATS];
    for index in 0..MAX_SEATS {
        if circle.seat[index].status == SEAT_ACTIVE {
            circle.order[count] = index as u8;
            count += 1;
        }
    }
    for i in (1..count).rev() {
        let digest = sealed::hash(&[seed, &[i as u8]]);
        let mut word = [0u8; 8];
        word.copy_from_slice(&digest[..8]);
        let j = (u64::from_le_bytes(word) % (i as u64 + 1)) as usize;
        circle.order.swap(i, j);
    }
    circle.rounds = count as u8;
    circle.status = STATUS_DRAWN;
}

/// 7 `start` (mainnet; anyone): `[payer (s,w), config, circle (w)]`, then
/// in rollup mode `[identity, oracle_queue (w), system_program, slot_hashes,
/// vrf_program]`. Data `seed [32]`.
///
/// In rollup mode asks MagicBlock's VRF for randomness; `on_draw` receives
/// it. The queue must be [`VRF_QUEUE`], MagicBlock's default one: a queue
/// served by an oracle of the sender's own would tell them the randomness
/// in advance, and they could try seeds until the order suited them. This
/// is Chit's only randomness request, and it is made on Solana while the
/// circle is still forming, before `activate` delegates it: inside the
/// rollup a wallet cannot pay the VRF program's fee. In local mode there is
/// no VRF: the seed in the data is the draw, so whoever sends it picks the
/// order. That path is for tests only.
pub fn start(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [payer, config, circle_view, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let seed = data.key()?;
    data.end()?;
    let config = load_config(config, program_id)?;
    let circle = load_circle_mut(circle_view, program_id)?;
    ready(circle, now()?)?;
    if !config.rollup() {
        draw(circle, &seed);
        return Ok(());
    }
    let [identity, oracle_queue, system_program, slot_hashes, vrf_program, ..] = rest else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if identity.address().to_bytes() != PROGRAM_IDENTITY.0
        || *oracle_queue.address() != VRF_QUEUE
        || *vrf_program.address() != vrf::VRF_PROGRAM_ID
    {
        return Err(KitError::InvalidAccount.into());
    }
    let callback_accounts = [InstructionAccount::writable(circle_view.address())];
    let request = vrf::RequestRandomnessCpi {
        payer,
        program_identity: identity,
        oracle_queue,
        system_program,
        slot_hashes,
        vrf_program,
        request: vrf::RequestRandomness {
            high_priority: false,
            caller_seed: seed,
            callback_program_id: program_id,
            callback_discriminator: &[crate::opcode::ON_DRAW],
            callback_accounts_metas: &callback_accounts,
            callback_args: &[],
        },
    };
    let bump = [PROGRAM_IDENTITY.1];
    let identity_seeds = seeds!(vrf::IDENTITY_SEED, &bump);
    let mut buffer = [0u8; vrf::RequestRandomness::serialized_size_for(1, 1, 0)];
    request.invoke_signed(&mut buffer, &[Signer::from(&identity_seeds)])
}

/// 8 `on_draw` (mainnet; the VRF program's callback): `[vrf_signer (s),
/// circle (w)]`, data `randomness [32]`. Only the VRF program can sign as
/// its identity for this program. Refuses, and changes nothing, when the
/// circle stopped being ready since `start` (a member left).
pub fn on_draw(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [vrf_signer, circle_view, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let randomness = data.key()?;
    if !vrf_signer.is_signer() || *vrf_signer.address() != VRF_CALLBACK_SIGNER {
        return Err(Error::Unauthorized.into());
    }
    let circle = load_circle_mut(circle_view, program_id)?;
    ready(circle, now()?)?;
    draw(circle, &randomness);
    Ok(())
}

/// 9 `activate` (mainnet; anyone): `[payer (s,w), config, circle (w),
/// system_program]`, then in rollup mode a delegation tail for the circle.
/// After the draw: the first round may open, and the circle moves to the
/// rollup. The book stays on mainnet and is never delegated: in a rollup
/// the bids go into an ephemeral account (`seal`), which cannot be
/// committed.
pub fn activate(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [payer, config, circle_view, system, tail @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !payer.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let config = load_config(config, program_id)?;
    let circle = load_circle_mut(circle_view, program_id)?;
    if circle.status != STATUS_DRAWN {
        return Err(Error::NotEligible.into());
    }
    circle.status = STATUS_ACTIVE;
    circle.phase = PHASE_SETTLED;
    circle.round = 1;
    circle.start_at = now()?;
    if !config.rollup() {
        return Ok(());
    }
    // From here on the circle's data is not read again: `delegate` empties
    // it and the delegation program writes it back.
    let key = CircleKey::of(circle);
    magicblock::delegate(
        program_id,
        circle_view,
        &[CIRCLE_SEED, &key.organiser, &key.id],
        &Signer::from(&key.seeds()),
        payer,
        system,
        &DelegationTail::parse(tail)?,
        &Address::new_from_array(config.validator),
    )
}

/// 26 `cancel` (mainnet; anyone): `[circle (w)]`. A circle that passed its
/// fill deadline with fewer than three seats can never start: mark it
/// cancelled, so `pay` refunds every receipt in full.
pub fn cancel(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [circle_view, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let circle = load_circle_mut(circle_view, program_id)?;
    if circle.status != STATUS_FORMING {
        return Err(Error::CircleNotForming.into());
    }
    if now()? <= circle.fill_deadline {
        return Err(Error::TooEarly.into());
    }
    if circle.seats >= MIN_SEATS {
        return Err(Error::NotEligible.into());
    }
    circle.status = STATUS_CANCELLED;
    Ok(())
}

/// 25 `close_circle` (mainnet; the organiser): `[organiser (s,w), circle
/// (w), book (w), vault (w), alt_vault (w), live (w), token_program]`.
/// Returns the rent of a closed or cancelled circle; the book stays behind,
/// empty, so the address never holds a circle again. The token program
/// refuses to close a vault that still holds anything, so every member and
/// guarantor has been paid by then; a real circle also needs every seat
/// recorded. `alt_vault` and `live` are any accounts when the circle has
/// none (`Live` is an ordinary account only in local mode).
pub fn close_circle(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [organiser, circle_view, book_view, vault, alt_vault, live, token_program, ..] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let circle = load_circle_mut(circle_view, program_id)?;
    if !organiser.is_signer() || organiser.address().to_bytes() != circle.organiser {
        return Err(Error::Unauthorized.into());
    }
    match circle.status {
        STATUS_CANCELLED => {}
        STATUS_CLOSED => {
            let pending =
                |seat: &Seat| seat.status != SEAT_VACANT && seat.flags & SEAT_RECORDED == 0;
            if !circle.practice() && circle.seat.iter().any(pending) {
                return Err(Error::RecordsPending.into());
            }
        }
        _ => return Err(Error::NotClosed.into()),
    }
    load_book_mut(book_view, circle_view.address(), program_id)?;
    for (k, view) in [vault, alt_vault].into_iter().enumerate() {
        let Some(mint) = circle.mint_of(k) else {
            continue;
        };
        custody::check_vault(
            circle,
            circle_view.address(),
            k,
            view,
            token_program,
            program_id,
        )?;
        let bump = [circle.vault_bumps[k]];
        let vault_seeds = seeds!(VAULT_SEED, circle_view.address().as_ref(), mint, &bump);
        CloseAccount::<&AccountView>::new(view, organiser, view)
            .invoke_signed(&[Signer::from(&vault_seeds)])?;
    }
    if live.owned_by(program_id) {
        load_live_mut(live, circle_view.address(), &circle.seal_nonce, program_id)?;
        close_account(live, organiser)?;
    }
    retire(book_view, organiser)?;
    close_account(circle_view, organiser)
}

/// Empties `book` but keeps it, with the rent of an empty account; the
/// rest of its lamports go to `organiser`. A circle is only created with
/// its book, so its address can never hold another circle: the receipts
/// outlive the circle, and a new one there would pay them again.
fn retire(book: &AccountView, organiser: &AccountView) -> ProgramResult {
    let (mut book, mut organiser) = (*book, *organiser);
    book.resize(0)?;
    let keep = Rent::get()?.try_minimum_balance(0)?;
    let refund = book.lamports().saturating_sub(keep);
    book.set_lamports(book.lamports() - refund);
    organiser.set_lamports(
        organiser
            .lamports()
            .checked_add(refund)
            .ok_or(KitError::ArithmeticOverflow)?,
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_000_000;

    fn terms() -> Terms {
        Terms {
            id: 1,
            unit: 0,
            seats_max: 5,
            mode: MODE_AUCTION,
            sealing: SEALING_COMMIT_REVEAL,
            alt_index: NO_ALT,
            contribution_units: 100_000_000,
            stake: 50_000_000,
            period: 30 * 24 * 3_600,
            window: 24 * 3_600,
            on_time: 3_600,
            fill_deadline: NOW + 3_600,
            max_discount_bps: 3_000,
            late_bps: 500,
            holdback_bps: 2_000,
            holdback_new_bps: 5_000,
        }
    }

    #[test]
    fn terms_inside_the_limits_pass() {
        assert_eq!(terms().check(NOW), Ok(()));
        // The practice circle of the app: 60 second rounds.
        let practice = Terms {
            seats_max: 5,
            period: 60,
            window: 40,
            on_time: 20,
            stake: 0,
            ..terms()
        };
        assert_eq!(practice.check(NOW), Ok(()));
        let widest = Terms {
            seats_max: 32,
            unit: 13,
            alt_index: 1,
            mode: MODE_LOTTERY,
            sealing: SEALING_TEE,
            max_discount_bps: 4_000,
            late_bps: 2_000,
            holdback_bps: 10_000,
            holdback_new_bps: 10_000,
            ..terms()
        };
        assert_eq!(widest.check(NOW), Ok(()));
    }

    #[test]
    fn terms_outside_the_limits_are_refused() {
        let t = terms();
        let bad = [
            Terms { seats_max: 2, ..t },
            Terms { seats_max: 33, ..t },
            Terms { mode: 2, ..t },
            Terms { sealing: 2, ..t },
            Terms { unit: 14, ..t },
            Terms { alt_index: 2, ..t },
            Terms {
                contribution_units: 0,
                ..t
            },
            Terms { period: 59, ..t },
            Terms {
                period: MAX_PERIOD + 1,
                ..t
            },
            Terms { window: 19, ..t },
            Terms {
                window: t.period + 1,
                ..t
            },
            Terms { on_time: 0, ..t },
            Terms {
                on_time: t.window + 1,
                ..t
            },
            Terms {
                fill_deadline: NOW,
                ..t
            },
            Terms {
                max_discount_bps: 4_001,
                ..t
            },
            Terms {
                late_bps: 2_001,
                ..t
            },
            Terms {
                holdback_bps: 10_001,
                ..t
            },
            Terms {
                holdback_new_bps: 10_001,
                ..t
            },
        ];
        for (i, terms) in bad.iter().enumerate() {
            assert_eq!(terms.check(NOW), Err(Error::InvalidTerms), "case {i}");
        }
    }

    fn forming(seats: &[usize]) -> std::boxed::Box<Circle> {
        let mut circle = zeroed::<Circle>();
        circle.seats_max = 8;
        circle.fill_deadline = NOW;
        for &index in seats {
            circle.seat[index].status = SEAT_ACTIVE;
            circle.seats += 1;
        }
        circle
    }

    #[test]
    fn a_circle_starts_full_or_after_its_deadline_with_three() {
        let mut circle = forming(&[0, 1, 2]);
        assert_eq!(ready(&circle, NOW), Err(Error::TooEarly));
        assert_eq!(ready(&circle, NOW + 1), Ok(()));
        circle.seats_max = 3;
        assert_eq!(ready(&circle, NOW - 10), Ok(()), "full");
        let two = forming(&[0, 1]);
        assert_eq!(ready(&two, NOW + 1), Err(Error::TooEarly));
        circle.status = STATUS_DRAWN;
        assert_eq!(ready(&circle, NOW + 1), Err(Error::CircleNotForming));
    }

    #[test]
    fn the_draw_is_a_permutation_of_the_occupied_seats() {
        // Seats with holes, as after someone left.
        let seats = [0, 2, 3, 5, 6, 7];
        let mut orders = std::collections::BTreeSet::new();
        for n in 0..40u8 {
            let mut circle = forming(&seats);
            draw(&mut circle, &[n; 32]);
            assert_eq!((circle.rounds, circle.status), (6, STATUS_DRAWN));
            let mut order = circle.order[..6].to_vec();
            orders.insert(order.clone());
            order.sort();
            assert_eq!(order, seats.map(|s| s as u8));
            assert!(circle.order[6..].iter().all(|&s| s == NO_SEAT));
            // The same seed draws the same order.
            let mut again = forming(&seats);
            draw(&mut again, &[n; 32]);
            assert_eq!(again.order, circle.order);
        }
        assert!(orders.len() > 30, "seeds give different orders");
    }

    #[test]
    fn every_seat_can_come_first() {
        let mut first = [0u32; 4];
        for n in 0..=255u8 {
            let mut circle = forming(&[0, 1, 2, 3]);
            let mut seed = [n; 32];
            seed[0] = n.wrapping_mul(31);
            draw(&mut circle, &seed);
            first[circle.order[0] as usize] += 1;
        }
        // 256 draws over 4 seats: 64 each on average.
        assert!(first.iter().all(|&count| count > 35), "{first:?}");
    }
}
