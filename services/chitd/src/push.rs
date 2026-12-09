//! Push events: what changed in a circle between two reads that a member
//! should hear about. `events` is pure. The service posts them to the
//! Worker, which holds the device tokens and talks to Firebase; nothing
//! about a member's bid is ever in an event.

use chit::state::*;
use feed_kit::solana::{b58, Pubkey};
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Event {
    /// A round opened; `due` is this round's contribution in atoms of token 0.
    RoundOpened {
        wallet: Pubkey,
        round: u8,
        due: u64,
    },
    /// The round is open and the seat's balance did not cover it.
    BalanceShort {
        wallet: Pubkey,
        round: u8,
        due: u64,
    },
    Won {
        wallet: Pubkey,
        round: u8,
        discount_bps: u16,
    },
    /// A share of the winner's discount reached the seat's balance.
    Dividend {
        wallet: Pubkey,
        round: u8,
        amount: u64,
    },
    Defaulted {
        wallet: Pubkey,
        round: u8,
    },
}

impl Event {
    /// The body the Worker's `/v1/push/send` takes.
    pub fn json(&self) -> Value {
        match *self {
            Event::RoundOpened { wallet, round, due } => {
                json!({"kind": "round_opened", "wallet": b58(&wallet), "round": round, "due": due.to_string()})
            }
            Event::BalanceShort { wallet, round, due } => {
                json!({"kind": "balance_short", "wallet": b58(&wallet), "round": round, "due": due.to_string()})
            }
            Event::Won {
                wallet,
                round,
                discount_bps,
            } => {
                json!({"kind": "won", "wallet": b58(&wallet), "round": round, "discountBps": discount_bps})
            }
            Event::Dividend {
                wallet,
                round,
                amount,
            } => {
                json!({"kind": "dividend", "wallet": b58(&wallet), "round": round, "amount": amount.to_string()})
            }
            Event::Defaulted { wallet, round } => {
                json!({"kind": "defaulted", "wallet": b58(&wallet), "round": round})
            }
        }
    }
}

/// The events between two reads of one circle. `due` is `Live.due` as of
/// `after` (0 when no round is open).
pub fn events(before: &Circle, after: &Circle, due: u64) -> Vec<Event> {
    let mut out = vec![];
    let active = |seat: &Seat| seat.status == SEAT_ACTIVE;
    let opened =
        after.phase == PHASE_OPEN && (before.phase != PHASE_OPEN || before.round != after.round);
    if opened {
        for seat in after.seat.iter().filter(|seat| active(seat)) {
            let (wallet, round) = (seat.member, after.round);
            out.push(if seat.paid_round == round {
                Event::RoundOpened { wallet, round, due }
            } else {
                Event::BalanceShort { wallet, round, due }
            });
        }
    }
    // A round was settled when the winner of `before.round` is known.
    let settled = before.phase == PHASE_OPEN
        && after
            .seat
            .get(after.last_winner as usize)
            .is_some_and(|winner| winner.won == before.round)
        && (after.round != before.round || after.phase == PHASE_DONE);
    if settled {
        let round = before.round;
        let winner = after.last_winner as usize;
        out.push(Event::Won {
            wallet: after.seat[winner].member,
            round,
            discount_bps: after.last_discount_bps,
        });
        for (index, (old, new)) in before.seat.iter().zip(after.seat.iter()).enumerate() {
            if new.status == SEAT_DEFAULTED && old.status == SEAT_ACTIVE {
                out.push(Event::Defaulted {
                    wallet: new.member,
                    round,
                });
            }
            let gained = new.bal[0].saturating_sub(old.bal[0]);
            if index != winner && active(new) && after.last_discount_bps > 0 && gained > 0 {
                out.push(Event::Dividend {
                    wallet: new.member,
                    round,
                    amount: gained,
                });
            }
        }
    }
    out
}

/// Posts events to the Worker. A failure is logged and dropped: a push is
/// a courtesy, the app shows the same state when opened.
pub async fn send(
    http: &reqwest::Client,
    worker_url: &str,
    token: &str,
    circle: &Pubkey,
    events: &[Event],
) {
    if events.is_empty() {
        return;
    }
    let body = json!({
        "circle": b58(circle),
        "events": events.iter().map(Event::json).collect::<Vec<_>>(),
    });
    let url = format!("{}/v1/push/send", worker_url.trim_end_matches('/'));
    match http.post(url).bearer_auth(token).json(&body).send().await {
        Ok(response) if response.status().is_success() => {}
        Ok(response) => tracing::warn!("push: the worker answered {}", response.status()),
        Err(error) => tracing::warn!("push: {}", error.without_url()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn circle() -> Box<Circle> {
        // SAFETY: the program's account structs are plain integers.
        let mut circle: Box<Circle> = unsafe { Box::new(core::mem::zeroed()) };
        circle.status = STATUS_ACTIVE;
        circle.phase = PHASE_SETTLED;
        circle.round = 1;
        circle.rounds = 3;
        circle.last_winner = NO_SEAT;
        for (index, seat) in circle.seat.iter_mut().take(3).enumerate() {
            seat.status = SEAT_ACTIVE;
            seat.member = [index as u8 + 1; 32];
            seat.bal[0] = 500;
        }
        circle
    }

    #[test]
    fn an_opened_round_tells_who_paid_and_who_is_short() {
        let before = circle();
        let mut after = circle();
        after.phase = PHASE_OPEN;
        after.seat[0].paid_round = 1;
        after.seat[1].paid_round = 1;
        assert_eq!(
            events(&before, &after, 100),
            [
                Event::RoundOpened {
                    wallet: [1; 32],
                    round: 1,
                    due: 100
                },
                Event::RoundOpened {
                    wallet: [2; 32],
                    round: 1,
                    due: 100
                },
                Event::BalanceShort {
                    wallet: [3; 32],
                    round: 1,
                    due: 100
                },
            ]
        );
        // Nothing new while it stays open.
        assert_eq!(events(&after, &after, 100), []);
    }

    #[test]
    fn a_settled_round_tells_the_winner_the_others_and_a_defaulter() {
        let mut before = circle();
        before.phase = PHASE_OPEN;
        let mut after = circle();
        after.round = 2;
        after.last_winner = 1;
        after.last_discount_bps = 1_000;
        after.seat[1].won = 1;
        after.seat[1].bal[0] = 770;
        after.seat[0].bal[0] = 515;
        after.seat[2].status = SEAT_DEFAULTED;
        assert_eq!(
            events(&before, &after, 0),
            [
                Event::Won {
                    wallet: [2; 32],
                    round: 1,
                    discount_bps: 1_000
                },
                Event::Dividend {
                    wallet: [1; 32],
                    round: 1,
                    amount: 15
                },
                Event::Defaulted {
                    wallet: [3; 32],
                    round: 1
                },
            ]
        );
        // No discount: nobody is told about a dividend.
        after.last_discount_bps = 0;
        assert_eq!(events(&before, &after, 0).len(), 2);
        // The last round ends in phase Done with the round unchanged.
        let mut last = circle();
        last.phase = PHASE_DONE;
        last.last_winner = 0;
        last.seat[0].won = 1;
        assert_eq!(
            events(&before, &last, 0),
            [Event::Won {
                wallet: [1; 32],
                round: 1,
                discount_bps: 0
            }]
        );
    }

    #[test]
    fn an_event_carries_no_bid() {
        let event = Event::Won {
            wallet: [2; 32],
            round: 4,
            discount_bps: 900,
        };
        assert_eq!(
            event.json(),
            json!({"kind": "won", "wallet": b58(&[2; 32]), "round": 4, "discountBps": 900})
        );
        let short = Event::BalanceShort {
            wallet: [3; 32],
            round: 2,
            due: 59_000_000,
        };
        assert_eq!(short.json()["due"], "59000000");
    }
}
