//! Practice bots: keys that fill a practice circle so one person can try a
//! whole circle alone. They only ever join circles on the practice mint,
//! which has no value. `bot_move` is the pure decision; the scheduler loop
//! sends what it returns.

use chit::{
    round::{closes_at, reveals_at},
    state::*,
};
use feed_kit::solana::{Keypair, Pubkey};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BotMove {
    Join,
    /// Enough of the practice mint for every round.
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

/// Practice bots pay only the fixed terms offered in the app, never an
/// arbitrary stake or deposit chosen by a circle's organiser.
pub fn practice_terms(circle: &Circle) -> bool {
    circle.practice()
        && circle.unit == 0
        && circle.seats_max == 5
        && circle.contribution_units == 10_000_000
        && circle.stake == 5_000_000
        && circle.period == 60
        && circle.window == 40
        && circle.mode == MODE_AUCTION
        && circle.alt_index == NO_ALT
}

/// A bot's one payment at join covers all rounds with a margin.
pub const DEPOSIT: u64 = 100_000_000;

pub fn bot_move(
    circle: &Circle,
    book_entry: Option<&Entry>,
    wallet: &Pubkey,
    deposited: u64,
    now: i64,
    salt: [u8; 32],
) -> Option<BotMove> {
    if !practice_terms(circle) {
        return None;
    }
    let Some(index) = circle.seat_of(wallet) else {
        let open = circle.status == STATUS_FORMING
            && circle.seats < circle.seats_max
            && now <= circle.fill_deadline;
        return open.then_some(BotMove::Join);
    };
    let seat = &circle.seat[index];
    let target = DEPOSIT + circle.stake;
    if circle.status <= STATUS_ACTIVE && deposited < target {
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
        let entry = book_entry?;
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
    if book_entry.is_some_and(|entry| entry.at != 0) {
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

    const BOT: Pubkey = [7; 32];

    fn practice(sealing: u8) -> Box<Circle> {
        // SAFETY: the program's account structs are plain integers.
        let mut circle: Box<Circle> = unsafe { Box::new(core::mem::zeroed()) };
        circle.flags = CIRCLE_PRACTICE;
        circle.status = STATUS_FORMING;
        circle.sealing = sealing;
        circle.seats_max = 5;
        circle.seats = 1;
        circle.contribution_units = 10_000_000;
        circle.stake = 5_000_000;
        circle.period = 60;
        circle.alt_index = NO_ALT;
        circle.fill_deadline = 60;
        circle.max_discount_bps = 3_000;
        circle.window = 40;
        circle.seat[0].status = SEAT_ACTIVE;
        circle.seat[0].member = [1; 32];
        circle
    }

    fn seated(sealing: u8) -> Box<Circle> {
        let mut circle = practice(sealing);
        circle.seats = 2;
        circle.seat[1].status = SEAT_ACTIVE;
        circle.seat[1].member = BOT;
        circle.status = STATUS_ACTIVE;
        circle.phase = PHASE_OPEN;
        circle.round = 1;
        circle.round_open_at = 1_000;
        circle.seat[1].paid_round = 1;
        circle
    }

    const FUNDED: u64 = DEPOSIT + 5_000_000;

    fn salt(roll: u64) -> [u8; 32] {
        let mut bytes = [0; 32];
        bytes[..8].copy_from_slice(&roll.to_le_bytes());
        bytes
    }

    #[test]
    fn a_bot_joins_and_funds_practice_circles_only() {
        let circle = practice(SEALING_TEE);
        assert_eq!(
            bot_move(&circle, None, &BOT, 0, 0, salt(1)),
            Some(BotMove::Join)
        );
        let mut real = practice(SEALING_TEE);
        real.flags = 0;
        assert_eq!(bot_move(&real, None, &BOT, 0, 0, salt(1)), None);
        assert_eq!(bot_move(&circle, None, &BOT, 0, 61, salt(1)), None);
        let mut expensive = practice(SEALING_TEE);
        expensive.stake = u64::MAX;
        assert_eq!(bot_move(&expensive, None, &BOT, 0, 1, salt(1)), None);
        let mut full = practice(SEALING_TEE);
        full.seats = 5;
        assert_eq!(bot_move(&full, None, &BOT, 0, 0, salt(1)), None);

        // Seated with only its stake in: tops up to every round's worth.
        let mut joined = practice(SEALING_TEE);
        joined.seat[1].status = SEAT_ACTIVE;
        joined.seat[1].member = BOT;
        assert_eq!(
            bot_move(&joined, None, &BOT, 5_000_000, 0, salt(1)),
            Some(BotMove::Deposit { amount: DEPOSIT })
        );
        assert_eq!(bot_move(&joined, None, &BOT, FUNDED, 0, salt(1)), None);
    }

    #[test]
    fn a_bot_bids_once_in_a_sealed_round() {
        let circle = seated(SEALING_TEE);
        // Roll 4: bids (4 % 3 != 0) one basis point (4 / 3).
        assert_eq!(
            bot_move(&circle, None, &BOT, FUNDED, 1_010, salt(4)),
            Some(BotMove::Bid {
                seat: 1,
                discount_bps: 1
            })
        );
        // Roll 3 sits the round out.
        assert_eq!(bot_move(&circle, None, &BOT, FUNDED, 1_010, salt(3)), None);
        // Never above the circle's maximum.
        for roll in 0..5_000u64 {
            if let Some(BotMove::Bid { discount_bps, .. }) =
                bot_move(&circle, None, &BOT, FUNDED, 1_010, salt(roll * 7_919))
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
        assert_eq!(
            bot_move(&circle, Some(&placed), &BOT, FUNDED, 1_010, salt(4)),
            None
        );
        assert_eq!(bot_move(&circle, None, &BOT, FUNDED, 1_040, salt(4)), None);
        let mut unpaid = seated(SEALING_TEE);
        unpaid.seat[1].paid_round = 0;
        assert_eq!(bot_move(&unpaid, None, &BOT, FUNDED, 1_010, salt(4)), None);
        let mut won = seated(SEALING_TEE);
        won.seat[1].won = 1;
        assert_eq!(bot_move(&won, None, &BOT, FUNDED, 1_010, salt(4)), None);
        let mut lottery = seated(SEALING_TEE);
        lottery.mode = MODE_LOTTERY;
        assert_eq!(bot_move(&lottery, None, &BOT, FUNDED, 1_010, salt(4)), None);
    }

    #[test]
    fn a_restarted_bot_reveals_only_its_own_live_commitment() {
        let mut circle = seated(SEALING_COMMIT_REVEAL);
        let address = [8; 32];
        let key = Keypair::from_seed(&BOT);
        let random = draw(&key, &address, &circle);
        let mut entry = Entry::EMPTY;
        let Some(BotMove::Commit {
            seat,
            discount_bps,
            salt,
        }) = bot_move(&circle, Some(&entry), &BOT, FUNDED, 1_010, random)
        else {
            panic!("expected a commitment")
        };
        assert_ne!(salt, [0; 32]);
        assert_eq!(
            bot_move(&circle, Some(&entry), &BOT, FUNDED, 1_030, random),
            None
        );
        entry.at = 1_010;
        entry.commit = chit::sealed::commitment(discount_bps, &salt, seat);
        let recovered = draw(&Keypair::from_seed(&BOT), &address, &circle);
        assert_eq!(
            bot_move(&circle, Some(&entry), &BOT, FUNDED, 1_029, recovered),
            None
        );
        assert_eq!(
            bot_move(&circle, Some(&entry), &BOT, FUNDED, 1_030, recovered),
            Some(BotMove::Reveal {
                seat,
                discount_bps,
                salt
            })
        );
        entry.commit = [0; 32];
        assert_eq!(
            bot_move(&circle, Some(&entry), &BOT, FUNDED, 1_031, recovered),
            None
        );
        circle.round += 1;
        assert_ne!(draw(&key, &address, &circle), recovered);
    }
}
