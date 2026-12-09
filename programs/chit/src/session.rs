//! Session keys: rollup-kit's `Session`, with Chit's action bits. The phone
//! wallet signs once on mainnet (`open_session`, in the same transaction as
//! `join`); after that the key in the app's secure storage pays, bids and
//! asks for withdrawals in the rollup without a prompt.
//!
//! A withdrawal only ever pays the member's own associated token account,
//! so letting a session request one cannot redirect funds.

use pinocchio::{AccountView, Address, ProgramResult};
use rollup_kit::{session, Reader};

pub const ACTION_PAY: u8 = 1;
pub const ACTION_BID: u8 = 2;
pub const ACTION_WITHDRAW: u8 = 4;
pub const ALL_ACTIONS: u8 = ACTION_PAY | ACTION_BID | ACTION_WITHDRAW;
/// The longest grant one signature can make.
pub const MAX_SESSION_SECONDS: i64 = 30 * 24 * 3_600;

/// 11 `open_session` (mainnet): `[owner (s,w), session (w), system_program]`,
/// data `key [32], expires_at i64, actions u8`.
pub fn open_session(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    session::open(program_id, accounts, data, ALL_ACTIONS, MAX_SESSION_SECONDS)
}

/// 12 `close_session` (mainnet): `[owner (s,w), session (w)]`.
pub fn close_session(program_id: &Address, accounts: &[AccountView]) -> ProgramResult {
    session::close(program_id, accounts)
}
