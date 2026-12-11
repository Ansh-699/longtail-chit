//! The repayment record: what a wallet did across circles. Mainnet only,
//! one account per wallet, written by two instructions: `attest` sets the
//! Seeker Genesis Token the wallet proved it holds, and `record` folds a
//! closed circle's seat counters into it.

use pinocchio::{cpi::Signer, error::ProgramError, AccountView, Address, ProgramResult};
use rollup_kit::{
    account::{bytes_mut, create_pda, init_header, load_mut, Layout},
    seeds, Error as KitError, Reader,
};

use crate::{error::Error, state::*};

/// 2 `attest` (mainnet; the attester, who pays): `[attester (s,w), config,
/// record (w), system_program]`, data `wallet [32], sgt_mint [32]`. Creates
/// the wallet's record if it has none and sets its Genesis Token mint.
///
/// The check that the wallet holds that token happens off chain, in the
/// Worker that holds the attester key: the program trusts the attester.
pub fn attest(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [attester, config, record, _system, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let wallet = data.key()?;
    let sgt_mint = data.key()?;
    data.end()?;
    let config = load_config(config, program_id)?;
    if !attester.is_signer() || attester.address().to_bytes() != config.attester {
        return Err(Error::Unauthorized.into());
    }
    if wallet == [0; 32] || sgt_mint == [0; 32] {
        return Err(Error::InvalidInstruction.into());
    }
    let state = if record.owned_by(program_id) {
        load_mut::<Record, 2>(record, &[RECORD_SEED, &wallet], program_id)?
    } else {
        let (address, bump) = Address::find_program_address(&[RECORD_SEED, &wallet], program_id);
        if *record.address() != address {
            return Err(KitError::InvalidAccount.into());
        }
        let b = [bump];
        create_pda(
            attester,
            record,
            Record::LEN,
            program_id,
            &[Signer::from(&seeds!(RECORD_SEED, &wallet, &b))],
        )?;
        let state = init_header::<Record>(bytes_mut(record), bump)?;
        state.wallet = wallet;
        state
    };
    state.sgt_mint = sgt_mint;
    Ok(())
}

/// Adds a seat's counters to its wallet's record. A circle that was unwound
/// (`unwound`) counts its rounds, and any default, but no finished circle.
pub fn fold(record: &mut Record, seat: &Seat, unwound: bool) {
    let add = |total: &mut u32, count: u8| *total = total.saturating_add(u32::from(count));
    add(&mut record.rounds_on_time, seat.on_time);
    add(&mut record.rounds_late, seat.late);
    add(&mut record.covered, seat.covered);
    if seat.status == SEAT_DEFAULTED {
        add(&mut record.defaults, 1);
    } else if !unwound {
        add(&mut record.circles_done, 1);
    }
}

/// 24 `record` (mainnet; anyone): `[circle (w), record (w)]`, data `seat
/// u8`. Once the circle is closed and back on mainnet, folds the seat's
/// counters into its member's record, once. A practice circle writes none.
pub fn record(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [circle_view, record, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let index = data.u8()? as usize;
    data.end()?;
    let circle = load_circle_mut(circle_view, program_id)?;
    if circle.status != STATUS_CLOSED {
        return Err(Error::NotClosed.into());
    }
    if circle.practice() {
        return Err(Error::NotEligible.into());
    }
    let unwound = circle.unwound();
    let seat = circle
        .seat
        .get_mut(index)
        .filter(|seat| seat.status != SEAT_VACANT)
        .ok_or(Error::NotEligible)?;
    if seat.flags & SEAT_RECORDED != 0 {
        return Err(Error::NothingOwed.into());
    }
    let record = load_mut::<Record, 2>(record, &[RECORD_SEED, &seat.member], program_id)?;
    fold(record, seat, unwound);
    seat.flags |= SEAT_RECORDED;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seat_folds_into_the_record() {
        let mut record: Record = unsafe { core::mem::zeroed() };
        let mut seat: Seat = unsafe { core::mem::zeroed() };
        seat.status = SEAT_ACTIVE;
        seat.on_time = 9;
        seat.late = 2;
        seat.covered = 1;
        fold(&mut record, &seat, false);
        assert_eq!(
            (
                record.circles_done,
                record.rounds_on_time,
                record.rounds_late,
                record.covered,
                record.defaults
            ),
            (1, 9, 2, 1, 0)
        );
        // A default counts against the wallet and not as a finished circle.
        seat.status = SEAT_DEFAULTED;
        fold(&mut record, &seat, false);
        assert_eq!((record.circles_done, record.defaults), (1, 1));
        assert_eq!(record.rounds_on_time, 18);
        record.rounds_late = u32::MAX;
        fold(&mut record, &seat, false);
        assert_eq!(record.rounds_late, u32::MAX, "saturates");
    }
}
