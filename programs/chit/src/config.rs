//! Program setup and roles (mainnet).

use pinocchio::{cpi::Signer, error::ProgramError, AccountView, Address, ProgramResult};
use pinocchio_system::instructions::Transfer;
use rollup_kit::{
    account::{bytes_mut, create_pda, init_header, load_mut, require_upgrade_authority, Layout},
    magicblock::{self, DelegationTail},
    seeds, Error as KitError, Reader,
};

use crate::{error::Error, state::*};

/// What the sponsor takes into the rollup: the rent of `Ref`, twice, so it
/// can be created again after a rollup restart.
pub const SPONSOR_LAMPORTS: u64 = 2 * magicblock::ephemeral_rent(size_of::<Ref>());

/// 0 `init_config` (mainnet; once, by the program's upgrade authority):
/// `[admin (s,w), config (w), sponsor (w), system_program, program_data]`,
/// then in rollup mode a delegation tail for the sponsor. Data `validator
/// [32]` (zero = local mode), `reporter [32]`, `attester [32]`, `usdc_mint
/// [32]`, `practice_mint [32]`, `alt_mint [32]` twice.
///
/// The admin must be the upgrade authority recorded in `program_data`, the
/// program's ProgramData account: otherwise anyone could initialise a fresh
/// deploy first and own its roles and mints.
pub fn init_config(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [admin, config, sponsor, system, program_data, tail @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let validator = data.key()?;
    let reporter = data.key()?;
    let attester = data.key()?;
    let usdc_mint = data.key()?;
    let practice_mint = data.key()?;
    let alt_mints = [data.key()?, data.key()?];
    data.end()?;
    require_upgrade_authority(program_id, program_data, admin)?;
    check_mints(&usdc_mint, &practice_mint, &alt_mints)?;
    let (config_address, config_bump) = Address::find_program_address(&[CONFIG_SEED], program_id);
    let (sponsor_address, sponsor_bump) =
        Address::find_program_address(&[SPONSOR_SEED], program_id);
    if *config.address() != config_address || *sponsor.address() != sponsor_address {
        return Err(KitError::InvalidAccount.into());
    }
    let cb = [config_bump];
    create_pda(
        admin,
        config,
        Config::LEN,
        program_id,
        &[Signer::from(&seeds!(CONFIG_SEED, &cb))],
    )?;
    let state = init_header::<Config>(bytes_mut(config), config_bump)?;
    state.admin = admin.address().to_bytes();
    state.reporter = reporter;
    state.attester = attester;
    state.validator = validator;
    state.usdc_mint = usdc_mint;
    state.practice_mint = practice_mint;
    state.alt_mints = alt_mints;

    let sb = [sponsor_bump];
    let sponsor_seeds = seeds!(SPONSOR_SEED, &sb);
    let sponsor_signer = Signer::from(&sponsor_seeds);
    create_pda(
        admin,
        sponsor,
        Sponsor::LEN,
        program_id,
        core::slice::from_ref(&sponsor_signer),
    )?;
    init_header::<Sponsor>(bytes_mut(sponsor), sponsor_bump)?;
    if state.rollup() {
        Transfer {
            from: admin,
            to: sponsor,
            lamports: SPONSOR_LAMPORTS,
        }
        .invoke()?;
        magicblock::delegate(
            program_id,
            sponsor,
            &[SPONSOR_SEED],
            &sponsor_signer,
            admin,
            system,
            &DelegationTail::parse(tail)?,
            &Address::new_from_array(validator),
        )?;
    }
    Ok(())
}

/// The main mint is set, and no two configured mints are the same.
fn check_mints(
    usdc_mint: &[u8; 32],
    practice_mint: &[u8; 32],
    alt_mints: &[[u8; 32]; 2],
) -> Result<(), Error> {
    let mints = [usdc_mint, practice_mint, &alt_mints[0], &alt_mints[1]];
    if *usdc_mint == [0; 32] {
        return Err(Error::InvalidInstruction);
    }
    for (i, a) in mints.iter().enumerate() {
        for b in &mints[i + 1..] {
            if **a != [0; 32] && a == b {
                return Err(Error::InvalidInstruction);
            }
        }
    }
    Ok(())
}

/// 1 `set_config` (mainnet; the admin): `[admin (s), config (w)]`, data
/// `new_admin [32]` (zero = keep), `reporter [32]`, `attester [32]`,
/// `usdc_mint [32]`, `practice_mint [32]`, `alt_mint [32]` twice, `pause
/// u8`. The validator is fixed at `init_config`: circles are delegated to it.
pub fn set_config(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [admin, config, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let new_admin = data.key()?;
    let reporter = data.key()?;
    let attester = data.key()?;
    let usdc_mint = data.key()?;
    let practice_mint = data.key()?;
    let alt_mints = [data.key()?, data.key()?];
    let pause = data.u8()?;
    data.end()?;
    let state = load_mut::<Config, 1>(config, &[CONFIG_SEED], program_id)?;
    if !admin.is_signer() || admin.address().to_bytes() != state.admin {
        return Err(Error::Unauthorized.into());
    }
    check_mints(&usdc_mint, &practice_mint, &alt_mints)?;
    // A circle keeps its original mint but reads prices by slot throughout
    // its lifetime. Reusing a slot could price old deposits as another token.
    for (current, next) in state.alt_mints.iter().zip(&alt_mints) {
        if *current != [0; 32] && current != next {
            return Err(Error::InvalidInstruction.into());
        }
    }
    if pause & !(PAUSE_CIRCLES | PAUSE_DEPOSITS | PAUSE_PAYOUTS) != 0 {
        return Err(Error::InvalidInstruction.into());
    }
    if new_admin != [0; 32] {
        state.admin = new_admin;
    }
    state.reporter = reporter;
    state.attester = attester;
    state.usdc_mint = usdc_mint;
    state.practice_mint = practice_mint;
    state.alt_mints = alt_mints;
    state.pause = pause;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configured_mints_are_distinct() {
        let (a, b, c) = ([1; 32], [2; 32], [3; 32]);
        let none = [0; 32];
        assert_eq!(check_mints(&a, &none, &[none, none]), Ok(()));
        assert_eq!(check_mints(&a, &b, &[c, none]), Ok(()));
        for bad in [
            check_mints(&none, &b, &[none, none]),
            check_mints(&a, &a, &[none, none]),
            check_mints(&a, &b, &[b, none]),
            check_mints(&a, &b, &[c, c]),
            check_mints(&a, &none, &[none, a]),
        ] {
            assert_eq!(bad, Err(Error::InvalidInstruction));
        }
    }
}
