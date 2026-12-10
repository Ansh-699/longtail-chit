//! Not part of Chit. A probe of what MagicBlock's rollup does with an
//! account when no program asks it to, run by `scripts/spike-autocommit.mjs`
//! on the local rollup:
//!
//! * Does the rollup commit a delegated account on its own once its commit
//!   frequency has passed? `DelegateArgs.commit_frequency_ms` is "the
//!   frequency at which the validator should commit the account data if no
//!   commit is triggered by the owning program"; rollup-kit's `delegate`
//!   always asks for `u32::MAX` ms (49.7 days), so the probe delegates with a
//!   frequency of its own.
//! * Can a program commit an ephemeral account, and does a private
//!   permission hide one behind the private rollup's door?
//!
//! 0 `delegate`  `[payer (s,w), probe (w), system_program]` and a delegation
//!               tail; data `id u8, frequency_ms u32, validator [32], extra
//!               u64`. Creates `["probe", id]` (16 bytes, `extra` lamports
//!               above its rent so it can pay for commits) and delegates it.
//! 1 `write`     `[account (w)]`, data `value u64`: into bytes 0..8 of an
//!               account this program owns.
//! 2 `commit`    `[probe (w), account (w), magic_context (w), fee_vault (w),
//!               magic_program]`, data `id u8, validator [32]`: the probe pays
//!               and schedules a commit of `account` (of itself when
//!               `account` is the probe).
//! 3 `ephemeral` `[probe (w), sealed (w), vault (w), magic_program]`, data
//!               `id u8`: creates `["sealed", id]`, an ephemeral account of
//!               16 bytes, the probe paying.
//! 4 `seal`      `[probe (w), sealed, permission (w), vault (w),
//!               magic_program, permission_program]`, data `id u8`: a private
//!               permission with no members on the ephemeral account.
#![no_std]

use pinocchio::{
    cpi::{invoke_signed, Signer},
    error::ProgramError,
    instruction::{InstructionAccount, InstructionView},
    AccountView, Address, ProgramResult,
};
use rollup_kit::{
    account::{bytes, bytes_mut, create_pda},
    magicblock::{
        self, encode_delegate_data, Commit, DelegationTail, DELEGATE_BUFFER_TAG, DELEGATE_DATA_MAX,
        DELEGATION_PROGRAM_ID,
    },
    per::acl,
    seeds, Reader,
};

pinocchio::nostd_panic_handler!();

const PROBE: &[u8] = b"probe";
const SEALED: &[u8] = b"sealed";
const LEN: usize = 16;

pub fn process_instruction(
    program_id: &Address,
    accounts: &mut [AccountView],
    data: &[u8],
) -> ProgramResult {
    let accounts: &[AccountView] = accounts;
    let (&tag, rest) = data
        .split_first()
        .ok_or(ProgramError::InvalidInstructionData)?;
    let data = &mut Reader(rest);
    match tag {
        0 => delegate(program_id, accounts, data),
        1 => write(program_id, accounts, data),
        2 => commit(program_id, accounts, data),
        3 => ephemeral(program_id, accounts, data),
        4 => seal(program_id, accounts, data),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

/// The address and bump of `[seed, id]`, checked against `account`.
fn pda(
    account: &AccountView,
    seed: &[u8],
    id: u8,
    program_id: &Address,
) -> Result<u8, ProgramError> {
    let (address, bump) = Address::find_program_address(&[seed, &[id]], program_id);
    if *account.address() != address {
        return Err(ProgramError::InvalidSeeds);
    }
    Ok(bump)
}

fn delegate(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [payer, probe, system, tail @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let id = data.u8()?;
    let frequency_ms = data.u32()?;
    let validator = Address::new_from_array(data.key()?);
    let extra = data.u64()?;
    data.end()?;
    let (idb, b) = ([id], [pda(probe, PROBE, id, program_id)?]);
    let probe_seeds = seeds!(PROBE, &idb, &b);
    let signer = Signer::from(&probe_seeds);
    create_pda(
        payer,
        probe,
        LEN,
        program_id,
        core::slice::from_ref(&signer),
    )?;
    pinocchio_system::instructions::Transfer {
        from: payer,
        to: probe,
        lamports: extra,
    }
    .invoke()?;
    delegate_every(
        program_id,
        probe,
        &[PROBE, &idb],
        &signer,
        payer,
        system,
        &DelegationTail::parse(tail)?,
        &validator,
        frequency_ms,
    )
}

/// rollup-kit's `magicblock::delegate`, line for line, with the commit
/// frequency the caller asks for in place of the kit's `u32::MAX`.
#[allow(clippy::too_many_arguments)]
fn delegate_every(
    program_id: &Address,
    account: &AccountView,
    seeds: &[&[u8]],
    account_signer: &Signer,
    payer: &AccountView,
    system_program: &AccountView,
    tail: &DelegationTail,
    validator: &Address,
    frequency_ms: u32,
) -> ProgramResult {
    if *tail.delegation_program.address() != DELEGATION_PROGRAM_ID
        || tail.owner_program.address() != program_id
        || *system_program.address() != pinocchio_system::ID
    {
        return Err(ProgramError::InvalidArgument);
    }
    let (buffer_address, buffer_bump) = Address::find_program_address(
        &[DELEGATE_BUFFER_TAG, account.address().as_ref()],
        program_id,
    );
    if *tail.buffer.address() != buffer_address {
        return Err(ProgramError::InvalidSeeds);
    }
    let bump = [buffer_bump];
    let buffer_seeds = seeds!(DELEGATE_BUFFER_TAG, account.address().as_ref(), &bump);
    create_pda(
        payer,
        tail.buffer,
        account.data_len(),
        program_id,
        &[Signer::from(&buffer_seeds)],
    )?;
    bytes_mut(tail.buffer).copy_from_slice(bytes(account));
    bytes_mut(account).fill(0);

    let mut owned = *account;
    unsafe { owned.assign(&pinocchio_system::ID) };
    let assign_metas = [InstructionAccount::writable_signer(account.address())];
    let mut assign_data = [0u8; 36];
    assign_data[0] = 1; // SystemInstruction::Assign
    assign_data[4..36].copy_from_slice(DELEGATION_PROGRAM_ID.as_ref());
    invoke_signed(
        &InstructionView {
            program_id: &pinocchio_system::ID,
            accounts: &assign_metas,
            data: &assign_data,
        },
        &[account],
        core::slice::from_ref(account_signer),
    )?;

    let mut data = [0u8; DELEGATE_DATA_MAX];
    let len = encode_delegate_data(seeds, validator, &mut data)?;
    // `DelegateArgs.commit_frequency_ms`, right after the discriminator.
    data[8..12].copy_from_slice(&frequency_ms.to_le_bytes());
    let metas = [
        InstructionAccount::writable_signer(payer.address()),
        InstructionAccount::writable_signer(account.address()),
        InstructionAccount::readonly(program_id),
        InstructionAccount::writable(tail.buffer.address()),
        InstructionAccount::writable(tail.record.address()),
        InstructionAccount::writable(tail.metadata.address()),
        InstructionAccount::readonly(system_program.address()),
    ];
    invoke_signed(
        &InstructionView {
            program_id: &DELEGATION_PROGRAM_ID,
            accounts: &metas,
            data: &data[..len],
        },
        &[
            payer,
            account,
            tail.owner_program,
            tail.buffer,
            tail.record,
            tail.metadata,
            system_program,
        ],
        core::slice::from_ref(account_signer),
    )?;

    let refund = tail.buffer.lamports();
    let mut buffer = *tail.buffer;
    // SAFETY: as in the kit, nothing borrows the buffer's data.
    unsafe { (*buffer.account_mut_ptr()).data_len = 0 };
    unsafe { buffer.assign(&pinocchio_system::ID) };
    pinocchio_system::instructions::Transfer {
        from: tail.buffer,
        to: payer,
        lamports: refund,
    }
    .invoke_signed(&[Signer::from(&buffer_seeds)])
}

fn write(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [account, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let value = data.u64()?;
    data.end()?;
    if !account.owned_by(program_id) || !account.is_writable() || account.data_len() < 8 {
        return Err(ProgramError::InvalidAccountData);
    }
    bytes_mut(account)[..8].copy_from_slice(&value.to_le_bytes());
    Ok(())
}

fn commit(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [probe, account, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let id = data.u8()?;
    let validator = data.key()?;
    data.end()?;
    let (idb, b) = ([id], [pda(probe, PROBE, id, program_id)?]);
    let probe_seeds = seeds!(PROBE, &idb, &b);
    let commit = Commit::parse(rest, probe, &validator)?;
    if account.address() == probe.address() {
        commit.commit_payer(&Signer::from(&probe_seeds))
    } else {
        commit.commit(account, &Signer::from(&probe_seeds))
    }
}

fn ephemeral(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [probe, sealed, vault, magic_program, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let id = data.u8()?;
    data.end()?;
    let idb = [id];
    let (pb, sb) = (
        [pda(probe, PROBE, id, program_id)?],
        [pda(sealed, SEALED, id, program_id)?],
    );
    let (probe_seeds, sealed_seeds) = (seeds!(PROBE, &idb, &pb), seeds!(SEALED, &idb, &sb));
    magicblock::create_ephemeral(
        probe,
        sealed,
        vault,
        magic_program,
        LEN as u32,
        &[Signer::from(&probe_seeds), Signer::from(&sealed_seeds)],
    )
}

fn seal(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [probe, sealed, permission, vault, magic_program, permission_program, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let id = data.u8()?;
    data.end()?;
    let idb = [id];
    let (pb, sb) = (
        [pda(probe, PROBE, id, program_id)?],
        [pda(sealed, SEALED, id, program_id)?],
    );
    let (probe_seeds, sealed_seeds) = (seeds!(PROBE, &idb, &pb), seeds!(SEALED, &idb, &sb));
    acl::seal(
        sealed,
        permission,
        probe,
        vault,
        magic_program,
        permission_program,
        &[Signer::from(&sealed_seeds), Signer::from(&probe_seeds)],
    )
}

#[cfg(feature = "bpf-entrypoint")]
mod entrypoint {
    use pinocchio::{no_allocator, program_entrypoint, AccountView, Address, ProgramResult};

    program_entrypoint!(process_instruction);
    no_allocator!();

    fn process_instruction(
        program_id: &Address,
        accounts: &mut [AccountView],
        data: &[u8],
    ) -> ProgramResult {
        crate::process_instruction(program_id, accounts, data)
    }
}
