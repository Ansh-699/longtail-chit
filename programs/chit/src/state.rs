//! Account layouts, seeds and loaders. Every account is `repr(C)`, padded
//! by hand, and starts with the kit's header (`disc, version, bump`), so
//! `load` checks owner, type, version, length and PDA on every use.
//!
//! | Account | Seeds | Size | Where |
//! | --- | --- | --- | --- |
//! | `Config` | `"config"` | 272 | mainnet only |
//! | `Sponsor` | `"sponsor"` | 24 | delegated; pays the rent of `Ref`, keeps its nonce |
//! | `Record` | `"record", wallet` | 96 | mainnet only |
//! | `Receipt` | `"receipt", circle, wallet` | 112 | mainnet only |
//! | vault (SPL token account) | `"vault", circle, mint` | 165 | mainnet, its own authority |
//! | `Circle` | `"circle", organiser, id u64 LE` | 6,000 | delegated at `activate` |
//! | `Book` | `"book", circle` | 1,600 | mainnet only, never delegated: the bids in local mode |
//! | `Book` | `"bids", circle, nonce` | 1,600 | rollup only (ephemeral, made by `seal`): the bids, private in a Tee circle |
//! | `Ref` | `"ref", nonce` | 1,040 | rollup only (ephemeral, made by `init_ref`) |
//! | `Live` | `"live", circle, nonce` | 64 | rollup only (ephemeral, made by `seal`) |
//!
//! **Addresses nobody can block.** Anyone can stop the rollup from ever
//! creating an account at an address they can work out in advance: they
//! send it lamports on Solana, and the rollup then refuses to create there
//! (rollup-kit's README, "Addresses nobody can block"; shown for Chit's own
//! `["bids", circle]` and `["live", circle]` on a local rollup). So the
//! accounts `seal` makes end their seeds with a nonce its sender picks at
//! random, `Circle.seal_nonce`, which `seal` writes into the circle in the
//! transaction that makes them; every reader derives them from it. `Ref`'s
//! nonce is kept by the sponsor (`init_ref`), the crank's by the circle
//! (`schedule`): the parent the creating instruction writes anyway.

use pinocchio::{error::ProgramError, AccountView, Address};
use rollup_kit::{
    account::{bytes, cast, load, load_mut, Layout},
    magicblock::Nonce,
    reference::Slot,
    Error as KitError,
};

pub const CONFIG_SEED: &[u8] = b"config";
pub const SPONSOR_SEED: &[u8] = b"sponsor";
pub const RECORD_SEED: &[u8] = b"record";
pub const RECEIPT_SEED: &[u8] = b"receipt";
pub const VAULT_SEED: &[u8] = b"vault";
pub const CIRCLE_SEED: &[u8] = b"circle";
pub const BOOK_SEED: &[u8] = b"book";
pub const BIDS_SEED: &[u8] = b"bids";
pub const REF_SEED: &[u8] = b"ref";
pub const LIVE_SEED: &[u8] = b"live";

pub const MAX_SEATS: usize = 32;
pub const MIN_SEATS: u8 = 3;
/// Token index 0 is the circle's mint (USDC or the practice mint), 1 its
/// optional other token.
pub const TOKENS: usize = 2;
pub const NO_SEAT: u8 = 0xFF;
pub const NO_ALT: u8 = 0xFF;

/// `Config.pause` bits.
pub const PAUSE_CIRCLES: u8 = 1; // create_circle, join
pub const PAUSE_DEPOSITS: u8 = 2; // deposit, guarantee
pub const PAUSE_PAYOUTS: u8 = 4; // pay

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Config {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub pause: u8,
    pub _pad: [u8; 5],
    pub admin: [u8; 32],
    /// Posts reference values in the rollup.
    pub reporter: [u8; 32],
    /// Attests Seeker Genesis Tokens (the Worker's key).
    pub attester: [u8; 32],
    /// MagicBlock validator circles are delegated to. All zero = local
    /// mode: nothing is delegated and no MagicBlock call is made.
    pub validator: [u8; 32],
    pub usdc_mint: [u8; 32],
    /// A valueless mint for practice circles; all zero = none.
    pub practice_mint: [u8; 32],
    /// The other tokens a circle may accept; all zero = unused. Entry `i`
    /// is priced by `Ref` slot `UNIT_SLOTS + i`.
    pub alt_mints: [[u8; 32]; 2],
}

impl Config {
    pub fn rollup(&self) -> bool {
        self.validator != [0; 32]
    }
}

/// The program's fee payer for the one account no circle owns: it sponsors
/// the rent of the ephemeral `Ref` in the rollup, and keeps its nonce.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Sponsor {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
    /// `Ref` is at `["ref", ref_nonce]`; all zeros until `init_ref`.
    pub ref_nonce: Nonce,
}

/// A wallet's repayment record across circles: the seed of a credit history.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Record {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub _pad: [u8; 2],
    pub circles_done: u32,
    pub rounds_on_time: u32,
    pub rounds_late: u32,
    /// Rounds paid from the stake, a held payout or a guarantor.
    pub covered: u32,
    pub defaults: u32,
    pub wallet: [u8; 32],
    /// The attested Seeker Genesis Token mint; all zero = none.
    pub sgt_mint: [u8; 32],
}

pub const RECEIPT_MEMBER: u8 = 0;
pub const RECEIPT_GUARANTOR: u8 = 1;

/// What one wallet moved into and out of one circle's vaults. Mainnet only:
/// `deposit` raises `deposited`, `pay` raises `paid`.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Receipt {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    /// `RECEIPT_MEMBER` or `RECEIPT_GUARANTOR`.
    pub kind: u8,
    /// The member's seat, or the seat a guarantor stands behind.
    pub seat: u8,
    pub _pad: [u8; 4],
    pub circle: [u8; 32],
    pub wallet: [u8; 32],
    pub deposited: [u64; TOKENS],
    pub paid: [u64; TOKENS],
}

pub const STATUS_FORMING: u8 = 0;
pub const STATUS_DRAWN: u8 = 1;
pub const STATUS_ACTIVE: u8 = 2;
pub const STATUS_CLOSED: u8 = 3;
pub const STATUS_CANCELLED: u8 = 4;

/// Waiting for the next round to open.
pub const PHASE_SETTLED: u8 = 0;
pub const PHASE_OPEN: u8 = 1;
/// Every round is settled; `finish` closes the circle.
pub const PHASE_DONE: u8 = 2;

pub const MODE_AUCTION: u8 = 0;
pub const MODE_LOTTERY: u8 = 1;

/// Bids are plain values in a `Book` only the program can read.
pub const SEALING_TEE: u8 = 0;
/// Bids are hash commitments, revealed in the last quarter of the window.
pub const SEALING_COMMIT_REVEAL: u8 = 1;

/// `Circle.flags` bit: a practice circle, on the valueless practice mint.
pub const CIRCLE_PRACTICE: u8 = 4;
/// `Circle.flags` bit: closed by `finish` after it stalled, before its last
/// round (`round::unwind_circle`): no seat finished it.
pub const CIRCLE_UNWOUND: u8 = 8;

pub const SEAT_VACANT: u8 = 0;
pub const SEAT_ACTIVE: u8 = 1;
pub const SEAT_DEFAULTED: u8 = 2;

pub const TIER_NEW: u8 = 0;
pub const TIER_ESTABLISHED: u8 = 1;

/// `Seat.flags` bits.
pub const SEAT_RECORDED: u8 = 1;
/// Won by force: could not pay before winning.
pub const SEAT_FORCED: u8 = 2;
/// A withdrawal this round already had the circle pay for a commit;
/// cleared when the round settles.
pub const SEAT_WITHDREW: u8 = 4;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Seat {
    pub member: [u8; 32],
    pub guarantor: [u8; 32],
    /// Free balance, per token.
    pub bal: [u64; TOKENS],
    /// `receipt.deposited` as of the last credit (the stake included).
    pub credited: [u64; TOKENS],
    /// Total moved out of the circle's ledger; `pay` pays it on mainnet.
    pub withdrawn: [u64; TOKENS],
    /// The part of a won payout still held back.
    pub held: [u64; TOKENS],
    /// Moves from `held` to `bal` each round the winner pays on time.
    pub release: [u64; TOKENS],
    pub stake: u64,
    /// What a guarantor posted and no cover has used yet.
    pub guarantee: u64,
    /// Contributions and late fees paid so far, in atoms of token 0.
    pub paid_total: u64,
    /// The round this seat won; 0 = not yet.
    pub won: u8,
    /// The last round this seat's contribution is paid for.
    pub paid_round: u8,
    pub status: u8,
    pub tier: u8,
    pub on_time: u8,
    pub late: u8,
    pub covered: u8,
    pub flags: u8,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct Circle {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub status: u8,
    pub phase: u8,
    pub mode: u8,
    pub sealing: u8,
    /// Occupied seats.
    pub seats: u8,
    pub seats_max: u8,
    /// The current round, from 1. In phase `Settled` it has not opened yet.
    pub round: u8,
    /// Set at the draw: one round per seat.
    pub rounds: u8,
    pub last_winner: u8,
    pub flags: u8,
    pub vault_bumps: [u8; TOKENS],
    /// `Ref` slot of the unit contributions are denominated in.
    pub unit: u16,
    pub max_discount_bps: u16,
    pub late_bps: u16,
    /// Share of a payout held back from an established member.
    pub holdback_bps: u16,
    /// The same for a wallet with no finished circle.
    pub holdback_new_bps: u16,
    pub last_discount_bps: u16,
    /// Index into `Config.alt_mints`; `NO_ALT` = token 0 only.
    pub alt_index: u8,
    pub _pad: [u8; 5],
    /// Seat indices in drawn order; `NO_SEAT` past `rounds`.
    pub order: [u8; MAX_SEATS],
    pub organiser: [u8; 32],
    pub mint: [u8; 32],
    pub alt_mint: [u8; 32],
    pub id: u64,
    /// Contribution per round in millionths of the unit.
    pub contribution_units: u64,
    /// Stake each member posts at `join`, in atoms of token 0.
    pub stake: u64,
    /// Guarantees posted for seats that are still occupied.
    pub guaranteed: u64,
    pub period: i64,
    /// How long a round stays open for payments and bids.
    pub window: i64,
    /// Paying within this many seconds of the open is on time.
    pub on_time: i64,
    pub start_at: i64,
    pub round_open_at: i64,
    pub fill_deadline: i64,
    pub pot: [u64; TOKENS],
    /// Dividend remainders, added to the next pot.
    pub carry: [u64; TOKENS],
    /// The winning discount of each settled round.
    pub discounts: [u16; MAX_SEATS],
    /// The nonce `seal` made `Live` and the book of bids at (their last
    /// seed); all zeros until the circle is sealed.
    pub seal_nonce: Nonce,
    /// The nonce at the end of the crank's seed (`schedule`); all zeros
    /// until it is scheduled.
    pub crank_nonce: Nonce,
    pub _reserved: [u8; 8],
    pub seat: [Seat; MAX_SEATS],
}

impl Circle {
    pub fn practice(&self) -> bool {
        self.flags & CIRCLE_PRACTICE != 0
    }
    pub fn unwound(&self) -> bool {
        self.flags & CIRCLE_UNWOUND != 0
    }
    pub fn has_alt(&self) -> bool {
        self.alt_index != NO_ALT
    }
    /// The mint of token `k`, if the circle accepts it.
    pub fn mint_of(&self, k: usize) -> Option<&[u8; 32]> {
        match k {
            0 => Some(&self.mint),
            1 if self.has_alt() => Some(&self.alt_mint),
            _ => None,
        }
    }
    /// The seat `wallet` sits in.
    pub fn seat_of(&self, wallet: &[u8; 32]) -> Option<usize> {
        self.seat
            .iter()
            .position(|seat| seat.status != SEAT_VACANT && seat.member == *wallet)
    }
}

/// One bid. A valid bid has `at != 0` and a zero `commit`: plain bids are
/// stored that way, committed bids become so when revealed.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Entry {
    /// The discount in basis points (0 until revealed).
    pub value: u64,
    /// When the bid was placed; 0 = no bid.
    pub at: i64,
    pub commit: [u8; 32],
}

impl Entry {
    pub const EMPTY: Self = Self {
        value: 0,
        at: 0,
        commit: [0; 32],
    };
    pub fn valid(&self) -> bool {
        self.at != 0 && self.commit == [0; 32]
    }
}

/// The bids of the open round, indexed by seat.
///
/// On mainnet `["book", circle]` is made with the circle and never
/// delegated: bids go there in local mode, and after `close_circle` it
/// stays, empty, so the circle's address can never hold another circle.
/// In a rollup the bids go into `["bids", circle, seal_nonce]`, an
/// ephemeral account of this layout that `seal` creates. The Magic program refuses to commit an
/// ephemeral account ("local-only and cannot be committed to base chain",
/// local rollup, 11 Dec 2026), so no bid can reach mainnet, whatever the
/// rollup or this program commits. In a Tee circle it carries a permission
/// with no members, so only this program reads it.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Book {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub round: u8,
    pub count: u8,
    pub _pad: [u8; 4],
    pub circle: [u8; 32],
    pub _reserved: [u8; 16],
    pub entries: [Entry; MAX_SEATS],
}

pub const REF_SLOTS: usize = 16;
/// Slots `0..UNIT_SLOTS` price units; the rest price `Config.alt_mints`.
pub const UNIT_SLOTS: usize = 14;
/// `RefSlot.flags`: do not accept this token (frozen, or too thin to sell).
pub const REF_REFUSE: u8 = 1;

/// One reference value at 12 decimals. For a unit: USDC per unit. For a
/// token: atoms of token 0 per atom of that token.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct RefSlot {
    pub px: Slot,
    pub flags: u8,
    pub _pad: [u8; 31],
}

/// Reference values from CoinGecko. Rollup only: an ephemeral account can
/// never be committed to mainnet.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Ref {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
    pub slots: [RefSlot; REF_SLOTS],
}

/// The open round's contribution, derived from `Ref`. Rollup only, for the
/// same reason.
#[repr(C)]
#[derive(Clone, Copy)]
pub struct Live {
    pub disc: [u8; 8],
    pub version: u8,
    pub bump: u8,
    pub round: u8,
    pub _pad: [u8; 5],
    pub circle: [u8; 32],
    /// This round's contribution in atoms of token 0; 0 = no round open.
    pub due: u64,
    /// The other token's price when the round opened; 0 = not accepted.
    pub alt_px: u64,
}

unsafe impl Layout for Config {
    const DISC: [u8; 8] = *b"CHITCONF";
}
unsafe impl Layout for Sponsor {
    const DISC: [u8; 8] = *b"CHITSPON";
}
unsafe impl Layout for Record {
    const DISC: [u8; 8] = *b"CHITRECD";
}
unsafe impl Layout for Receipt {
    const DISC: [u8; 8] = *b"CHITRCPT";
}
unsafe impl Layout for Circle {
    const DISC: [u8; 8] = *b"CHITCIRC";
}
unsafe impl Layout for Book {
    const DISC: [u8; 8] = *b"CHITBOOK";
}
unsafe impl Layout for Ref {
    const DISC: [u8; 8] = *b"CHITREF_";
}
unsafe impl Layout for Live {
    const DISC: [u8; 8] = *b"CHITLIVE";
}

pub const CIRCLE_HEADER_LEN: usize = 368;

const _: () = {
    assert!(size_of::<Config>() == 272);
    assert!(size_of::<Sponsor>() == 24);
    assert!(size_of::<Record>() == 96);
    assert!(size_of::<Receipt>() == 112);
    assert!(size_of::<Seat>() == 176);
    assert!(core::mem::offset_of!(Circle, seat) == CIRCLE_HEADER_LEN);
    assert!(size_of::<Circle>() == 6_000);
    assert!(size_of::<Entry>() == 48);
    assert!(size_of::<Book>() == 1_600);
    assert!(size_of::<RefSlot>() == 64);
    assert!(size_of::<Ref>() == 1_040);
    assert!(size_of::<Live>() == 64);
    // Delegated accounts and accounts created by CPI stay under 10,240.
    assert!(size_of::<Circle>() <= 10_240);
};

pub fn load_config<'a>(
    view: &'a AccountView,
    program_id: &Address,
) -> Result<&'a Config, ProgramError> {
    load::<Config, 1>(view, &[CONFIG_SEED], program_id, false)
}

/// The circle for writing: owned by this program, so on mainnet before
/// `activate` and after the undelegation, and in the rollup in between.
#[allow(clippy::mut_from_ref)]
pub fn load_circle_mut<'a>(
    view: &'a AccountView,
    program_id: &Address,
) -> Result<&'a mut Circle, ProgramError> {
    let head = cast::<Circle>(bytes(view))?;
    let (organiser, id) = (head.organiser, head.id.to_le_bytes());
    load_mut::<Circle, 3>(view, &[CIRCLE_SEED, &organiser, &id], program_id)
}

/// The circle for reading. `delegated_ok` also accepts the mainnet copy of
/// a delegated circle: the last committed state.
pub fn load_circle<'a>(
    view: &'a AccountView,
    program_id: &Address,
    delegated_ok: bool,
) -> Result<&'a Circle, ProgramError> {
    let head = cast::<Circle>(bytes(view))?;
    let (organiser, id) = (head.organiser, head.id.to_le_bytes());
    load::<Circle, 3>(
        view,
        &[CIRCLE_SEED, &organiser, &id],
        program_id,
        delegated_ok,
    )
}

/// The mainnet book: made with the circle, emptied and kept by
/// `close_circle`.
#[allow(clippy::mut_from_ref)]
pub fn load_book_mut<'a>(
    view: &'a AccountView,
    circle: &Address,
    program_id: &Address,
) -> Result<&'a mut Book, ProgramError> {
    load_mut::<Book, 2>(view, &[BOOK_SEED, circle.as_ref()], program_id)
}

/// Where the open round's bids are: the ephemeral `["bids", circle, nonce]`
/// in a rollup, the mainnet book in local mode.
pub fn bids_seed(rollup: bool) -> &'static [u8] {
    if rollup {
        BIDS_SEED
    } else {
        BOOK_SEED
    }
}

/// The book of the open round's bids, for writing: `["bids", circle,
/// nonce]` in a rollup, `nonce` being the circle's `seal_nonce`, and the
/// mainnet book in local mode.
#[allow(clippy::mut_from_ref)]
pub fn load_bids_mut<'a>(
    view: &'a AccountView,
    circle: &Address,
    nonce: &Nonce,
    program_id: &Address,
    rollup: bool,
) -> Result<&'a mut Book, ProgramError> {
    if rollup {
        load_mut::<Book, 3>(view, &[BIDS_SEED, circle.as_ref(), nonce], program_id)
    } else {
        load_book_mut(view, circle, program_id)
    }
}

pub fn load_bids<'a>(
    view: &'a AccountView,
    circle: &Address,
    nonce: &Nonce,
    program_id: &Address,
    rollup: bool,
) -> Result<&'a Book, ProgramError> {
    if rollup {
        load::<Book, 3>(
            view,
            &[BIDS_SEED, circle.as_ref(), nonce],
            program_id,
            false,
        )
    } else {
        load::<Book, 2>(view, &[BOOK_SEED, circle.as_ref()], program_id, false)
    }
}

/// `Live` at `["live", circle, nonce]`, `nonce` being the circle's
/// `seal_nonce`.
pub fn load_live<'a>(
    view: &'a AccountView,
    circle: &Address,
    nonce: &Nonce,
    program_id: &Address,
) -> Result<&'a Live, ProgramError> {
    load::<Live, 3>(
        view,
        &[LIVE_SEED, circle.as_ref(), nonce],
        program_id,
        false,
    )
}

#[allow(clippy::mut_from_ref)]
pub fn load_live_mut<'a>(
    view: &'a AccountView,
    circle: &Address,
    nonce: &Nonce,
    program_id: &Address,
) -> Result<&'a mut Live, ProgramError> {
    load_mut::<Live, 3>(view, &[LIVE_SEED, circle.as_ref(), nonce], program_id)
}

/// The sponsor's `Ref` nonce; `sponsor` as the rollup shows it (delegated)
/// or, in local mode, as mainnet does.
pub fn ref_nonce(sponsor: &AccountView, program_id: &Address) -> Result<Nonce, ProgramError> {
    Ok(load::<Sponsor, 1>(sponsor, &[SPONSOR_SEED], program_id, false)?.ref_nonce)
}

/// `Ref`, at the nonce the sponsor keeps.
pub fn load_ref<'a>(
    view: &'a AccountView,
    sponsor: &AccountView,
    program_id: &Address,
) -> Result<&'a Ref, ProgramError> {
    let nonce = ref_nonce(sponsor, program_id)?;
    load::<Ref, 2>(view, &[REF_SEED, &nonce], program_id, false)
}

/// A receipt of `circle`, whatever its kind. The PDA binds it to the circle
/// and the wallet it names.
pub fn load_receipt<'a>(
    view: &'a AccountView,
    circle: &Address,
    program_id: &Address,
) -> Result<&'a Receipt, ProgramError> {
    let wallet = cast::<Receipt>(bytes(view))?.wallet;
    let receipt = load::<Receipt, 3>(
        view,
        &[RECEIPT_SEED, circle.as_ref(), &wallet],
        program_id,
        false,
    )?;
    if receipt.circle != circle.to_bytes() {
        return Err(KitError::InvalidAccount.into());
    }
    Ok(receipt)
}

#[allow(clippy::mut_from_ref)]
pub fn load_receipt_mut<'a>(
    view: &'a AccountView,
    circle: &Address,
    program_id: &Address,
) -> Result<&'a mut Receipt, ProgramError> {
    let wallet = cast::<Receipt>(bytes(view))?.wallet;
    let receipt =
        load_mut::<Receipt, 3>(view, &[RECEIPT_SEED, circle.as_ref(), &wallet], program_id)?;
    if receipt.circle != circle.to_bytes() {
        return Err(KitError::InvalidAccount.into());
    }
    Ok(receipt)
}

/// The vault of token `k`: `["vault", circle, mint]`, with the bump stored
/// at `create_circle`.
pub fn vault_address(
    circle: &Circle,
    circle_address: &Address,
    k: usize,
    program_id: &Address,
) -> Result<Address, ProgramError> {
    let mint = circle
        .mint_of(k)
        .ok_or(crate::error::Error::InvalidAmount)?;
    Ok(Address::derive_address(
        &[VAULT_SEED, circle_address.as_ref(), mint],
        Some(circle.vault_bumps[k]),
        program_id,
    ))
}

#[cfg(test)]
pub fn zeroed<T: Layout>() -> std::boxed::Box<T> {
    std::boxed::Box::new(unsafe { core::mem::zeroed() })
}
