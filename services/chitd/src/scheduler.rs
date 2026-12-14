//! What a circle needs done right now, and by which layer. `decide` is a
//! pure function over the accounts as both layers show them; it uses the
//! program's own functions (`owed`, `ready`, `opens_at`, `closes_at`), so
//! the service and the program cannot disagree about what is due.
//!
//! Everything it asks for is permissionless and safe to send twice: the
//! crank normally ticks, the post-commit action normally pays, and this
//! is what catches the ones that did not happen.

use chit::{
    circle::ready,
    custody::{member_seat, owed},
    round::{closes_at, opens_at, stalled_at},
    state::*,
};
use feed_kit::solana::Pubkey;
use rollup_kit::account::Layout;

/// How late the crank or a post-commit action may be before the service
/// does its work, in seconds.
pub const GRACE: i64 = 20;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Action {
    // Mainnet.
    /// Lamports for the circle in the rollup, where it pays its own commits
    /// (MagicBlock's delegated lamports transfer, sent on mainnet).
    TopUp {
        amount: u64,
    },
    Start,
    Activate,
    Cancel,
    Pay {
        wallet: Pubkey,
        k: u8,
    },
    Record {
        seat: u8,
        member: Pubkey,
    },
    // The rollup (mainnet too in local mode).
    /// `tee`: the circle is a Tee one, so `seal` creates the book's
    /// permission and must list it writable (and only then).
    Seal {
        tee: bool,
    },
    Schedule,
    Credit {
        wallet: Pubkey,
    },
    Tick,
    Finish,
}

impl Action {
    /// True when the instruction is sent to the rollup.
    pub fn in_rollup(&self) -> bool {
        matches!(
            self,
            Action::Seal { .. }
                | Action::Schedule
                | Action::Credit { .. }
                | Action::Tick
                | Action::Finish
        )
    }
}

/// Solana's rent-exempt minimum for an account of `len` bytes (the default
/// rent: 3,480 lamports a byte-year, two years). A delegated fee payer must
/// keep it in the rollup too: a commit that would take it below is refused
/// with `InsufficientFundsForRent` (seen on a local rollup, 9 Dec 2026).
pub const fn rent_exempt(len: usize) -> u64 {
    (len as u64 + 128) * 3_480 * 2
}

/// When a delegated fee payer gets lamports in the rollup, and how many.
/// Both are lamports above the account's rent-exempt minimum.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct TopUpPolicy {
    /// Top up when the account holds less than this above its rent.
    pub below: u64,
    /// What one top-up sends.
    pub amount: u64,
}

impl Default for TopUpPolicy {
    /// A paid commit was 6,000 lamports on a local rollup; devnet's price
    /// is not known yet, so the floor leaves room for hundreds.
    fn default() -> Self {
        Self {
            below: 5_000_000,
            amount: 20_000_000,
        }
    }
}

/// What the key that pays for top-ups keeps for its own fees (feed-kit's
/// rule).
pub const KEEPER_RESERVE: u64 = 100_000_000;

/// The top-up a delegated fee payer of `len` bytes holding `balance`
/// lamports in the rollup needs, if any.
pub fn top_up(balance: u64, len: usize, policy: &TopUpPolicy) -> Option<u64> {
    (balance < rent_exempt(len).saturating_add(policy.below)).then_some(policy.amount)
}

/// True when the keeper holding `keeper_balance` on mainnet can send
/// `amount` and keep its reserve.
pub fn affordable(keeper_balance: u64, amount: u64) -> bool {
    amount
        .checked_add(KEEPER_RESERVE)
        .is_some_and(|need| keeper_balance >= need)
}

/// The top-up a circle needs before anything else is sent to it: only a
/// circle that runs in the rollup pays for anything there (`Live`, the
/// book's permission, the crank, every commit). `lamports` is its rollup
/// balance, `None` when it could not be read.
pub fn fee_payer(view: &View, lamports: Option<u64>, policy: &TopUpPolicy) -> Option<Action> {
    let running = view.rollup_mode
        && view.delegated
        && view
            .rollup
            .is_some_and(|circle| circle.status == STATUS_ACTIVE);
    let amount = top_up(lamports.filter(|_| running)?, Circle::LEN, policy)?;
    Some(Action::TopUp { amount })
}

/// What the service key sends for a circle: everything in the rollup,
/// where a transaction costs nothing, but on Solana only for a circle it
/// organises (`own`). Anyone else's circle is started, activated and paid
/// by its own members.
pub fn for_service(actions: Vec<Action>, own: bool) -> Vec<Action> {
    actions
        .into_iter()
        .filter(|action| own || action.in_rollup())
        .collect()
}

/// One circle as both layers show it.
pub struct View<'a> {
    pub now: i64,
    /// False in local mode: nothing is delegated and there is no crank.
    pub rollup_mode: bool,
    /// The circle on mainnet: the last committed state.
    pub l1: &'a Circle,
    /// The delegation program holds the mainnet account.
    pub delegated: bool,
    /// The circle in the rollup, when it is delegated and was found there.
    pub rollup: Option<&'a Circle>,
    /// `Live`, where the circle runs; `None` when the account is missing.
    pub live: Option<&'a Live>,
    pub crank_exists: bool,
    /// Every receipt of the circle (mainnet).
    pub receipts: &'a [Receipt],
}

pub fn decide(view: &View) -> Vec<Action> {
    let mut actions = vec![];
    let l1 = view.l1;

    // Mainnet pays whatever the committed circle owes and has not paid.
    for receipt in view.receipts {
        for k in 0..TOKENS {
            if l1.mint_of(k).is_some() && owed(l1, receipt, k) > receipt.paid[k] {
                actions.push(Action::Pay {
                    wallet: receipt.wallet,
                    k: k as u8,
                });
            }
        }
    }
    match l1.status {
        STATUS_FORMING if ready(l1, view.now).is_ok() => actions.push(Action::Start),
        STATUS_FORMING if view.now > l1.fill_deadline && l1.seats < MIN_SEATS => {
            actions.push(Action::Cancel)
        }
        STATUS_DRAWN => actions.push(Action::Activate),
        // Records are written once the circle is back on mainnet.
        STATUS_CLOSED if !view.delegated && !l1.practice() => {
            for (index, seat) in l1.seat.iter().enumerate() {
                if seat.status != SEAT_VACANT && seat.flags & SEAT_RECORDED == 0 {
                    actions.push(Action::Record {
                        seat: index as u8,
                        member: seat.member,
                    });
                }
            }
        }
        _ => {}
    }

    // Where the circle runs: the rollup, or mainnet itself in local mode.
    let running = if view.rollup_mode {
        view.rollup.filter(|_| view.delegated)
    } else {
        Some(l1)
    };
    let Some(circle) = running.filter(|circle| circle.status == STATUS_ACTIVE) else {
        return actions;
    };
    // It can never go on (`round::stalled_at`): `finish` unwinds it, so
    // nothing stays locked in it. A sealed circle's `finish` needs its book:
    // when the rollup lost it (and `Live` with it), seal first, below.
    let unsealed = circle.seal_nonce == [0; 8];
    if circle.phase != PHASE_DONE
        && view.now >= stalled_at(circle)
        && (view.live.is_some() || unsealed)
    {
        actions.push(Action::Finish);
        return actions;
    }
    let Some(live) = view.live else {
        // Nothing else works without `Live` (a rollup restart drops it).
        actions.push(Action::Seal {
            tee: circle.sealing == SEALING_TEE,
        });
        return actions;
    };
    // A seat that was not credited cannot bid (`place_bid` refuses it), and
    // the round a tick opens debits only what was credited. So credits go
    // first, and the crank and the tick wait for the pass that finds every
    // seat credited.
    let mut credited = true;
    for receipt in view.receipts {
        let Ok(index) = member_seat(circle, receipt) else {
            continue;
        };
        let seat = &circle.seat[index];
        if (0..TOKENS).any(|k| receipt.deposited[k] > seat.credited[k]) {
            credited = false;
            actions.push(Action::Credit {
                wallet: receipt.wallet,
            });
        }
    }
    if view.rollup_mode && !view.crank_exists && circle.phase != PHASE_DONE && credited {
        actions.push(Action::Schedule);
    }
    let late = match circle.phase {
        PHASE_SETTLED => view.now >= opens_at(circle).saturating_add(GRACE),
        // The rollup lost the round's `Live`: a tick opens it again.
        PHASE_OPEN if live.round != circle.round => true,
        PHASE_OPEN => view.now >= closes_at(circle).saturating_add(GRACE),
        _ => false,
    };
    if late && credited {
        actions.push(Action::Tick);
    }
    if circle.phase == PHASE_DONE {
        actions.push(Action::Finish);
    }
    actions
}

/// A program account read from RPC bytes, which are not aligned: checks
/// the length and the discriminator, then copies.
pub fn read<T: rollup_kit::account::Layout>(bytes: &[u8]) -> Option<T> {
    if bytes.len() < T::LEN || bytes[..8] != T::DISC || bytes[8] != T::VERSION {
        return None;
    }
    // SAFETY: `Layout` types are plain bytes, valid for every bit pattern,
    // and the length was checked.
    Some(unsafe { core::ptr::read_unaligned(bytes.as_ptr() as *const T) })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ix::tests::{fixture, key, unhex};

    const NOW: i64 = 10_000;
    const WALLETS: [Pubkey; 4] = [[1; 32], [2; 32], [3; 32], [4; 32]];

    fn zeroed<T>() -> Box<T> {
        // SAFETY: the program's account structs are plain integers.
        unsafe { Box::new(core::mem::zeroed()) }
    }

    /// Four seats, active, round 1 not open yet and due to open at 9,000.
    fn circle() -> Box<Circle> {
        let mut circle = zeroed::<Circle>();
        circle.status = STATUS_ACTIVE;
        circle.phase = PHASE_SETTLED;
        circle.seats = 4;
        circle.seats_max = 4;
        circle.rounds = 4;
        circle.round = 1;
        circle.alt_index = NO_ALT;
        circle.period = 600;
        circle.window = 400;
        circle.start_at = 9_000;
        circle.fill_deadline = 8_000;
        circle.mint = [9; 32];
        for (index, wallet) in WALLETS.iter().enumerate() {
            circle.seat[index].status = SEAT_ACTIVE;
            circle.seat[index].member = *wallet;
            circle.seat[index].credited[0] = 50;
        }
        circle
    }

    fn receipts() -> Vec<Receipt> {
        WALLETS
            .iter()
            .enumerate()
            .map(|(index, wallet)| {
                let mut receipt: Receipt = *zeroed();
                receipt.kind = RECEIPT_MEMBER;
                receipt.seat = index as u8;
                receipt.wallet = *wallet;
                receipt.deposited[0] = 50;
                receipt
            })
            .collect()
    }

    fn live(round: u8) -> Live {
        let mut live: Live = *zeroed();
        live.round = round;
        live.due = 100;
        live
    }

    /// The decisions for a circle running in the rollup.
    fn rollup(circle: &Circle, live: Option<&Live>, receipts: &[Receipt], now: i64) -> Vec<Action> {
        decide(&View {
            now,
            rollup_mode: true,
            l1: circle,
            delegated: true,
            rollup: Some(circle),
            live,
            crank_exists: true,
            receipts,
        })
    }

    #[test]
    fn a_circle_on_schedule_needs_nothing() {
        let (circle, live, receipts) = (circle(), live(0), receipts());
        // One second before the grace period ends the crank is still trusted.
        assert_eq!(
            rollup(&circle, Some(&live), &receipts, 9_000 + GRACE - 1),
            []
        );
    }

    #[test]
    fn a_late_crank_is_replaced_by_a_tick() {
        let (mut circle, receipts) = (circle(), receipts());
        assert_eq!(
            rollup(&circle, Some(&live(0)), &receipts, 9_000 + GRACE),
            [Action::Tick]
        );
        // Open: no tick until the window is over and the grace has passed.
        circle.phase = PHASE_OPEN;
        circle.round_open_at = 9_010;
        let open = live(1);
        assert_eq!(
            rollup(&circle, Some(&open), &receipts, 9_410 + GRACE - 1),
            []
        );
        assert_eq!(
            rollup(&circle, Some(&open), &receipts, 9_410 + GRACE),
            [Action::Tick]
        );
        // Round 2 waits for its own time.
        circle.phase = PHASE_SETTLED;
        circle.round = 2;
        assert_eq!(rollup(&circle, Some(&open), &receipts, 9_500), []);
        assert_eq!(
            rollup(&circle, Some(&open), &receipts, 9_600 + GRACE),
            [Action::Tick]
        );
    }

    #[test]
    fn a_rollup_that_lost_its_accounts_is_repaired() {
        let (mut circle, receipts) = (circle(), receipts());
        // No `Live`: seal first, and nothing else; only a Tee circle's seal
        // creates (and so writes) the book's permission.
        let sealing = circle.sealing;
        for (kind, tee) in [(SEALING_TEE, true), (SEALING_COMMIT_REVEAL, false)] {
            circle.sealing = kind;
            assert_eq!(
                rollup(&circle, None, &receipts, NOW),
                [Action::Seal { tee }]
            );
        }
        circle.sealing = sealing;
        // A new `Live` in the middle of a round: tick opens it again at once.
        circle.phase = PHASE_OPEN;
        circle.round_open_at = NOW - 5;
        assert_eq!(
            rollup(&circle, Some(&live(0)), &receipts, NOW),
            [Action::Tick]
        );
        // The crank is gone.
        let view = View {
            now: NOW,
            rollup_mode: true,
            l1: &circle,
            delegated: true,
            rollup: Some(&circle),
            live: Some(&live(1)),
            crank_exists: false,
            receipts: &receipts,
        };
        assert_eq!(decide(&view), [Action::Schedule]);
    }

    #[test]
    fn a_circle_is_topped_up_before_the_crank_waits_for_commit_lamports() {
        // The crank's tick settles only above the program's reserve; chitd's
        // top-up comes before a circle gets there.
        let policy = TopUpPolicy::default();
        assert!(policy.below > chit::round::COMMIT_RESERVE);
        let at_reserve = rent_exempt(Circle::LEN) + chit::round::COMMIT_RESERVE;
        assert_eq!(
            top_up(at_reserve, Circle::LEN, &policy),
            Some(policy.amount)
        );
    }

    #[test]
    fn a_stalled_circle_is_unwound() {
        let (mut circle, receipts) = (circle(), receipts());
        // Round 1 due at 9,000 and never opened: a day later it is
        // unwound, with `Live` or without (never sealed).
        let stall = 9_000 + chit::round::MIN_STALL;
        assert_eq!(
            rollup(&circle, Some(&live(0)), &receipts, stall - 1),
            [Action::Tick]
        );
        assert_eq!(
            rollup(&circle, Some(&live(0)), &receipts, stall),
            [Action::Finish]
        );
        assert_eq!(rollup(&circle, None, &receipts, stall), [Action::Finish]);
        // Sealed, and the rollup lost `Live` and the book with it: `finish`
        // is refused without the book at the circle's nonce, so seal first,
        // then unwind.
        circle.seal_nonce = [7; 8];
        assert_eq!(
            rollup(&circle, None, &receipts, stall),
            [Action::Seal { tee: true }]
        );
        assert_eq!(
            rollup(&circle, Some(&live(0)), &receipts, stall),
            [Action::Finish]
        );
        // An open round that never settled: a day after its window.
        circle.phase = PHASE_OPEN;
        circle.round_open_at = 9_010;
        assert_eq!(
            rollup(
                &circle,
                Some(&live(1)),
                &receipts,
                9_410 + chit::round::MIN_STALL
            ),
            [Action::Finish]
        );
    }

    #[test]
    fn new_deposits_are_credited() {
        let (mut circle, mut receipts) = (circle(), receipts());
        receipts[2].deposited[0] = 500;
        // A guarantor's receipt is never credited: what it posted is the
        // seat's guarantee, locked while the circle runs.
        let mut guarantor = receipts[1];
        guarantor.kind = RECEIPT_GUARANTOR;
        guarantor.wallet = [8; 32];
        guarantor.deposited[0] = 900;
        receipts.push(guarantor);
        circle.seat[1].guarantor = [8; 32];
        circle.seat[1].guarantee = 900;
        assert_eq!(
            rollup(&circle, Some(&live(0)), &receipts, 9_000),
            [Action::Credit { wallet: WALLETS[2] }]
        );
        // A guarantor whose member left before the start is refunded.
        circle.seat[1].guarantor = [0; 32];
        assert_eq!(
            rollup(&circle, Some(&live(0)), &receipts, 9_000),
            [
                Action::Pay {
                    wallet: [8; 32],
                    k: 0
                },
                Action::Credit { wallet: WALLETS[2] }
            ]
        );
    }

    #[test]
    fn credit_precedes_schedule_and_the_tick_waits_for_it() {
        // Just activated: no crank yet, round 1 already late, and two
        // members' prepaid rounds not credited.
        let (circle, mut receipts) = (circle(), receipts());
        receipts[1].deposited[0] = 500;
        receipts[3].deposited[0] = 500;
        let decide_at = |receipts: &[Receipt], crank_exists: bool| {
            decide(&View {
                now: 9_000 + GRACE,
                rollup_mode: true,
                l1: &circle,
                delegated: true,
                rollup: Some(&circle),
                live: Some(&live(0)),
                crank_exists,
                receipts,
            })
        };
        let credits = [1, 3].map(|seat| Action::Credit {
            wallet: WALLETS[seat],
        });
        // Credits only: no crank and no tick opens the round before them.
        assert_eq!(decide_at(&receipts, false), credits);
        assert_eq!(decide_at(&receipts, true), credits);
        // One landed: still held for the other.
        receipts[1].deposited[0] = 50;
        assert_eq!(decide_at(&receipts, false), [credits[1]]);
        // Every seat credited: the crank, and the late tick.
        receipts[3].deposited[0] = 50;
        assert_eq!(
            decide_at(&receipts, false),
            [Action::Schedule, Action::Tick]
        );
        // A circle that can never go on is still unwound.
        receipts[3].deposited[0] = 500;
        let stalled = decide(&View {
            now: 9_000 + chit::round::MIN_STALL,
            rollup_mode: true,
            l1: &circle,
            delegated: true,
            rollup: Some(&circle),
            live: Some(&live(0)),
            crank_exists: false,
            receipts: &receipts,
        });
        assert_eq!(stalled, [Action::Finish]);
    }

    #[test]
    fn a_circle_organised_by_another_key_gets_no_l1_instruction() {
        let every = vec![
            Action::TopUp { amount: 1 },
            Action::Start,
            Action::Activate,
            Action::Cancel,
            Action::Pay {
                wallet: WALLETS[0],
                k: 0,
            },
            Action::Record {
                seat: 0,
                member: WALLETS[0],
            },
            Action::Seal { tee: false },
            Action::Schedule,
            Action::Credit { wallet: WALLETS[0] },
            Action::Tick,
            Action::Finish,
        ];
        // Its own circle: everything.
        assert_eq!(for_service(every.clone(), true), every);
        // Someone else's: only what the rollup takes, which is free.
        assert_eq!(for_service(every.clone(), false), every[6..]);
        assert!(every[..6].iter().all(|action| !action.in_rollup()));
    }

    #[test]
    fn mainnet_pays_what_the_committed_circle_released() {
        let (mut l1, mut receipts) = (circle(), receipts());
        l1.seat[1].withdrawn[0] = 120;
        receipts[1].paid[0] = 20;
        // The rollup is ahead of mainnet: only the committed 120 counts.
        let mut ahead = circle();
        ahead.seat[1].withdrawn[0] = 300;
        ahead.seat[3].withdrawn[0] = 40;
        let view = |receipts: &[Receipt]| {
            decide(&View {
                now: 9_000,
                rollup_mode: true,
                l1: &l1,
                delegated: true,
                rollup: Some(&ahead),
                live: Some(&live(0)),
                crank_exists: true,
                receipts,
            })
        };
        assert_eq!(
            view(&receipts),
            [Action::Pay {
                wallet: WALLETS[1],
                k: 0
            }]
        );
        // Paid in full: nothing.
        receipts[1].paid[0] = 120;
        assert_eq!(view(&receipts), []);
    }

    #[test]
    fn a_forming_circle_is_started_cancelled_or_left_alone() {
        let mut circle = circle();
        circle.status = STATUS_FORMING;
        let forming = |circle: &Circle, now: i64| {
            decide(&View {
                now,
                rollup_mode: true,
                l1: circle,
                delegated: false,
                rollup: None,
                live: None,
                crank_exists: false,
                receipts: &[],
            })
        };
        // Full: start, even before the deadline.
        assert_eq!(forming(&circle, 7_000), [Action::Start]);
        // Three of six seats: wait for the deadline, then start.
        circle.seats_max = 6;
        circle.seats = 3;
        assert_eq!(forming(&circle, 8_000), []);
        assert_eq!(forming(&circle, 8_001), [Action::Start]);
        // Two seats can never start.
        circle.seats = 2;
        assert_eq!(forming(&circle, 8_000), []);
        assert_eq!(forming(&circle, 8_001), [Action::Cancel]);
        circle.status = STATUS_DRAWN;
        assert_eq!(forming(&circle, 8_001), [Action::Activate]);
        circle.status = STATUS_CANCELLED;
        assert_eq!(forming(&circle, 8_001), []);
    }

    #[test]
    fn a_finished_circle_is_finished_paid_and_recorded() {
        let (mut circle, mut receipts) = (circle(), receipts());
        circle.phase = PHASE_DONE;
        circle.round = 4;
        assert_eq!(
            rollup(&circle, Some(&live(0)), &receipts, NOW),
            [Action::Finish]
        );
        // Closed in the rollup and committed, but still delegated: mainnet
        // pays already, records wait for the undelegation.
        circle.status = STATUS_CLOSED;
        for seat in circle.seat.iter_mut().take(4) {
            seat.withdrawn[0] = 550;
        }
        receipts[0].paid[0] = 550;
        let pays: Vec<Action> = WALLETS[1..]
            .iter()
            .map(|wallet| Action::Pay {
                wallet: *wallet,
                k: 0,
            })
            .collect();
        assert_eq!(rollup(&circle, Some(&live(0)), &receipts, NOW), pays);
        // Back on mainnet: every seat not yet recorded.
        circle.seat[2].flags = SEAT_RECORDED;
        let back = |circle: &Circle| {
            decide(&View {
                now: NOW,
                rollup_mode: true,
                l1: circle,
                delegated: false,
                rollup: None,
                live: None,
                crank_exists: false,
                receipts: &[],
            })
        };
        let records = [0u8, 1, 3].map(|seat| Action::Record {
            seat,
            member: WALLETS[seat as usize],
        });
        assert_eq!(back(&circle), records);
        // A practice circle writes no record.
        circle.flags = CIRCLE_PRACTICE;
        assert_eq!(back(&circle), []);
    }

    #[test]
    fn local_mode_runs_on_one_layer_without_a_crank() {
        let (circle, receipts) = (circle(), receipts());
        let view = View {
            now: 9_000 + GRACE,
            rollup_mode: false,
            l1: &circle,
            delegated: false,
            rollup: None,
            live: Some(&live(0)),
            crank_exists: false,
            receipts: &receipts,
        };
        assert_eq!(decide(&view), [Action::Tick]);
        assert!(Action::Tick.in_rollup() && !Action::Start.in_rollup());
    }

    #[test]
    fn rent_is_the_default_rent_exempt_minimum() {
        // `solana rent 0` and `solana rent 165` on any cluster.
        assert_eq!(rent_exempt(0), 890_880);
        assert_eq!(rent_exempt(165), 2_039_280);
        assert_eq!(rent_exempt(Circle::LEN), (6_000 + 128) * 6_960);
    }

    #[test]
    fn a_fee_payer_is_topped_up_below_the_floor_only() {
        let policy = TopUpPolicy {
            below: 1_000,
            amount: 50_000,
        };
        let floor = rent_exempt(24) + 1_000;
        assert_eq!(top_up(floor - 1, 24, &policy), Some(50_000));
        assert_eq!(top_up(floor, 24, &policy), None);
        // Holding only its rent, the counter's sponsor could not commit.
        assert_eq!(top_up(rent_exempt(24), 24, &policy), Some(50_000));
        assert_eq!(top_up(0, 24, &policy), Some(50_000));
        // The keeper keeps its reserve.
        assert!(affordable(50_000 + KEEPER_RESERVE, 50_000));
        assert!(!affordable(50_000 + KEEPER_RESERVE - 1, 50_000));
        assert!(!affordable(u64::MAX, u64::MAX));
        // A top-up is a mainnet transaction.
        assert!(!Action::TopUp { amount: 1 }.in_rollup());
    }

    #[test]
    fn only_a_circle_running_in_the_rollup_is_topped_up() {
        let (mut circle, receipts) = (circle(), receipts());
        let policy = TopUpPolicy::default();
        let low = rent_exempt(Circle::LEN) + policy.below - 1;
        let high = rent_exempt(Circle::LEN) + policy.below;
        let view = |circle: &Circle, rollup_mode: bool, delegated: bool, found: bool| {
            let rollup = found.then_some(circle);
            let view = View {
                now: NOW,
                rollup_mode,
                l1: circle,
                delegated,
                rollup,
                live: None,
                crank_exists: true,
                receipts: &receipts,
            };
            (
                fee_payer(&view, Some(low), &policy),
                fee_payer(&view, Some(high), &policy),
                fee_payer(&view, None, &policy),
            )
        };
        let topped = Some(Action::TopUp {
            amount: policy.amount,
        });
        assert_eq!(view(&circle, true, true, true), (topped, None, None));
        // Local mode, not delegated, or not cloned into the rollup yet.
        assert_eq!(view(&circle, false, false, true), (None, None, None));
        assert_eq!(view(&circle, true, false, true), (None, None, None));
        assert_eq!(view(&circle, true, true, false), (None, None, None));
        // Finished: the last commit hands it back; nothing more to pay for.
        circle.status = STATUS_CLOSED;
        assert_eq!(view(&circle, true, true, true), (None, None, None));
    }

    #[test]
    fn accounts_recorded_from_the_program_decode_and_decide() {
        let f = fixture();
        let bytes = |name: &str| unhex(f["samples"][name]["hex"].as_str().unwrap());
        // The fixture circle: round 1 settled, the organiser took 25 out.
        let circle: Circle = read(&bytes("circle")).expect("a circle");
        let mut receipt: Receipt = read(&bytes("receipt")).expect("a receipt");
        let live: Live = read(&bytes("live")).expect("a live account");
        let organiser = key(&f["inputs"]["organiser"]);
        assert_eq!((circle.status, circle.round), (STATUS_ACTIVE, 2));
        assert_eq!(receipt.wallet, organiser);
        assert_eq!(
            (receipt.paid[0], circle.seat[0].withdrawn[0]),
            (25_000_000, 25_000_000)
        );
        // Not a circle, and not long enough.
        assert!(read::<Circle>(&bytes("receipt")).is_none());
        assert!(read::<Receipt>(&bytes("receipt")[..100]).is_none());

        // Paid already: nothing to do before round 2 is late.
        let opens = opens_at(&circle);
        let at = |receipt: &Receipt, now: i64| rollup(&circle, Some(&live), &[*receipt], now);
        assert_eq!(at(&receipt, opens), []);
        assert_eq!(at(&receipt, opens + GRACE), [Action::Tick]);
        // Had the action been dropped, the service pays.
        receipt.paid[0] = 0;
        assert_eq!(
            at(&receipt, opens),
            [Action::Pay {
                wallet: organiser,
                k: 0
            }]
        );
    }
}
