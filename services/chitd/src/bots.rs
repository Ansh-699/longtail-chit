//! Practice bots: keys that fill a practice circle so one person can try a
//! whole circle alone. They only ever join circles on the practice mint,
//! which has no value. `bot_move` is the pure decision; the scheduler loop
//! sends what it returns.

use chit::{
    round::{closes_at, reveals_at},
    state::*,
};
use feed_kit::solana::Pubkey;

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

/// A commitment the bot made this round and has to reveal.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Pending {
    pub round: u8,
    pub discount_bps: u16,
    pub salt: [u8; 32],
    pub revealed: bool,
}

/// What the bot at `wallet` does next in `circle`, if anything. `deposited`
/// is its receipt's token 0 total (0 without a receipt); `pending` its
/// commitment of the current round; `roll` a random number, which decides
/// whether and how much it bids.
pub fn bot_move(
    circle: &Circle,
    book_entry: Option<&Entry>,
    wallet: &Pubkey,
    deposited: u64,
    pending: Option<&Pending>,
    now: i64,
    roll: u64,
) -> Option<BotMove> {
    if !circle.practice() {
        return None;
    }
    let Some(index) = circle.seat_of(wallet) else {
        let open = circle.status == STATUS_FORMING && circle.seats < circle.seats_max;
        return open.then_some(BotMove::Join);
    };
    let seat = &circle.seat[index];
    // Fund every round up front: twice the contribution a round, in units
    // (the practice unit is the dollar, so units are atoms), plus the stake.
    let target = circle
        .contribution_units
        .saturating_mul(2 * u64::from(circle.seats_max))
        .saturating_add(circle.stake);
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
    if circle.sealing == SEALING_COMMIT_REVEAL {
        return match pending.filter(|p| p.round == circle.round) {
            Some(p) if !p.revealed && now >= reveals_at(circle) => Some(BotMove::Reveal {
                seat: seat_index,
                discount_bps: p.discount_bps,
                salt: p.salt,
            }),
            Some(_) => None,
            None if now < reveals_at(circle) => pick(circle, roll).map(|discount_bps| {
                let mut salt = [0u8; 32];
                for (i, chunk) in salt.chunks_mut(8).enumerate() {
                    chunk.copy_from_slice(&roll.rotate_left(13 * i as u32 + 1).to_le_bytes());
                }
                BotMove::Commit {
                    seat: seat_index,
                    discount_bps,
                    salt,
                }
            }),
            None => None,
        };
    }
    // One plain bid a round.
    if book_entry.is_some_and(|entry| entry.at != 0) {
        return None;
    }
    pick(circle, roll).map(|discount_bps| BotMove::Bid {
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
        circle.stake = 1_000_000;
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

    const FUNDED: u64 = 10_000_000 * 2 * 5 + 1_000_000;

    #[test]
    fn a_bot_joins_and_funds_practice_circles_only() {
        let circle = practice(SEALING_TEE);
        assert_eq!(
            bot_move(&circle, None, &BOT, 0, None, 0, 1),
            Some(BotMove::Join)
        );
        let mut real = practice(SEALING_TEE);
        real.flags = 0;
        assert_eq!(bot_move(&real, None, &BOT, 0, None, 0, 1), None);
        let mut full = practice(SEALING_TEE);
        full.seats = 5;
        assert_eq!(bot_move(&full, None, &BOT, 0, None, 0, 1), None);

        // Seated with only its stake in: tops up to every round's worth.
        let mut joined = practice(SEALING_TEE);
        joined.seat[1].status = SEAT_ACTIVE;
        joined.seat[1].member = BOT;
        assert_eq!(
            bot_move(&joined, None, &BOT, 1_000_000, None, 0, 1),
            Some(BotMove::Deposit {
                amount: FUNDED - 1_000_000
            })
        );
        assert_eq!(bot_move(&joined, None, &BOT, FUNDED, None, 0, 1), None);
    }

    #[test]
    fn a_bot_bids_once_in_a_sealed_round() {
        let circle = seated(SEALING_TEE);
        // Roll 4: bids (4 % 3 != 0) one basis point (4 / 3).
        assert_eq!(
            bot_move(&circle, None, &BOT, FUNDED, None, 1_010, 4),
            Some(BotMove::Bid {
                seat: 1,
                discount_bps: 1
            })
        );
        // Roll 3 sits the round out.
        assert_eq!(bot_move(&circle, None, &BOT, FUNDED, None, 1_010, 3), None);
        // Never above the circle's maximum.
        for roll in 0..5_000u64 {
            if let Some(BotMove::Bid { discount_bps, .. }) =
                bot_move(&circle, None, &BOT, FUNDED, None, 1_010, roll * 7_919)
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
            bot_move(&circle, Some(&placed), &BOT, FUNDED, None, 1_010, 4),
            None
        );
        assert_eq!(bot_move(&circle, None, &BOT, FUNDED, None, 1_040, 4), None);
        let mut unpaid = seated(SEALING_TEE);
        unpaid.seat[1].paid_round = 0;
        assert_eq!(bot_move(&unpaid, None, &BOT, FUNDED, None, 1_010, 4), None);
        let mut won = seated(SEALING_TEE);
        won.seat[1].won = 1;
        assert_eq!(bot_move(&won, None, &BOT, FUNDED, None, 1_010, 4), None);
        let mut lottery = seated(SEALING_TEE);
        lottery.mode = MODE_LOTTERY;
        assert_eq!(bot_move(&lottery, None, &BOT, FUNDED, None, 1_010, 4), None);
    }

    #[test]
    fn a_bot_commits_early_and_reveals_in_the_last_quarter() {
        let circle = seated(SEALING_COMMIT_REVEAL);
        // The window is 1,000..1,040 and reveals start at 1,030.
        let Some(BotMove::Commit {
            seat,
            discount_bps,
            salt,
        }) = bot_move(&circle, None, &BOT, FUNDED, None, 1_010, 4)
        else {
            panic!("a commitment");
        };
        assert_eq!((seat, discount_bps), (1, 1));
        assert_ne!(salt, [0; 32]);
        // Too late to commit.
        assert_eq!(bot_move(&circle, None, &BOT, FUNDED, None, 1_030, 4), None);
        let mut pending = Pending {
            round: 1,
            discount_bps,
            salt,
            revealed: false,
        };
        assert_eq!(
            bot_move(&circle, None, &BOT, FUNDED, Some(&pending), 1_029, 4),
            None
        );
        assert_eq!(
            bot_move(&circle, None, &BOT, FUNDED, Some(&pending), 1_030, 4),
            Some(BotMove::Reveal {
                seat,
                discount_bps,
                salt
            })
        );
        pending.revealed = true;
        assert_eq!(
            bot_move(&circle, None, &BOT, FUNDED, Some(&pending), 1_031, 4),
            None
        );
        // A commitment from an earlier round is forgotten.
        pending.round = 0;
        assert!(matches!(
            bot_move(&circle, None, &BOT, FUNDED, Some(&pending), 1_010, 4),
            Some(BotMove::Commit { .. })
        ));
    }
}
