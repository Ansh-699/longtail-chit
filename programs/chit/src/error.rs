//! Chit's own errors, `0x7000` upward. rollup-kit's are `0x6B00..=0x6BFF`
//! and reach the caller unchanged (wrong account, arithmetic overflow, a
//! refused reference post, a session that may not act).

use pinocchio::error::ProgramError;

#[repr(u32)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Error {
    InvalidInstruction = 0x7000,
    /// The signer does not hold the role the instruction needs.
    Unauthorized = 0x7001,
    Paused = 0x7002,
    /// Circle terms outside what the program allows.
    InvalidTerms = 0x7003,
    /// Zero, above the caller's maximum, or not payable in that token.
    InvalidAmount = 0x7004,
    InsufficientFunds = 0x7005,
    CircleNotForming = 0x7006,
    CircleFull = 0x7007,
    /// The wallet, seat or circle may not do this (wrong status, not a
    /// member, a practice circle, a guarantor who is also a member).
    NotEligible = 0x7008,
    AlreadyWon = 0x7009,
    /// No round is open, or its bidding window is over.
    RoundNotOpen = 0x700A,
    TooEarly = 0x700B,
    /// A bid needs this round's contribution paid first.
    DueNotPaid = 0x700C,
    BidTooHigh = 0x700D,
    /// The unit's reference value is missing or older than 300 seconds.
    StaleRef = 0x700E,
    /// The other token is not accepted now: no fresh price, or flagged.
    AltRefused = 0x700F,
    /// Joining a real circle needs an attested Seeker Genesis Token.
    SgtRequired = 0x7010,
    /// The wallet's record holds a default.
    HasDefault = 0x7011,
    NothingOwed = 0x7012,
    NotClosed = 0x7013,
    /// The circle is not active, or not in the phase the instruction needs.
    NotActive = 0x7014,
    /// A revealed bid does not match its commitment.
    RevealMismatch = 0x7015,
    /// A plain bid needs the book's private permission in place.
    NotSealed = 0x7016,
    /// A seat's counters are not folded into its wallet's record yet.
    RecordsPending = 0x7017,
    /// The receipt has not been paid everything it is owed.
    StillOwed = 0x7018,
}

impl From<Error> for ProgramError {
    fn from(error: Error) -> Self {
        ProgramError::Custom(error as u32)
    }
}
