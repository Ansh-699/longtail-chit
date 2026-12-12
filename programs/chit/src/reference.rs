//! Reference values from CoinGecko, in the rollup-only `Ref` account.
//!
//! Every value is a price at 12 decimals. A unit slot holds USDC per unit
//! (rupee, naira, dollar, gram of gold, bitcoin). A token slot holds atoms
//! of token 0 per atom of that token, already at the price a standard sale
//! would get, so the program applies no haircut of its own.
//!
//! `Ref` is an ephemeral account in rollup mode: it cannot be committed, so
//! no reference value reaches mainnet. In local mode it is an ordinary
//! account, which is what lets LiteSVM run the round logic.

use pinocchio::{cpi::Signer, error::ProgramError, AccountView, Address, ProgramResult};
use rollup_kit::{
    account::{bytes_mut, create_pda, init_header, load_mut, now, Layout},
    magicblock,
    reference::Caps,
    seeds, Error as KitError, Reader,
};

use crate::{error::Error, state::*};

/// A round opens, and the other token is accepted, only on a value at most
/// this old.
pub const MAX_REF_AGE: i64 = 300;
/// What one post may do: confidence up to 1%, 0.5% plus 0.1% a second,
/// never more than 10% at once (Equinox's caps).
pub const REF_CAPS: Caps = Caps::DEFAULT;
/// Prices carry 12 decimals.
pub const PRICE_SCALE: u128 = 1_000_000_000_000;

/// 13 `init_ref` (rollup; the reporter): `[reporter (s,w), config, sponsor
/// (w), ref (w), system_program, magic_vault (w), magic_program]`, then the
/// current `Ref` once the sponsor keeps a nonce. Data `nonce [8]`: random,
/// not all zeros.
///
/// Makes `Ref` at `["ref", nonce]` and writes the nonce into the sponsor in
/// the same transaction, so nobody can know the address before it exists
/// and fund it first: at the fixed `["ref"]` that stopped the rollup from
/// ever making it, and every circle of the deployment from opening a round
/// (local rollup, 11 Dec 2026). An address someone did fund is refused
/// (`AddressTaken`): send again with a fresh nonce. Once there is a `Ref`,
/// another is made only when the rollup lost it, at a fresh nonce: the old
/// one is public.
///
/// In rollup mode `Ref` is an ephemeral account paid by the sponsor; in
/// local mode an ordinary one paid by the reporter.
pub fn init_ref(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [reporter, config, sponsor_view, reference, _system, magic_vault, magic_program, rest @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let nonce = magicblock::read_nonce(data)?;
    data.end()?;
    let config = load_config(config, program_id)?;
    if !reporter.is_signer() || reporter.address().to_bytes() != config.reporter {
        return Err(Error::Unauthorized.into());
    }
    let sponsor = load_mut::<Sponsor, 1>(sponsor_view, &[SPONSOR_SEED], program_id)?;
    if sponsor.ref_nonce != [0; 8] {
        let current = rest.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
        let (address, _) =
            Address::find_program_address(&[REF_SEED, &sponsor.ref_nonce], program_id);
        if *current.address() != address {
            return Err(KitError::InvalidAccount.into());
        }
        if current.owned_by(program_id) {
            return Err(KitError::AlreadyInitialized.into());
        }
    }
    let (address, bump) = Address::find_program_address(&[REF_SEED, &nonce], program_id);
    if *reference.address() != address {
        return Err(KitError::InvalidAccount.into());
    }
    let b = [bump];
    let ref_seeds = seeds!(REF_SEED, &nonce, &b);
    let ref_signer = Signer::from(&ref_seeds);
    if config.rollup() {
        let sponsor_bump = [sponsor.bump];
        let sponsor_seeds = seeds!(SPONSOR_SEED, &sponsor_bump);
        magicblock::create_ephemeral(
            sponsor_view,
            reference,
            magic_vault,
            magic_program,
            Ref::LEN as u32,
            &[Signer::from(&sponsor_seeds), ref_signer],
        )?;
    } else {
        create_pda(reporter, reference, Ref::LEN, program_id, &[ref_signer])?;
    }
    init_header::<Ref>(bytes_mut(reference), bump)?;
    sponsor.ref_nonce = nonce;
    Ok(())
}

/// 14 `post_ref` (rollup; the reporter): `[reporter (s), config, sponsor,
/// ref (w)]`, data `slot u8, value i64, confidence u64, publish_time i64,
/// flags u8`. `ref` is at the sponsor's nonce. The kit refuses a post that
/// moves too far, is too uncertain or is not newer than the last.
pub fn post_ref(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [reporter, config, sponsor, reference, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let slot = data.u8()? as usize;
    let value = data.i64()?;
    let confidence = data.u64()?;
    let publish_time = data.i64()?;
    let flags = data.u8()?;
    data.end()?;
    let config = load_config(config, program_id)?;
    if !reporter.is_signer() || reporter.address().to_bytes() != config.reporter {
        return Err(Error::Unauthorized.into());
    }
    if slot >= REF_SLOTS || flags & !REF_REFUSE != 0 {
        return Err(Error::InvalidInstruction.into());
    }
    if slot >= UNIT_SLOTS && config.alt_mints[slot - UNIT_SLOTS] == [0; 32] {
        return Err(Error::InvalidInstruction.into());
    }
    let nonce = ref_nonce(sponsor, program_id)?;
    let reference = load_mut::<Ref, 2>(reference, &[REF_SEED, &nonce], program_id)?;
    let entry = &mut reference.slots[slot];
    entry
        .px
        .post(value, confidence, publish_time, now()?, &REF_CAPS)?;
    entry.flags = flags;
    Ok(())
}

/// The unit's price, if posted within `MAX_REF_AGE`.
pub fn unit_value(reference: &Ref, unit: u16, now: i64) -> Result<i64, Error> {
    let slot = reference
        .slots
        .get(unit as usize)
        .filter(|_| (unit as usize) < UNIT_SLOTS)
        .ok_or(Error::StaleRef)?;
    if !slot.px.is_fresh(now, MAX_REF_AGE) {
        return Err(Error::StaleRef);
    }
    Ok(slot.px.value)
}

/// The price of the circle's other token, if it is accepted right now:
/// posted within `MAX_REF_AGE` and not flagged.
pub fn alt_value(reference: &Ref, alt_index: u8, now: i64) -> Result<u64, Error> {
    let slot = reference
        .slots
        .get(UNIT_SLOTS + alt_index as usize)
        .filter(|_| alt_index != NO_ALT)
        .ok_or(Error::AltRefused)?;
    if slot.flags & REF_REFUSE != 0 || !slot.px.is_fresh(now, MAX_REF_AGE) {
        return Err(Error::AltRefused);
    }
    Ok(slot.px.value as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn posted(value: i64, publish_time: i64, flags: u8) -> RefSlot {
        let mut slot: RefSlot = unsafe { core::mem::zeroed() };
        slot.px.value = value;
        slot.px.publish_time = publish_time;
        slot.flags = flags;
        slot
    }

    #[test]
    fn a_unit_needs_a_fresh_value_in_a_unit_slot() {
        let mut reference = zeroed::<Ref>();
        reference.slots[2] = posted(11_800_000_000, 1_000, 0);
        assert_eq!(unit_value(&reference, 2, 1_300), Ok(11_800_000_000));
        assert_eq!(unit_value(&reference, 2, 1_301), Err(Error::StaleRef));
        assert_eq!(unit_value(&reference, 3, 1_000), Err(Error::StaleRef));
        // Slots 14 and 15 price tokens, and 16 does not exist.
        reference.slots[14] = posted(5, 1_000, 0);
        assert_eq!(unit_value(&reference, 14, 1_000), Err(Error::StaleRef));
        assert_eq!(unit_value(&reference, 16, 1_000), Err(Error::StaleRef));
    }

    #[test]
    fn the_other_token_is_refused_when_stale_flagged_or_absent() {
        let mut reference = zeroed::<Ref>();
        reference.slots[UNIT_SLOTS + 1] = posted(20_000_000_000, 1_000, 0);
        assert_eq!(alt_value(&reference, 1, 1_300), Ok(20_000_000_000));
        assert_eq!(alt_value(&reference, 1, 1_301), Err(Error::AltRefused));
        assert_eq!(alt_value(&reference, 0, 1_000), Err(Error::AltRefused));
        assert_eq!(alt_value(&reference, NO_ALT, 1_000), Err(Error::AltRefused));
        assert_eq!(alt_value(&reference, 2, 1_000), Err(Error::AltRefused));
        reference.slots[UNIT_SLOTS + 1].flags = REF_REFUSE;
        assert_eq!(alt_value(&reference, 1, 1_000), Err(Error::AltRefused));
    }
}
