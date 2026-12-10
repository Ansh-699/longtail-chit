//! Custody: the only code that moves tokens.
//!
//! * `deposit` (mainnet) moves tokens into a circle's vault and raises the
//!   wallet's receipt. `join` and `guarantee` do the same for a stake and a
//!   guarantee.
//! * `credit` (rollup) copies new deposits into the seat's balance.
//! * `request_withdrawal` (rollup) moves balance into `seat.withdrawn` and
//!   commits the circle with an action that calls `pay`.
//! * `pay` (mainnet, anyone) pays what the committed circle says a receipt
//!   is owed, less what it has been paid, into the wallet's own associated
//!   token account. It is idempotent: a dropped action is sent again by
//!   anyone.
//!
//! Each circle has its own vaults, so one circle can never pay out of
//! another's.

use pinocchio::{cpi::Signer, error::ProgramError, AccountView, Address, ProgramResult};
use pinocchio_token::instructions::Transfer;
use rollup_kit::{
    account::close_account, magicblock::Commit, seeds, session, Error as KitError, Reader,
};

use crate::{circle::CircleKey, error::Error, session::ACTION_WITHDRAW, state::*};

/// `ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL`.
pub const ASSOCIATED_TOKEN_PROGRAM_ID: Address = Address::new_from_array([
    140, 151, 37, 143, 78, 36, 137, 241, 187, 61, 16, 41, 20, 142, 13, 131, 11, 90, 19, 153, 218,
    255, 16, 132, 4, 142, 123, 216, 219, 233, 248, 89,
]);

/// The seat a member's receipt belongs to.
pub fn member_seat(circle: &Circle, receipt: &Receipt) -> Result<usize, Error> {
    let index = receipt.seat as usize;
    let seat = circle.seat.get(index).ok_or(Error::NotEligible)?;
    if receipt.kind != RECEIPT_MEMBER || seat.status == SEAT_VACANT || seat.member != receipt.wallet
    {
        return Err(Error::NotEligible);
    }
    Ok(index)
}

/// Copies deposits the seat has not seen yet into its balance.
pub fn credit(seat: &mut Seat, receipt: &Receipt) -> Result<(), Error> {
    for k in 0..TOKENS {
        let fresh = receipt.deposited[k].saturating_sub(seat.credited[k]);
        seat.bal[k] = seat.bal[k].checked_add(fresh).ok_or(Error::InvalidAmount)?;
        seat.credited[k] = seat.credited[k].max(receipt.deposited[k]);
    }
    Ok(())
}

/// What a receipt is owed in token `k` in total, from the circle as
/// mainnet sees it. `pay` sends this less `receipt.paid`.
///
/// | Receipt | Circle | Owed |
/// | --- | --- | --- |
/// | member | forming, drawn, active | `seat.withdrawn` |
/// | member | closed | `seat.withdrawn` and deposits never credited |
/// | member or guarantor | cancelled | everything deposited |
/// | guarantor | closed | what is left of the guarantee |
/// | guarantor | its member left | everything deposited |
pub fn owed(circle: &Circle, receipt: &Receipt, k: usize) -> u64 {
    let Some(seat) = circle.seat.get(receipt.seat as usize) else {
        return 0;
    };
    if circle.status == STATUS_CANCELLED {
        return receipt.deposited[k];
    }
    if receipt.kind == RECEIPT_GUARANTOR {
        return match (seat.guarantor == receipt.wallet, k, circle.status) {
            (false, _, _) => receipt.deposited[k],
            (true, 0, STATUS_CLOSED) => seat.guarantee,
            _ => 0,
        };
    }
    if seat.status == SEAT_VACANT || seat.member != receipt.wallet {
        return 0;
    }
    let uncredited = if circle.status == STATUS_CLOSED {
        receipt.deposited[k].saturating_sub(seat.credited[k])
    } else {
        0
    };
    seat.withdrawn[k].saturating_add(uncredited)
}

/// Checks `vault` is the circle's vault of token `k` and `token_program`
/// the token program.
pub fn check_vault(
    circle: &Circle,
    circle_address: &Address,
    k: usize,
    vault: &AccountView,
    token_program: &AccountView,
    program_id: &Address,
) -> ProgramResult {
    if *vault.address() != vault_address(circle, circle_address, k, program_id)?
        || *token_program.address() != pinocchio_token::ID
    {
        return Err(KitError::InvalidAccount.into());
    }
    Ok(())
}

/// Sends `amount` of token `k` from the circle's vault to `to`, the vault
/// signing for itself.
#[allow(clippy::too_many_arguments)]
pub fn pay_out(
    circle: &Circle,
    circle_address: &Address,
    k: usize,
    vault: &AccountView,
    to: &AccountView,
    token_program: &AccountView,
    amount: u64,
    program_id: &Address,
) -> ProgramResult {
    check_vault(circle, circle_address, k, vault, token_program, program_id)?;
    let mint = circle.mint_of(k).ok_or(Error::InvalidAmount)?;
    let bump = [circle.vault_bumps[k]];
    let vault_seeds = seeds!(VAULT_SEED, circle_address.as_ref(), mint, &bump);
    Transfer::<&AccountView>::new(vault, to, vault, amount)
        .invoke_signed(&[Signer::from(&vault_seeds)])
}

/// 10 `deposit` (mainnet; the wallet): `[wallet (s), config, circle,
/// receipt (w), wallet_token (w), vault (w), token_program]`, data `k u8,
/// amount u64`. Works while the circle is delegated: only the receipt is
/// written.
pub fn deposit(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [wallet, config, circle_view, receipt, wallet_token, vault, token_program, ..] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let k = data.u8()? as usize;
    let amount = data.u64()?;
    data.end()?;
    if !wallet.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if load_config(config, program_id)?.pause & PAUSE_DEPOSITS != 0 {
        return Err(Error::Paused.into());
    }
    let circle = load_circle(circle_view, program_id, true)?;
    if circle.status > STATUS_ACTIVE {
        return Err(Error::NotEligible.into());
    }
    if amount == 0 || circle.mint_of(k).is_none() {
        return Err(Error::InvalidAmount.into());
    }
    let receipt = load_receipt_mut(receipt, circle_view.address(), program_id)?;
    if receipt.wallet != wallet.address().to_bytes() {
        return Err(Error::Unauthorized.into());
    }
    member_seat(circle, receipt)?;
    check_vault(
        circle,
        circle_view.address(),
        k,
        vault,
        token_program,
        program_id,
    )?;
    receipt.deposited[k] = receipt.deposited[k]
        .checked_add(amount)
        .ok_or(KitError::ArithmeticOverflow)?;
    // The token program refuses a source of another mint than the vault's.
    Transfer::<&AccountView>::new(wallet_token, vault, wallet, amount).invoke()
}

/// 16 `credit` (rollup; anyone): `[circle (w), receipt]`. Brings the seat
/// up to date with its mainnet receipt. `pay_due` and `request_withdrawal`
/// do the same on their way; this is for the round's automatic debit.
pub fn credit_seat(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [circle_view, receipt, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let circle = load_circle_mut(circle_view, program_id)?;
    if circle.status != STATUS_ACTIVE {
        return Err(Error::NotActive.into());
    }
    let receipt = load_receipt(receipt, circle_view.address(), program_id)?;
    let index = member_seat(circle, receipt)?;
    Ok(credit(&mut circle.seat[index], receipt)?)
}

/// 21 `request_withdrawal` (rollup; the member or a session with
/// `ACTION_WITHDRAW`): `[signer (s), circle (w), receipt, config, session,
/// vault, wallet_token]`, then in rollup mode `[magic_context (w),
/// fee_vault (w), magic_program]`. Data `k u8, amount u64`.
///
/// Moves `amount` out of the seat's balance and commits the circle with a
/// post-commit action that calls `pay` on mainnet, for the seat's first
/// withdrawal of the round only. `vault` and `wallet_token` are only named
/// in that action: `pay` checks them.
pub fn request_withdrawal(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [signer, circle_view, receipt_view, config_view, session_view, vault, wallet_token, rest @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let k = data.u8()? as usize;
    let amount = data.u64()?;
    data.end()?;
    let config = load_config(config_view, program_id)?;
    let circle = load_circle_mut(circle_view, program_id)?;
    if circle.status != STATUS_ACTIVE {
        return Err(Error::NotActive.into());
    }
    let receipt = load_receipt(receipt_view, circle_view.address(), program_id)?;
    let index = member_seat(circle, receipt)?;
    session::authorize(
        program_id,
        signer,
        &receipt.wallet,
        Some(session_view),
        ACTION_WITHDRAW,
    )?;
    if amount == 0 || circle.mint_of(k).is_none() {
        return Err(Error::InvalidAmount.into());
    }
    let seat = &mut circle.seat[index];
    credit(seat, receipt)?;
    if seat.bal[k] < amount {
        return Err(Error::InsufficientFunds.into());
    }
    seat.bal[k] -= amount;
    seat.withdrawn[k] = seat.withdrawn[k]
        .checked_add(amount)
        .ok_or(KitError::ArithmeticOverflow)?;
    // The circle pays for each commit, so a seat has it commit once a
    // round. Its later withdrawals that round reach mainnet with the next
    // commit (another seat's, the settlement's, the finish's), where
    // anyone's `pay` sends them.
    let first = seat.flags & SEAT_WITHDREW == 0;
    seat.flags |= SEAT_WITHDREW;

    if config.rollup() {
        let commit = Commit::parse(rest, circle_view, &config.validator)?;
        if first {
            let key = CircleKey::of(circle);
            commit.commit_with_action(
                circle_view,
                &Signer::from(&key.seeds()),
                program_id,
                &[crate::opcode::PAY, k as u8],
                &[
                    (config_view.address(), false),
                    (circle_view.address(), false),
                    (receipt_view.address(), true),
                    (vault.address(), true),
                    (wallet_token.address(), true),
                    (&pinocchio_token::ID, false),
                ],
            )?;
        }
    }
    Ok(())
}

/// 23 `pay` (mainnet; anyone; also the post-commit action of
/// `request_withdrawal`): `[config, circle, receipt (w), vault (w),
/// wallet_token (w), token_program]`, data `k u8`; trailing accounts the
/// delegation program appends to an action are ignored.
///
/// Pays [`owed`] less what the receipt was already paid, only into the
/// receipt wallet's associated token account. Reads the circle as mainnet
/// has it, delegated or not, so it only ever acts on committed state.
pub fn pay(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [config, circle_view, receipt, vault, wallet_token, token_program, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let k = data.u8()? as usize;
    if load_config(config, program_id)?.pause & PAUSE_PAYOUTS != 0 {
        return Err(Error::Paused.into());
    }
    let circle = load_circle(circle_view, program_id, true)?;
    let mint = circle.mint_of(k).ok_or(Error::InvalidAmount)?;
    let receipt = load_receipt_mut(receipt, circle_view.address(), program_id)?;
    let (canonical, _) = Address::find_program_address(
        &[&receipt.wallet, pinocchio_token::ID.as_ref(), mint],
        &ASSOCIATED_TOKEN_PROGRAM_ID,
    );
    if *wallet_token.address() != canonical {
        return Err(KitError::InvalidAccount.into());
    }
    let amount = owed(circle, receipt, k).saturating_sub(receipt.paid[k]);
    if amount == 0 {
        return Ok(());
    }
    receipt.paid[k] += amount;
    pay_out(
        circle,
        circle_view.address(),
        k,
        vault,
        wallet_token,
        token_program,
        amount,
        program_id,
    )
}

/// 28 `close_receipt` (mainnet; the wallet): `[wallet (s,w), circle,
/// receipt (w)]`. Returns the receipt's rent once nothing more can be owed
/// on it: it is paid in full and the circle is closed or cancelled, or the
/// member it guaranteed has left; or the circle account is gone (its vaults
/// were empty when it closed), whatever lamports were sent to its address
/// since.
pub fn close_receipt(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    let [wallet, circle_view, receipt_view, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if !wallet.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    let receipt = load_receipt_mut(receipt_view, circle_view.address(), program_id)?;
    if receipt.wallet != wallet.address().to_bytes() {
        return Err(Error::Unauthorized.into());
    }
    if circle_view.data_len() != 0 {
        let circle = load_circle(circle_view, program_id, true)?;
        let orphan = receipt.kind == RECEIPT_GUARANTOR
            && circle
                .seat
                .get(receipt.seat as usize)
                .is_none_or(|seat| seat.guarantor != receipt.wallet);
        if !orphan && circle.status != STATUS_CLOSED && circle.status != STATUS_CANCELLED {
            return Err(Error::NotClosed.into());
        }
        if (0..TOKENS).any(|k| owed(circle, receipt, k) > receipt.paid[k]) {
            return Err(Error::StillOwed.into());
        }
    }
    close_account(receipt_view, wallet)
}

#[cfg(test)]
mod tests {
    use super::*;

    const WALLET: [u8; 32] = [7; 32];
    const OTHER: [u8; 32] = [8; 32];

    fn member(deposited: [u64; 2]) -> Receipt {
        let mut receipt: Receipt = unsafe { core::mem::zeroed() };
        receipt.kind = RECEIPT_MEMBER;
        receipt.seat = 2;
        receipt.wallet = WALLET;
        receipt.deposited = deposited;
        receipt
    }

    fn circle(status: u8) -> std::boxed::Box<Circle> {
        let mut circle = zeroed::<Circle>();
        circle.status = status;
        circle.seat[2].status = SEAT_ACTIVE;
        circle.seat[2].member = WALLET;
        circle
    }

    #[test]
    fn credit_copies_each_deposit_once() {
        let mut seat = circle(STATUS_ACTIVE).seat[2];
        seat.stake = 50;
        seat.credited[0] = 50;
        let mut receipt = member([50, 0]);
        credit(&mut seat, &receipt).unwrap();
        assert_eq!(seat.bal, [0, 0], "the stake is not a balance");
        receipt.deposited = [350, 40];
        credit(&mut seat, &receipt).unwrap();
        credit(&mut seat, &receipt).unwrap();
        assert_eq!((seat.bal, seat.credited), ([300, 40], [350, 40]));
        // A receipt behind the seat (a restored rollup) takes nothing back.
        receipt.deposited = [100, 0];
        credit(&mut seat, &receipt).unwrap();
        assert_eq!((seat.bal, seat.credited), ([300, 40], [350, 40]));
    }

    #[test]
    fn a_member_is_owed_what_the_circle_released() {
        let mut state = circle(STATUS_ACTIVE);
        state.seat[2].withdrawn = [120, 9];
        state.seat[2].credited = [500, 0];
        let receipt = member([700, 30]);
        assert_eq!(
            (owed(&state, &receipt, 0), owed(&state, &receipt, 1)),
            (120, 9)
        );
        // Once closed, deposits the rollup never credited come back too.
        state.status = STATUS_CLOSED;
        assert_eq!(
            (owed(&state, &receipt, 0), owed(&state, &receipt, 1)),
            (320, 39)
        );
        // Cancelled before it started: everything.
        state.status = STATUS_CANCELLED;
        assert_eq!(
            (owed(&state, &receipt, 0), owed(&state, &receipt, 1)),
            (700, 30)
        );
    }

    #[test]
    fn a_receipt_of_another_seat_is_owed_nothing() {
        let mut state = circle(STATUS_CLOSED);
        state.seat[2].withdrawn = [120, 0];
        let mut stranger = member([700, 0]);
        stranger.wallet = OTHER;
        assert_eq!(owed(&state, &stranger, 0), 0);
        assert_eq!(member_seat(&state, &stranger), Err(Error::NotEligible));
        let mut out_of_range = member([700, 0]);
        out_of_range.seat = 40;
        assert_eq!(owed(&state, &out_of_range, 0), 0);
        assert_eq!(member_seat(&state, &out_of_range), Err(Error::NotEligible));
        // A vacated seat.
        state.seat[2].status = SEAT_VACANT;
        assert_eq!(owed(&state, &member([700, 0]), 0), 0);
        assert_eq!(
            member_seat(&state, &member([1, 0])),
            Err(Error::NotEligible)
        );
    }

    #[test]
    fn a_guarantor_is_owed_what_was_not_used() {
        let mut state = circle(STATUS_ACTIVE);
        state.seat[2].guarantor = OTHER;
        state.seat[2].guarantee = 80;
        let mut receipt = member([300, 0]);
        receipt.kind = RECEIPT_GUARANTOR;
        receipt.wallet = OTHER;
        assert_eq!(member_seat(&state, &receipt), Err(Error::NotEligible));
        // Locked while the circle runs.
        assert_eq!(owed(&state, &receipt, 0), 0);
        state.status = STATUS_CLOSED;
        assert_eq!(
            (owed(&state, &receipt, 0), owed(&state, &receipt, 1)),
            (80, 0)
        );
        state.status = STATUS_CANCELLED;
        assert_eq!(owed(&state, &receipt, 0), 300);
        // The member left while the circle was forming.
        state.status = STATUS_FORMING;
        state.seat[2].guarantor = [0; 32];
        assert_eq!(owed(&state, &receipt, 0), 300);
    }
}
