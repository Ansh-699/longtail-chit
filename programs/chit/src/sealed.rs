//! Sealed bids: the `Book`, and the two ways its entries stay secret.
//!
//! * **Tee**: bids are plain numbers in a `Book` that carries a private
//!   permission with no members, so no wallet can read it through the
//!   private rollup and only this program's instructions touch it. Unproven
//!   until it has run against the real private rollup.
//! * **CommitReveal**: a bid is `sha256(discount_bps u16 LE || salt [32] ||
//!   seat u8)`. Bids are placed in the first three quarters of the window
//!   and revealed in the last; a bid that is not revealed does not count.
//!   Works on any rollup and in local mode. Revealed bids are public.
//!
//! Settlement empties the book either way. In a rollup the book is an
//! ephemeral account (`["bids", circle, nonce]`, made by `seal`), which the Magic
//! program refuses to commit, so a bid never reaches mainnet; in local mode
//! it is the mainnet book (`state::Book`).

use pinocchio::{cpi::Signer, error::ProgramError, AccountView, Address, ProgramResult};
use rollup_kit::{
    account::{bytes, bytes_mut, create_pda, init_header, now, Layout},
    magicblock,
    per::acl,
    seeds, session, Error as KitError, Reader,
};

use crate::{
    error::Error,
    round::{closes_at, reveals_at},
    session::ACTION_BID,
    state::*,
};

/// SHA-256 of the concatenated parts: a syscall on chain, the `sha2` crate
/// on the host.
pub fn hash(parts: &[&[u8]]) -> [u8; 32] {
    #[cfg(target_os = "solana")]
    {
        let mut out = [0u8; 32];
        // SAFETY: `parts` is a slice of byte slices, which is what the
        // syscall reads, and it always writes all 32 bytes of `out`.
        unsafe {
            pinocchio::syscalls::sol_sha256(
                parts as *const _ as *const u8,
                parts.len() as u64,
                out.as_mut_ptr(),
            );
        }
        out
    }
    #[cfg(not(target_os = "solana"))]
    {
        use sha2::Digest;
        let mut hasher = sha2::Sha256::new();
        for part in parts {
            hasher.update(part);
        }
        hasher.finalize().into()
    }
}

/// What a bidder commits to. The seat is part of it, so a copied
/// commitment cannot be revealed from another seat.
pub fn commitment(discount_bps: u16, salt: &[u8; 32], seat: u8) -> [u8; 32] {
    hash(&[&discount_bps.to_le_bytes(), salt, &[seat]])
}

/// Empties the book for `round`.
pub fn clear(book: &mut Book, round: u8) {
    book.round = round;
    book.count = 0;
    book.entries.fill(Entry::EMPTY);
}

/// Where the private rollup keeps the permission of `account`.
pub fn permission_address(account: &Address) -> Address {
    acl::permission_pda_from_permissioned_account(account)
}

/// True when `permission` is the private permission of `book`: the
/// permission program's account at the book's permission address, laid out
/// as the official SDK has it (`discriminator u8, bump u8, account [32],
/// private u8, members`).
fn is_sealed(permission: &AccountView, book: &Address) -> bool {
    let data = bytes(permission);
    permission.owned_by(&acl::PERMISSION_PROGRAM_ID)
        && data.len() >= 35
        && data[2..34] == *book.as_ref()
        && data[34] == 1
        && *permission.address() == permission_address(book)
}

/// 15 `seal` (rollup; anyone): `[payer (s,w), config, circle (w), book
/// (w), live (w), system_program, magic_vault (w), magic_program,
/// permission, permission_program]`, then, once the circle has been
/// sealed, `[book, live, permission]` at its current nonce (read-only).
/// Data `nonce [8]`: random, not all zeros. `permission` is writable in a
/// Tee circle only: MagicBlock's rollup refuses a transaction that lists a
/// non-delegated account writable and leaves it unchanged
/// (`InvalidWritableAccount`, local rollup, 10 Dec 2026), which a commit
/// and reveal circle would.
///
/// Makes, in this one transaction, `Live` at `["live", circle, nonce]` and
/// the book of bids at `["bids", circle, nonce]`, both ephemeral and paid
/// by the circle, and in a Tee circle the book's private permission with
/// no members, the book signing for itself; then writes the nonce into the
/// circle. Nobody can know those addresses before this lands, so nobody
/// can fund them first and stop the rollup from creating there (they could
/// at the fixed `["bids", circle]` and `["live", circle]`: local rollup, 11
/// Dec 2026). An address someone did fund is refused (`AddressTaken`):
/// send again with a fresh nonce.
///
/// It runs again only while the accounts at the circle's nonce are not all
/// there (a rollup restart dropped them, or the permission was never
/// made): everything is then made again at the fresh nonce, the open round
/// takes new bids, and its `Live` makes `tick` open it again. In local mode
/// `Live` is an ordinary account at the same address paid by `payer`, the
/// book is the mainnet one, there is no permission, and it runs once.
pub fn seal(program_id: &Address, accounts: &[AccountView], data: &mut Reader) -> ProgramResult {
    let [payer, config, circle_view, book_view, live, _system, magic_vault, magic_program, permission, permission_program, sealed @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let nonce = magicblock::read_nonce(data)?;
    data.end()?;
    let config = load_config(config, program_id)?;
    let circle = load_circle_mut(circle_view, program_id)?;
    if circle.status != STATUS_ACTIVE {
        return Err(Error::NotActive.into());
    }
    let address = circle_view.address();
    let (live_address, live_bump) =
        Address::find_program_address(&[LIVE_SEED, address.as_ref(), &nonce], program_id);
    if *live.address() != live_address {
        return Err(KitError::InvalidAccount.into());
    }
    let lb = [live_bump];
    let live_seeds = seeds!(LIVE_SEED, address.as_ref(), &nonce, &lb);
    let live_signer = Signer::from(&live_seeds);

    if !config.rollup() {
        if circle.seal_nonce != [0; 8] {
            return Err(KitError::AlreadyInitialized.into());
        }
        load_bids(book_view, address, &nonce, program_id, false)?;
        if !payer.is_signer() {
            return Err(ProgramError::MissingRequiredSignature);
        }
        create_pda(payer, live, Live::LEN, program_id, &[live_signer])?;
        init_header::<Live>(bytes_mut(live), live_bump)?.circle = address.to_bytes();
        circle.seal_nonce = nonce;
        return Ok(());
    }

    if circle.seal_nonce != [0; 8] {
        if all_there(program_id, circle, address, sealed)? {
            return Err(KitError::AlreadyInitialized.into());
        }
        // A crank the circle has runs `tick` over the accounts at the old
        // nonce and can only fail now: forget it, so `schedule` can make
        // one over the new accounts.
        circle.crank_nonce = [0; 8];
    }
    let (book_address, book_bump) =
        Address::find_program_address(&[BIDS_SEED, address.as_ref(), &nonce], program_id);
    if *book_view.address() != book_address {
        return Err(KitError::InvalidAccount.into());
    }
    let bb = [book_bump];
    let book_seeds = seeds!(BIDS_SEED, address.as_ref(), &nonce, &bb);
    let (id, cb) = (circle.id.to_le_bytes(), [circle.bump]);
    let circle_seeds = seeds!(CIRCLE_SEED, &circle.organiser, &id, &cb);
    magicblock::create_ephemeral(
        circle_view,
        live,
        magic_vault,
        magic_program,
        Live::LEN as u32,
        &[Signer::from(&circle_seeds), live_signer],
    )?;
    init_header::<Live>(bytes_mut(live), live_bump)?.circle = address.to_bytes();
    magicblock::create_ephemeral(
        circle_view,
        book_view,
        magic_vault,
        magic_program,
        Book::LEN as u32,
        &[Signer::from(&circle_seeds), Signer::from(&book_seeds)],
    )?;
    let book = init_header::<Book>(bytes_mut(book_view), book_bump)?;
    book.circle = address.to_bytes();
    // Made again in an open round: that round takes new bids.
    book.round = circle.round;
    if circle.sealing == SEALING_TEE {
        if *permission.address() != permission_address(book_view.address()) {
            return Err(KitError::InvalidAccount.into());
        }
        // Sealed in the transaction that makes the book: its address, and
        // so the permission's, is public only once this has landed.
        acl::seal(
            book_view,
            permission,
            circle_view,
            magic_vault,
            magic_program,
            permission_program,
            &[Signer::from(&book_seeds), Signer::from(&circle_seeds)],
        )?;
    }
    circle.seal_nonce = nonce;
    Ok(())
}

/// True when everything `seal` made at the circle's nonce is still there.
/// `sealed` is `[book, live, permission]` at that nonce, each checked, so a
/// wrong account cannot pass for a missing one and have the open round's
/// bids thrown away.
fn all_there(
    program_id: &Address,
    circle: &Circle,
    address: &Address,
    sealed: &[AccountView],
) -> Result<bool, ProgramError> {
    let [book, live, permission, ..] = sealed else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let nonce = &circle.seal_nonce;
    let book_address =
        Address::find_program_address(&[BIDS_SEED, address.as_ref(), nonce], program_id).0;
    let live_address =
        Address::find_program_address(&[LIVE_SEED, address.as_ref(), nonce], program_id).0;
    if *book.address() != book_address
        || *live.address() != live_address
        || *permission.address() != permission_address(&book_address)
    {
        return Err(KitError::InvalidAccount.into());
    }
    Ok(book.owned_by(program_id)
        && live.owned_by(program_id)
        && (circle.sealing != SEALING_TEE || is_sealed(permission, &book_address)))
}

/// The seat a bid is for, after checking who signs and that the seat may
/// bid in the open round.
fn bidder(
    program_id: &Address,
    signer: &AccountView,
    circle: &Circle,
    seat: u8,
    session_view: &AccountView,
) -> Result<(), ProgramError> {
    let state = circle
        .seat
        .get(seat as usize)
        .filter(|state| state.status == SEAT_ACTIVE)
        .ok_or(Error::NotEligible)?;
    session::authorize(
        program_id,
        signer,
        &state.member,
        Some(session_view),
        ACTION_BID,
    )?;
    if circle.status != STATUS_ACTIVE || circle.phase != PHASE_OPEN {
        return Err(Error::RoundNotOpen.into());
    }
    if circle.mode != MODE_AUCTION {
        return Err(Error::NotEligible.into());
    }
    if state.won != 0 {
        return Err(Error::AlreadyWon.into());
    }
    if state.paid_round != circle.round {
        return Err(Error::DueNotPaid.into());
    }
    Ok(())
}

/// 18 `place_bid` (rollup; the member or a session with `ACTION_BID`):
/// `[signer (s), circle, book (w), session, config]`, then `permission` in
/// Tee mode in a rollup. `book` is where the bids go ([`bids_seed`]). Data
/// `seat u8`, then `discount_bps u16` in Tee mode or `commit [32]` in
/// commit and reveal mode. `session` is any account when the member signs.
///
/// Writes only the book. A new bid replaces the seat's earlier one and
/// takes its place in time.
pub fn place_bid(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [signer, circle_view, book_view, session_view, config, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let seat = data.u8()?;
    let circle = load_circle(circle_view, program_id, false)?;
    bidder(program_id, signer, circle, seat, session_view)?;
    let rollup = load_config(config, program_id)?.rollup();
    let book = load_bids_mut(
        book_view,
        circle_view.address(),
        &circle.seal_nonce,
        program_id,
        rollup,
    )?;
    let now = now()?;
    if book.round != circle.round {
        return Err(Error::RoundNotOpen.into());
    }
    let entry = if circle.sealing == SEALING_COMMIT_REVEAL {
        let commit = data.array::<32>()?;
        if now >= reveals_at(circle) {
            return Err(Error::RoundNotOpen.into());
        }
        if commit == [0; 32] {
            return Err(Error::InvalidInstruction.into());
        }
        Entry {
            value: 0,
            at: now,
            commit,
        }
    } else {
        let discount_bps = data.u16()?;
        if now >= closes_at(circle) {
            return Err(Error::RoundNotOpen.into());
        }
        if discount_bps > circle.max_discount_bps {
            return Err(Error::BidTooHigh.into());
        }
        // In a rollup a plain bid is only written into a sealed book.
        if rollup {
            let permission = rest.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
            if !is_sealed(permission, book_view.address()) {
                return Err(Error::NotSealed.into());
            }
        }
        Entry {
            value: u64::from(discount_bps),
            at: now,
            commit: [0; 32],
        }
    };
    data.end()?;
    let slot = &mut book.entries[seat as usize];
    if slot.at == 0 {
        book.count += 1;
    }
    *slot = entry;
    Ok(())
}

/// 19 `reveal_bid` (rollup; the member or a session with `ACTION_BID`;
/// commit and reveal mode only): `[signer (s), circle, book (w), session,
/// config]`, data `seat u8, discount_bps u16, salt [32]`. In the last
/// quarter of the window.
pub fn reveal_bid(
    program_id: &Address,
    accounts: &[AccountView],
    data: &mut Reader,
) -> ProgramResult {
    let [signer, circle_view, book_view, session_view, config, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let seat = data.u8()?;
    let discount_bps = data.u16()?;
    let salt = data.array::<32>()?;
    data.end()?;
    let circle = load_circle(circle_view, program_id, false)?;
    if circle.sealing != SEALING_COMMIT_REVEAL {
        return Err(Error::InvalidInstruction.into());
    }
    bidder(program_id, signer, circle, seat, session_view)?;
    let rollup = load_config(config, program_id)?.rollup();
    let book = load_bids_mut(
        book_view,
        circle_view.address(),
        &circle.seal_nonce,
        program_id,
        rollup,
    )?;
    let now = now()?;
    if book.round != circle.round || now >= closes_at(circle) {
        return Err(Error::RoundNotOpen.into());
    }
    if now < reveals_at(circle) {
        return Err(Error::TooEarly.into());
    }
    let entry = &mut book.entries[seat as usize];
    if entry.at == 0 || entry.commit == [0; 32] {
        // No bid, or one already revealed.
        return Err(Error::NotEligible.into());
    }
    if commitment(discount_bps, &salt, seat) != entry.commit {
        return Err(Error::RevealMismatch.into());
    }
    if discount_bps > circle.max_discount_bps {
        return Err(Error::BidTooHigh.into());
    }
    entry.value = u64::from(discount_bps);
    entry.commit = [0; 32];
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_the_standard_vectors() {
        let hex = |bytes: [u8; 32]| -> std::string::String {
            bytes.iter().map(|b| std::format!("{b:02x}")).collect()
        };
        assert_eq!(
            hex(hash(&[])),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            hex(hash(&[b"a", b"bc"])),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn a_commitment_binds_the_discount_the_salt_and_the_seat() {
        let salt = [7u8; 32];
        let commit = commitment(1_250, &salt, 3);
        assert_eq!(commit, hash(&[&[0xE2, 0x04], &salt, &[3]]));
        assert_ne!(commit, commitment(1_251, &salt, 3));
        assert_ne!(commit, commitment(1_250, &[8; 32], 3));
        assert_ne!(commit, commitment(1_250, &salt, 4));
    }

    #[test]
    fn clearing_leaves_no_bid_behind() {
        let mut book = zeroed::<Book>();
        book.entries[5] = Entry {
            value: 900,
            at: 10,
            commit: [1; 32],
        };
        book.count = 1;
        clear(&mut book, 4);
        assert_eq!((book.round, book.count), (4, 0));
        assert!(book
            .entries
            .iter()
            .all(|entry| entry.value == 0 && entry.at == 0 && entry.commit == [0; 32]));
    }
}
