//! Chit: a savings circle whose rounds are sealed-bid auctions, run in a
//! MagicBlock ephemeral rollup. Pinocchio, `no_std`, no allocator, built on
//! rollup-kit.
//!
//! Members pay a fixed contribution each period into the circle's vault.
//! Each round, members who want the pot bid a discount; the largest discount
//! wins the pot less the discount, which is shared among the others. Each
//! seat wins once. Contributions are denominated in a unit (a currency,
//! gold, bitcoin) priced from CoinGecko and paid in USDC or one other token.
//!
//! **Modes.** `Config.validator` picks the mode at `init_config`. All zeros
//! is local mode: nothing is delegated, `Ref` and `Live` are ordinary
//! accounts and no MagicBlock call is made, so LiteSVM runs every
//! instruction. Anything else is rollup mode. Every check runs in both.
//!
//! **Layers.** Tokens and their receipts never leave mainnet. A circle's
//! ledger lives in the rollup once it is active; mainnet pays out only
//! what a committed circle says (`custody::pay`). Reference values exist
//! only in rollup accounts that cannot be committed.
#![no_std]

#[cfg(test)]
extern crate std;

pinocchio::nostd_panic_handler!();

use pinocchio::{error::ProgramError, AccountView, Address, ProgramResult};
use rollup_kit::{magicblock, per::vrf, Reader};

pub mod circle;
pub mod config;
pub mod custody;
pub mod error;
pub mod record;
pub mod reference;
pub mod round;
pub mod sealed;
pub mod session;
pub mod state;

pub use error::Error;

include!(concat!(env!("OUT_DIR"), "/program_id.rs"));

/// This program's `["identity"]` PDA, which signs randomness requests.
/// Derived at compile time: doing it in the program costs too much compute.
pub const PROGRAM_IDENTITY: ([u8; 32], u8) = vrf::program_identity_pda_const(&ID);
/// The VRF program's signer for callbacks into this program.
pub const VRF_CALLBACK_SIGNER: Address =
    Address::new_from_array(vrf::scoped_vrf_identity_const(&ID).0);

/// First data byte. Opcodes stay below 196: the undelegate callback's
/// discriminator starts with that byte and is routed before dispatch.
pub mod opcode {
    pub const INIT_CONFIG: u8 = 0;
    pub const SET_CONFIG: u8 = 1;
    pub const ATTEST: u8 = 2;
    pub const CREATE_CIRCLE: u8 = 3;
    pub const JOIN: u8 = 4;
    pub const GUARANTEE: u8 = 5;
    pub const LEAVE: u8 = 6;
    pub const START: u8 = 7;
    pub const ON_DRAW: u8 = 8;
    pub const ACTIVATE: u8 = 9;
    pub const DEPOSIT: u8 = 10;
    pub const OPEN_SESSION: u8 = 11;
    pub const CLOSE_SESSION: u8 = 12;
    pub const INIT_REF: u8 = 13;
    pub const POST_REF: u8 = 14;
    pub const SEAL: u8 = 15;
    pub const CREDIT: u8 = 16;
    pub const PAY_DUE: u8 = 17;
    pub const PLACE_BID: u8 = 18;
    pub const REVEAL_BID: u8 = 19;
    pub const TICK: u8 = 20;
    pub const REQUEST_WITHDRAWAL: u8 = 21;
    pub const FINISH: u8 = 22;
    pub const PAY: u8 = 23;
    pub const RECORD: u8 = 24;
    pub const CLOSE_CIRCLE: u8 = 25;
    pub const CANCEL: u8 = 26;
    pub const SCHEDULE: u8 = 27;
    pub const CLOSE_RECEIPT: u8 = 28;
}

pub fn process_instruction(
    program_id: &Address,
    accounts: &mut [AccountView],
    data: &[u8],
) -> ProgramResult {
    if program_id != &ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    let accounts: &[AccountView] = accounts;
    if data.starts_with(&magicblock::EXTERNAL_UNDELEGATE_DISCRIMINATOR) {
        return magicblock::external_undelegate(program_id, accounts, data);
    }
    let (&tag, rest) = data.split_first().ok_or(Error::InvalidInstruction)?;
    let data = &mut Reader(rest);
    use opcode::*;
    match tag {
        INIT_CONFIG => config::init_config(program_id, accounts, data),
        SET_CONFIG => config::set_config(program_id, accounts, data),
        ATTEST => record::attest(program_id, accounts, data),
        CREATE_CIRCLE => circle::create_circle(program_id, accounts, data),
        JOIN => circle::join(program_id, accounts),
        GUARANTEE => circle::guarantee(program_id, accounts, data),
        LEAVE => circle::leave(program_id, accounts),
        START => circle::start(program_id, accounts, data),
        ON_DRAW => circle::on_draw(program_id, accounts, data),
        ACTIVATE => circle::activate(program_id, accounts),
        DEPOSIT => custody::deposit(program_id, accounts, data),
        OPEN_SESSION => session::open_session(program_id, accounts, data),
        CLOSE_SESSION => session::close_session(program_id, accounts),
        INIT_REF => reference::init_ref(program_id, accounts, data),
        POST_REF => reference::post_ref(program_id, accounts, data),
        SEAL => sealed::seal(program_id, accounts, data),
        CREDIT => custody::credit_seat(program_id, accounts),
        PAY_DUE => round::pay_due(program_id, accounts, data),
        PLACE_BID => sealed::place_bid(program_id, accounts, data),
        REVEAL_BID => sealed::reveal_bid(program_id, accounts, data),
        TICK => round::tick(program_id, accounts, data),
        REQUEST_WITHDRAWAL => custody::request_withdrawal(program_id, accounts, data),
        FINISH => round::finish(program_id, accounts),
        PAY => custody::pay(program_id, accounts, data),
        RECORD => record::record(program_id, accounts, data),
        CLOSE_CIRCLE => circle::close_circle(program_id, accounts),
        CANCEL => circle::cancel(program_id, accounts),
        SCHEDULE => round::schedule(program_id, accounts, data),
        CLOSE_RECEIPT => custody::close_receipt(program_id, accounts),
        _ => Err(Error::InvalidInstruction.into()),
    }
}

#[cfg(feature = "bpf-entrypoint")]
mod entrypoint {
    use pinocchio::{no_allocator, program_entrypoint, AccountView, Address, ProgramResult};

    program_entrypoint!(process_instruction);
    // The official MagicBlock crate links `alloc`; nothing this program
    // calls allocates, and an allocation would abort the transaction.
    no_allocator!();

    fn process_instruction(
        program_id: &Address,
        accounts: &mut [AccountView],
        data: &[u8],
    ) -> ProgramResult {
        crate::process_instruction(program_id, accounts, data)
    }
}
