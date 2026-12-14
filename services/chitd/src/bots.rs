//! Table bots: keys that fill a hosted table so one person can play a
//! whole circle. They join only circles on the table's terms
//! (`host::is_table`), which use the test mint and have no value, and only
//! once a person holds a seat. `bot_move` is the pure decision; the
//! scheduler loop sends what it returns.

use chit::{
    custody::owed,
    round::{closes_at, reveals_at},
    state::*,
};
use feed_kit::solana::{Keypair, Pubkey};

use crate::host::is_table;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BotMove {
    Join,
    /// Enough of the test mint for every round.
    Deposit {
        amount: u64,
    },
    /// Tee circles: a plain discount.
    Bid {
        seat: u8,
        discount_bps: u16,
    },
    /// Commit and reveal circles.
    Commit {
        seat: u8,
        discount_bps: u16,
        salt: [u8; 32],
    },
    Reveal {
        seat: u8,
        discount_bps: u16,
        salt: [u8; 32],
    },
    /// The circle is over and the bot was paid: its receipt's rent comes
    /// back.
    CloseReceipt,
}

/// A private, repeatable draw. The same bot can recover its discount and
/// salt after a restart without a database of bids. Scope it to one book
/// and round, including when a rollup replaces the book mid-round.
pub fn draw(bot: &Keypair, address: &Pubkey, circle: &Circle) -> [u8; 32] {
    let mut message = b"chit/practice/v1".to_vec();
    message.extend_from_slice(address);
    message.extend_from_slice(&circle.seal_nonce);
    message.push(circle.round);
    bot.sign_message(&message)[..32].try_into().unwrap()
}

/// A bot's one payment at join covers all rounds with a margin.
pub const DEPOSIT: u64 = 100_000_000;

/// The seats held by wallets that are not bots.
pub fn humans(circle: &Circle, bots: &[Pubkey]) -> usize {
    circle
        .seat
        .iter()
        .filter(|seat| seat.status != SEAT_VACANT && !bots.contains(&seat.member))
        .count()
}

/// What one bot sees of a circle.
#[derive(Clone, Copy)]
pub struct Seen<'a> {
    /// The circle where it runs: the rollup's while it is delegated.
    pub circle: &'a Circle,
    /// The delegation program holds the circle on Solana.
    pub delegated: bool,
    /// [`humans`].
    pub humans: usize,
    /// The bot's entry in the open round's book.
    pub entry: Option<&'a Entry>,
    /// The bot's receipt on Solana.
    pub receipt: Option<&'a Receipt>,
}

pub fn bot_move(seen: &Seen, wallet: &Pubkey, now: i64, salt: [u8; 32]) -> Option<BotMove> {
    let circle = seen.circle;
    if !is_table(circle) {
        return None;
    }
    if circle.status > STATUS_ACTIVE {
        // Closed or cancelled, back on Solana, and paid everything the
        // program would pay: `close_receipt` is refused before that.
        let receipt = seen.receipt?;
        let paid = (0..TOKENS).all(|k| owed(circle, receipt, k) <= receipt.paid[k]);
        return (!seen.delegated && paid).then_some(BotMove::CloseReceipt);
    }
    let Some(index) = circle.seat_of(wallet) else {
        // A table nobody sat down at is left alone: bots joining it would
        // start and play a circle for no one.
        let open = circle.status == STATUS_FORMING
            && circle.seats < circle.seats_max
            && now <= circle.fill_deadline
            && seen.humans >= 1;
        return open.then_some(BotMove::Join);
    };
    let seat = &circle.seat[index];
    let target = DEPOSIT + circle.stake;
    let deposited = seen.receipt.map_or(0, |receipt| receipt.deposited[0]);
    if deposited < target {
        return Some(BotMove::Deposit {
            amount: target - deposited,
        });
    }
    let may_bid = circle.status == STATUS_ACTIVE
        && circle.phase == PHASE_OPEN
        && circle.mode == MODE_AUCTION
        && seat.status == SEAT_ACTIVE
        && seat.won == 0
        && seat.paid_round == circle.round
        && now < closes_at(circle);
    if !may_bid {
        return None;
    }
    let seat_index = index as u8;
    let roll = u64::from_le_bytes(salt[..8].try_into().unwrap());
    let discount_bps = pick(circle, roll)?;
    if circle.sealing == SEALING_COMMIT_REVEAL {
        let entry = seen.entry?;
        if now < reveals_at(circle) {
            return (entry.at == 0).then_some(BotMove::Commit {
                seat: seat_index,
                discount_bps,
                salt,
            });
        }
        let expected = chit::sealed::commitment(discount_bps, &salt, seat_index);
        return (entry.at != 0 && entry.commit == expected).then_some(BotMove::Reveal {
            seat: seat_index,
            discount_bps,
            salt,
        });
    }
    if seen.entry.is_some_and(|entry| entry.at != 0) {
        return None;
    }
    Some(BotMove::Bid {
        seat: seat_index,
        discount_bps,
    })
}

/// Two rolls in three bid, somewhere up to the circle's maximum discount.
fn pick(circle: &Circle, roll: u64) -> Option<u16> {
    (!roll.is_multiple_of(3))
        .then(|| ((roll / 3) % (u64::from(circle.max_discount_bps) + 1)) as u16)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::TABLE;

    const PERSON: Pubkey = [1; 32];
    const BOT: Pubkey = [7; 32];
    const OTHER_BOT: Pubkey = [8; 32];
    const BOTS: [Pubkey; 2] = [BOT, OTHER_BOT];

    /// A hosted table, forming and empty.
    fn table(sealing: u8) -> Box<Circle> {
        // SAFETY: the program's account structs are plain integers.
        let mut circle: Box<Circle> = unsafe { Box::new(core::mem::zeroed()) };
        circle.flags = CIRCLE_PRACTICE;
        circle.status = STATUS_FORMING;
        circle.sealing = sealing;
        circle.seats_max = TABLE.seats_max;
        circle.contribution_units = TABLE.contribution_units;
        circle.stake = TABLE.stake;
        circle.period = TABLE.period;
        circle.window = TABLE.window;
        circle.alt_index = NO_ALT;
        circle.fill_deadline = 60;
        circle.max_discount_bps = 3_000;
        circle
    }

    fn sit(circle: &mut Circle, index: usize, member: Pubkey) {
        circle.seat[index].status = SEAT_ACTIVE;
        circle.seat[index].member = member;
        circle.seats += 1;
    }

    /// The table with a person in seat 0.
    fn joined(sealing: u8) -> Box<Circle> {
        let mut circle = table(sealing);
        sit(&mut circle, 0, PERSON);
        circle
    }

    /// Round 1 open since 1,000, the bot in seat 1 and paid for it.
    fn seated(sealing: u8) -> Box<Circle> {
        let mut circle = joined(sealing);
        sit(&mut circle, 1, BOT);
        sit(&mut circle, 2, OTHER_BOT);
        circle.status = STATUS_ACTIVE;
        circle.phase = PHASE_OPEN;
        circle.round = 1;
        circle.round_open_at = 1_000;
        circle.seat[1].paid_round = 1;
        circle
    }

    const FUNDED: u64 = DEPOSIT + 5_000_000;

    fn receipt(deposited: u64) -> Receipt {
        // SAFETY: the program's account structs are plain integers.
        let mut receipt: Receipt = unsafe { core::mem::zeroed() };
        receipt.kind = RECEIPT_MEMBER;
        receipt.seat = 1;
        receipt.wallet = BOT;
        receipt.deposited[0] = deposited;
        receipt
    }

    /// The bot's move in `circle` on Solana, with its receipt.
    fn play(
        circle: &Circle,
        entry: Option<&Entry>,
        receipt: Option<&Receipt>,
        now: i64,
        salt: [u8; 32],
    ) -> Option<BotMove> {
        let seen = Seen {
            circle,
            delegated: false,
            humans: humans(circle, &BOTS),
            entry,
            receipt,
        };
        bot_move(&seen, &BOT, now, salt)
    }

    fn salt(roll: u64) -> [u8; 32] {
        let mut bytes = [0; 32];
        bytes[..8].copy_from_slice(&roll.to_le_bytes());
        bytes
    }

    #[test]
    fn bots_ignore_an_empty_table_and_join_after_one_person() {
        // Nobody there: the table is left alone, however long it waits.
        let empty = table(SEALING_COMMIT_REVEAL);
        assert_eq!(humans(&empty, &BOTS), 0);
        assert_eq!(play(&empty, None, None, 0, salt(1)), None);
        // The other bot alone is not a person.
        let mut bots_only = table(SEALING_COMMIT_REVEAL);
        sit(&mut bots_only, 0, OTHER_BOT);
        assert_eq!(humans(&bots_only, &BOTS), 0);
        assert_eq!(play(&bots_only, None, None, 0, salt(1)), None);
        // One person: join. With the other bot seated too: still join.
        let mut circle = joined(SEALING_COMMIT_REVEAL);
        assert_eq!(humans(&circle, &BOTS), 1);
        assert_eq!(play(&circle, None, None, 0, salt(1)), Some(BotMove::Join));
        sit(&mut circle, 1, OTHER_BOT);
        assert_eq!(humans(&circle, &BOTS), 1);
        assert_eq!(play(&circle, None, None, 0, salt(1)), Some(BotMove::Join));
        // Full, or past its deadline: no.
        sit(&mut circle, 2, [9; 32]);
        assert_eq!(play(&circle, None, None, 0, salt(1)), None);
        let circle = joined(SEALING_COMMIT_REVEAL);
        assert_eq!(play(&circle, None, None, 61, salt(1)), None);
    }

    #[test]
    fn a_bot_joins_and_funds_tables_only() {
        let mut real = joined(SEALING_TEE);
        real.flags = 0;
        assert_eq!(play(&real, None, None, 0, salt(1)), None);
        let mut expensive = joined(SEALING_TEE);
        expensive.stake = u64::MAX;
        assert_eq!(play(&expensive, None, None, 1, salt(1)), None);
        // The old five-seat, one-minute practice circle is not a table.
        let mut old = joined(SEALING_TEE);
        (old.seats_max, old.period, old.window) = (5, 60, 40);
        assert_eq!(play(&old, None, None, 0, salt(1)), None);

        // Seated with only its stake in: tops up to every round's worth.
        let mut circle = joined(SEALING_TEE);
        sit(&mut circle, 1, BOT);
        assert_eq!(
            play(&circle, None, Some(&receipt(5_000_000)), 0, salt(1)),
            Some(BotMove::Deposit { amount: DEPOSIT })
        );
        assert_eq!(
            play(&circle, None, Some(&receipt(FUNDED)), 0, salt(1)),
            None
        );
    }

    #[test]
    fn a_bot_closes_its_receipt_once_paid() {
        let mut circle = seated(SEALING_COMMIT_REVEAL);
        let mut receipt = receipt(FUNDED);
        // Running: the receipt stays.
        assert_ne!(
            play(&circle, None, Some(&receipt), 1_200, salt(3)),
            Some(BotMove::CloseReceipt)
        );
        // Closed, and the bot is owed what it took out: not before `pay`.
        circle.status = STATUS_CLOSED;
        circle.phase = PHASE_DONE;
        circle.seat[1].credited[0] = FUNDED;
        circle.seat[1].withdrawn[0] = 90_000_000;
        assert_eq!(play(&circle, None, Some(&receipt), 2_000, salt(3)), None);
        receipt.paid[0] = 89_999_999;
        assert_eq!(play(&circle, None, Some(&receipt), 2_000, salt(3)), None);
        // Paid in full: the rent comes back.
        receipt.paid[0] = 90_000_000;
        let close = Some(BotMove::CloseReceipt);
        assert_eq!(play(&circle, None, Some(&receipt), 2_000, salt(3)), close);
        // Not while the delegation program still holds the circle.
        let seen = Seen {
            circle: &circle,
            delegated: true,
            humans: 1,
            entry: None,
            receipt: Some(&receipt),
        };
        assert_eq!(bot_move(&seen, &BOT, 2_000, salt(3)), None);
        // Closed already: nothing left to do.
        assert_eq!(play(&circle, None, None, 2_000, salt(3)), None);
        // Cancelled: everything deposited is owed back first.
        circle.status = STATUS_CANCELLED;
        assert_eq!(play(&circle, None, Some(&receipt), 2_000, salt(3)), None);
        receipt.paid[0] = FUNDED;
        assert_eq!(play(&circle, None, Some(&receipt), 2_000, salt(3)), close);
        // Another bot's circle on other terms is none of its business.
        circle.stake += 1;
        assert_eq!(play(&circle, None, Some(&receipt), 2_000, salt(3)), None);
    }

    #[test]
    fn a_bot_bids_once_in_a_sealed_round() {
        let circle = seated(SEALING_TEE);
        let funded = receipt(FUNDED);
        let play = |circle: &Circle, entry: Option<&Entry>, now: i64, roll: u64| {
            play(circle, entry, Some(&funded), now, salt(roll))
        };
        // Roll 4: bids (4 % 3 != 0) one basis point (4 / 3).
        assert_eq!(
            play(&circle, None, 1_010, 4),
            Some(BotMove::Bid {
                seat: 1,
                discount_bps: 1
            })
        );
        // Roll 3 sits the round out.
        assert_eq!(play(&circle, None, 1_010, 3), None);
        // Never above the circle's maximum.
        for roll in 0..5_000u64 {
            if let Some(BotMove::Bid { discount_bps, .. }) =
                play(&circle, None, 1_010, roll * 7_919)
            {
                assert!(discount_bps <= 3_000);
            }
        }
        // Already in the book, the window over, not paid, or already won.
        let placed = Entry {
            value: 1,
            at: 1_005,
            commit: [0; 32],
        };
        assert_eq!(play(&circle, Some(&placed), 1_010, 4), None);
        assert_eq!(play(&circle, None, 1_120, 4), None);
        let mut unpaid = seated(SEALING_TEE);
        unpaid.seat[1].paid_round = 0;
        assert_eq!(play(&unpaid, None, 1_010, 4), None);
        let mut won = seated(SEALING_TEE);
        won.seat[1].won = 1;
        assert_eq!(play(&won, None, 1_010, 4), None);
        let mut lottery = seated(SEALING_TEE);
        lottery.mode = MODE_LOTTERY;
        assert_eq!(play(&lottery, None, 1_010, 4), None);
    }

    #[test]
    fn a_restarted_bot_reveals_only_its_own_live_commitment() {
        let mut circle = seated(SEALING_COMMIT_REVEAL);
        let address = [8; 32];
        let key = Keypair::from_seed(&BOT);
        let random = draw(&key, &address, &circle);
        let funded = receipt(FUNDED);
        let play = |circle: &Circle, entry: &Entry, now: i64, salt: [u8; 32]| {
            play(circle, Some(entry), Some(&funded), now, salt)
        };
        let mut entry = Entry::EMPTY;
        let Some(BotMove::Commit {
            seat,
            discount_bps,
            salt,
        }) = play(&circle, &entry, 1_010, random)
        else {
            panic!("expected a commitment")
        };
        assert_ne!(salt, [0; 32]);
        // The table's window is 120 s: reveals start 30 s before it ends.
        assert_eq!(play(&circle, &entry, 1_090, random), None);
        entry.at = 1_010;
        entry.commit = chit::sealed::commitment(discount_bps, &salt, seat);
        let recovered = draw(&Keypair::from_seed(&BOT), &address, &circle);
        assert_eq!(play(&circle, &entry, 1_089, recovered), None);
        assert_eq!(
            play(&circle, &entry, 1_090, recovered),
            Some(BotMove::Reveal {
                seat,
                discount_bps,
                salt
            })
        );
        entry.commit = [0; 32];
        assert_eq!(play(&circle, &entry, 1_091, recovered), None);
        circle.round += 1;
        assert_ne!(draw(&key, &address, &circle), recovered);
    }
}
