//! What the service key may spend on Solana, and when a send may be tried
//! again.
//!
//! * [`Ledger`]: one lamport budget for each UTC day, kept in a file so a
//!   restart cannot spend it twice. A file that is missing or unreadable
//!   counts as a budget already spent.
//! * [`Gate`]: a refused send waits, 15 s doubling to 15 min, for each
//!   circle and action; a sent one is not sent again while it can land.
//! * [`landing`] and [`landed_cost`]: only a transaction seen on Solana is
//!   charged to the budget, at what it took from the key.

use std::{
    collections::HashMap,
    io::Write as _,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

use feed_kit::solana::Pubkey;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::scheduler::rent_exempt;

/// One signature.
pub const FEE: u64 = 5_000;
/// What `start` pays MagicBlock's VRF queue, never returned.
pub const VRF_FEE: u64 = 505_000;
/// What `activate` leaves in the delegation program's accounts.
// ponytail: an estimate, used only to hold room in the budget while the
// transaction is in flight; the landed transaction is charged what it took.
pub const DELEGATION_RENT: u64 = 4_000_000;
/// A token account's rent, when `pay` has to create the member's.
pub const TOKEN_ACCOUNT_RENT: u64 = rent_exempt(165);
/// The emptied book `close_circle` leaves behind.
pub const BOOK_KEPT: u64 = rent_exempt(0);

/// A sent transaction can land only while its blockhash is recent (150
/// slots, about a minute); past this it never will.
pub const IN_FLIGHT: Duration = Duration::from_secs(120);

const DAY_S: u64 = 86_400;
const FILE: &str = "host.json";
const RECENT: usize = 20;
const FIRST_WAIT_S: u64 = 15;
const LONGEST_WAIT_S: u64 = 900;

/// A hosted table that ran to its end and was closed.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Finished {
    pub circle: String,
    pub rounds: u8,
    pub closed_at: u64,
    pub close_signature: String,
}

/// A transaction of the service key that was sent and has neither landed
/// nor expired. It is written down before anything else happens, so a
/// process that dies after a send still knows what it may have spent.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Flying {
    pub signature: String,
    /// The room it holds in the day's budget until it lands or expires.
    pub estimate: u64,
    pub sent_at: u64,
    pub kind: Kind,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Saved {
    /// Days since 1970, UTC.
    day: u64,
    /// Lamports the service key spent on Solana that day.
    spent: u64,
    /// Tables created that day.
    created: u32,
    /// The day's budget counts as spent: the file was missing or unreadable.
    closed: bool,
    recent: Vec<Finished>,
    flying: Vec<Flying>,
}

/// The day so far, as `host_moves` reads it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Today {
    pub created: u32,
    /// What landed, and what is in flight and may land.
    pub spent: u64,
    /// False when nothing may be spent today whatever `spent` says.
    pub open: bool,
}

pub struct Ledger {
    /// `None` in tests: nothing is written.
    file: Option<PathBuf>,
    budget: u64,
    saved: Saved,
    /// The last write failed: what is in memory would be lost by a restart,
    /// so nothing more is spent until a write succeeds.
    unsaved: bool,
}

impl Ledger {
    /// A ledger that lives only as long as the process.
    #[cfg(test)]
    pub fn memory(budget: u64) -> Self {
        Self {
            file: None,
            budget,
            saved: Saved::default(),
            unsaved: false,
        }
    }

    /// The ledger in `dir`. Never an error: a directory that holds
    /// something but no readable ledger gives a day with nothing left to
    /// spend. Only a directory that is empty, or not there yet, is a first
    /// start with the whole budget.
    pub fn open(dir: &Path, budget: u64, now: u64) -> Self {
        let file = dir.join(FILE);
        let first = match std::fs::read_dir(dir) {
            Ok(mut entries) => entries.next().is_none(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir_all(dir).is_ok()
            }
            Err(_) => false,
        };
        let today = now / DAY_S;
        let saved = if first {
            Saved {
                day: today,
                ..Saved::default()
            }
        } else {
            read(&file).unwrap_or_else(|| {
                tracing::warn!(
                    "host: no readable ledger in {}: nothing is spent until tomorrow (UTC)",
                    dir.display()
                );
                Saved {
                    day: today,
                    closed: true,
                    ..Saved::default()
                }
            })
        };
        let mut ledger = Self {
            file: Some(file),
            budget,
            saved,
            unsaved: false,
        };
        ledger.roll(now);
        ledger.save();
        ledger
    }

    /// A new UTC day starts with nothing spent. Also writes again what an
    /// earlier write could not.
    pub fn roll(&mut self, now: u64) {
        let today = now / DAY_S;
        if today > self.saved.day {
            self.saved = Saved {
                day: today,
                recent: std::mem::take(&mut self.saved.recent),
                // Still in flight: charged to the day it lands in.
                flying: std::mem::take(&mut self.saved.flying),
                ..Saved::default()
            };
            self.save();
        } else if self.unsaved {
            self.save();
        }
    }

    pub fn budget(&self) -> u64 {
        self.budget
    }

    /// Lamports of landed transactions today.
    pub fn spent(&self) -> u64 {
        self.saved.spent
    }

    /// Sent and neither landed nor expired.
    pub fn flying(&self) -> &[Flying] {
        &self.saved.flying
    }

    pub fn today(&self) -> Today {
        let held = self.saved.flying.iter().map(|sent| sent.estimate);
        Today {
            created: self.saved.created,
            spent: held.fold(self.saved.spent, u64::saturating_add),
            open: !self.saved.closed && !self.unsaved,
        }
    }

    /// True when `lamports` more stay inside the day's budget, with what
    /// landed and what is in flight.
    pub fn allows(&self, lamports: u64) -> bool {
        let today = self.today();
        today.open && today.spent.saturating_add(lamports) <= self.budget
    }

    /// A transaction is about to be sent: its estimate is held until it is
    /// settled. False, and nothing held, when that could not be written
    /// down; the transaction must then not be sent.
    pub fn sent(&mut self, sent: Flying) -> bool {
        self.saved.flying.push(sent);
        self.save();
        if self.unsaved {
            self.saved.flying.pop();
        }
        !self.unsaved
    }

    /// The transaction landed and took `lamports` from the service key
    /// (`Some`), or can no longer land (`None`). Only one that landed is
    /// charged.
    pub fn settle(&mut self, signature: &str, lamports: Option<u64>) {
        self.saved.flying.retain(|sent| sent.signature != signature);
        self.saved.spent = self.saved.spent.saturating_add(lamports.unwrap_or(0));
        self.save();
    }

    /// A table was created.
    pub fn created(&mut self) {
        self.saved.created = self.saved.created.saturating_add(1);
        self.save();
    }

    /// A table was closed after its last round. The newest is first.
    pub fn finished(&mut self, table: Finished) {
        self.saved.recent.insert(0, table);
        self.saved.recent.truncate(RECENT);
        self.save();
    }

    pub fn recent(&self) -> &[Finished] {
        &self.saved.recent
    }

    fn save(&mut self) {
        let Some(file) = &self.file else {
            return;
        };
        let text = serde_json::to_vec(&self.saved).expect("plain numbers and text");
        self.unsaved = match write_atomic(file, &text) {
            Ok(()) => false,
            Err(error) => {
                tracing::warn!("host: the ledger could not be written ({error}): spending stops");
                true
            }
        };
    }
}

fn read(file: &Path) -> Option<Saved> {
    serde_json::from_str(&std::fs::read_to_string(file).ok()?).ok()
}

/// The whole file or the old one, never half of it: written beside it,
/// flushed to disk, then renamed over it.
fn write_atomic(file: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let beside = file.with_extension("json.tmp");
    let mut out = std::fs::File::create(&beside)?;
    out.write_all(bytes)?;
    out.sync_all()?;
    std::fs::rename(&beside, file)?;
    // The rename itself, where the platform lets a directory be flushed.
    if let Some(dir) = file.parent().and_then(|dir| std::fs::File::open(dir).ok()) {
        let _ = dir.sync_all();
    }
    Ok(())
}

/// How long the `failures`-th refusal in a row waits: 15 s, doubling, at
/// most 15 min.
pub fn backoff(failures: u32) -> Duration {
    let doubled = FIRST_WAIT_S.saturating_mul(1u64 << failures.saturating_sub(1).min(10));
    Duration::from_secs(doubled.min(LONGEST_WAIT_S))
}

/// One action on Solana: the circle (or the account topped up), the
/// action's name, and the wallet and token it is for when one circle has
/// several (a `pay` for each receipt, a `join` for each bot).
pub type Slot = (Pubkey, &'static str, Pubkey, u8);

struct Wait {
    failures: u32,
    until: Instant,
    /// Sent and not yet seen to land or expire.
    flying: bool,
}

/// When each action may next be sent.
#[derive(Default)]
pub struct Gate {
    slots: HashMap<Slot, Wait>,
}

impl Gate {
    pub fn ready(&self, slot: &Slot, now: Instant) -> bool {
        self.slots.get(slot).is_none_or(|wait| now >= wait.until)
    }

    /// Sent, and still able to land.
    pub fn flying(&self, slot: &Slot, now: Instant) -> bool {
        self.slots
            .get(slot)
            .is_some_and(|wait| wait.flying && now < wait.until)
    }

    /// The send was refused, or the transaction failed or never landed.
    /// Returns how long the action now waits.
    pub fn fail(&mut self, slot: Slot, now: Instant) -> Duration {
        let wait = self.slots.entry(slot).or_insert(Wait {
            failures: 0,
            until: now,
            flying: false,
        });
        wait.failures = wait.failures.saturating_add(1);
        wait.flying = false;
        let pause = backoff(wait.failures);
        wait.until = now + pause;
        pause
    }

    /// Accepted by the RPC: not sent again for `hold`.
    pub fn sent(&mut self, slot: Slot, now: Instant, hold: Duration) {
        let wait = self.slots.entry(slot).or_insert(Wait {
            failures: 0,
            until: now,
            flying: true,
        });
        wait.flying = true;
        wait.until = now + hold;
    }

    /// Seen on Solana: the count of refusals starts again, and the action
    /// rests for `hold` (what it changed may take that long to show).
    pub fn landed(&mut self, slot: Slot, now: Instant, hold: Duration) {
        if hold.is_zero() {
            self.slots.remove(&slot);
        } else {
            self.slots.insert(
                slot,
                Wait {
                    failures: 0,
                    until: now + hold,
                    flying: false,
                },
            );
        }
    }

    /// The circle is gone: so is everything remembered about it.
    pub fn forget(&mut self, circle: &Pubkey) {
        self.slots.retain(|slot, _| slot.0 != *circle);
    }
}

/// What became of a sent transaction.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Landing {
    /// Not seen yet, and it still can land.
    Waiting,
    /// Never landed: nothing was paid.
    Expired,
    /// Landed and failed: the fee was paid.
    Failed,
    Landed,
}

/// Reads one entry of `getSignatureStatuses`, `age` after the send.
pub fn landing(status: &Value, age: Duration) -> Landing {
    let confirmed = matches!(
        status["confirmationStatus"].as_str(),
        Some("confirmed" | "finalized")
    );
    match (status.is_null() || !confirmed, age >= IN_FLIGHT) {
        (true, false) => Landing::Waiting,
        (true, true) => Landing::Expired,
        (false, _) if status["err"].is_null() => Landing::Landed,
        (false, _) => Landing::Failed,
    }
}

/// What a transaction of the service key is, for what it is charged.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum Kind {
    Plain,
    /// `create_circle`: the rent and the prefund come back at
    /// `close_circle`, all but the emptied book.
    Create {
        circle: Pubkey,
    },
    /// `close_circle`: what comes back is not income. `rounds` is set for
    /// a table that ran to its end.
    Close {
        circle: Pubkey,
        rounds: Option<u8>,
    },
    /// `pay`, for a receipt owed `owed` in total at the time.
    Pay {
        owed: u64,
    },
}

/// The fee payer's side of a landed transaction (`getTransaction`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Measured {
    pub fee: u64,
    pub before: u64,
    pub after: u64,
}

/// What a landed transaction is charged to the day's budget: what left the
/// service key, less what `close_circle` returns. `estimate` stands in
/// when the transaction could not be read.
pub fn landed_cost(kind: &Kind, estimate: u64, measured: Option<Measured>) -> u64 {
    let fee = measured.map_or(FEE, |m| m.fee);
    match (kind, measured) {
        (Kind::Create { .. }, _) => fee.saturating_add(BOOK_KEPT),
        (Kind::Close { .. }, _) => fee,
        (_, Some(m)) => m.before.saturating_sub(m.after).max(m.fee),
        (_, None) => estimate,
    }
}

/// Reads `getTransaction` (JSON encoding): the fee payer is account 0.
pub fn measured(transaction: &Value) -> Option<Measured> {
    let meta = &transaction["meta"];
    Some(Measured {
        fee: meta["fee"].as_u64()?,
        before: meta["preBalances"][0].as_u64()?,
        after: meta["postBalances"][0].as_u64()?,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    const NOW: u64 = 20_000 * DAY_S + 100;

    /// A directory of this test's own, removed when it ends.
    pub struct Dir(pub PathBuf);

    impl Dir {
        pub fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("chitd-{name}-{}", rand::random::<u64>()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_missing_ledger_fails_closed() {
        // First start: the directory is empty, or not there yet.
        let dir = Dir::new("ledger");
        for place in [dir.0.clone(), dir.0.join("not/made/yet")] {
            let mut ledger = Ledger::open(&place, 1_000, NOW);
            assert_eq!(
                ledger.today(),
                Today {
                    created: 0,
                    spent: 0,
                    open: true
                }
            );
            assert!(ledger.allows(1_000) && !ledger.allows(1_001));
            ledger.settle("landed", Some(400));
        }
        // The file is gone but the directory is not empty: the day's
        // budget counts as spent, through a restart too.
        std::fs::remove_file(dir.0.join(FILE)).unwrap();
        for _ in 0..2 {
            let ledger = Ledger::open(&dir.0, 1_000, NOW + 60);
            assert!(!ledger.today().open && !ledger.allows(0));
        }
        // The next UTC day it opens again.
        let ledger = Ledger::open(&dir.0, 1_000, NOW + DAY_S);
        assert!(ledger.today().open && ledger.allows(1_000));

        // Unreadable is the same as missing.
        std::fs::write(dir.0.join(FILE), "{\"day\":").unwrap();
        let ledger = Ledger::open(&dir.0, 1_000, NOW + DAY_S);
        assert!(!ledger.today().open && !ledger.allows(0));
    }

    #[test]
    fn the_ledger_survives_a_restart_and_starts_again_each_utc_day() {
        let dir = Dir::new("restart");
        let table = |n: u8| Finished {
            circle: format!("circle{n}"),
            rounds: 3,
            closed_at: NOW,
            close_signature: format!("signature{n}"),
        };
        let mut ledger = Ledger::open(&dir.0, 1_000, NOW);
        ledger.settle("landed", Some(300));
        ledger.created();
        for n in 0..25 {
            ledger.finished(table(n));
        }
        assert!(!dir.0.join("host.json.tmp").exists(), "renamed into place");

        let mut again = Ledger::open(&dir.0, 1_000, NOW + 5);
        assert_eq!(
            again.today(),
            Today {
                created: 1,
                spent: 300,
                open: true
            }
        );
        assert!(again.allows(700) && !again.allows(701));
        // The last 20, newest first.
        assert_eq!(again.recent().len(), 20);
        assert_eq!(again.recent()[0], table(24));
        // A clock that steps back does not hand the budget out again.
        again.roll(NOW - DAY_S);
        assert_eq!(again.today().spent, 300);
        // Midnight UTC: nothing spent, the finished tables kept.
        again.roll(NOW + DAY_S);
        assert_eq!(
            again.today(),
            Today {
                created: 0,
                spent: 0,
                open: true
            }
        );
        assert_eq!(Ledger::open(&dir.0, 1_000, NOW + DAY_S).recent().len(), 20);
    }

    #[test]
    fn a_ledger_that_cannot_be_written_stops_spending() {
        let dir = Dir::new("unwritable");
        let mut ledger = Ledger::open(&dir.0, 1_000, NOW);
        assert!(ledger.allows(1));
        // The file's place is taken by a directory: the rename fails.
        std::fs::remove_file(dir.0.join(FILE)).unwrap();
        std::fs::create_dir_all(dir.0.join(FILE).join("in-the-way")).unwrap();
        assert!(!ledger.sent(flying("a", 10)));
        assert!(!ledger.today().open && !ledger.allows(0));
        // Written again at the next pass once it can be.
        std::fs::remove_dir_all(dir.0.join(FILE)).unwrap();
        ledger.roll(NOW + 1);
        assert!(ledger.allows(1_000) && ledger.flying().is_empty());
        assert!(ledger.sent(flying("a", 10)));
        assert!(ledger.allows(990) && !ledger.allows(991));
    }

    fn flying(signature: &str, estimate: u64) -> Flying {
        Flying {
            signature: signature.to_string(),
            estimate,
            sent_at: NOW,
            kind: Kind::Create { circle: [4; 32] },
        }
    }

    #[test]
    fn what_is_in_flight_holds_room_until_it_lands_or_expires() {
        let dir = Dir::new("flying");
        let mut ledger = Ledger::open(&dir.0, 1_000, NOW);
        assert!(ledger.sent(flying("a", 300)) && ledger.sent(flying("b", 200)));
        // Held, not spent.
        assert_eq!((ledger.spent(), ledger.today().spent), (0, 500));
        assert!(ledger.allows(500) && !ledger.allows(501));
        // The process dies before either is settled: the next one still
        // holds the room, and knows what each transaction was.
        let mut again = Ledger::open(&dir.0, 1_000, NOW + 30);
        assert_eq!(again.flying(), [flying("a", 300), flying("b", 200)]);
        assert!(!again.allows(501));
        // One never lands: nothing is charged. The other took 120.
        again.settle("a", None);
        again.settle("b", Some(120));
        assert_eq!((again.spent(), again.today().spent), (120, 120));
        assert!(again.flying().is_empty() && again.allows(880) && !again.allows(881));
        // In flight over midnight: charged to the day it lands in.
        assert!(again.sent(flying("c", 50)));
        again.roll(NOW + DAY_S);
        assert_eq!((again.spent(), again.today().spent), (0, 50));
        again.settle("c", Some(40));
        assert_eq!(again.spent(), 40);
        // Valid JSON that is not a whole ledger is unreadable too.
        std::fs::write(dir.0.join(FILE), r#"{"day":20000,"spent":7}"#).unwrap();
        assert!(!Ledger::open(&dir.0, 1_000, NOW).today().open);
    }

    #[test]
    fn a_refused_send_waits_15_s_doubling_to_15_min() {
        let waits: Vec<u64> = (1..=9).map(|n| backoff(n).as_secs()).collect();
        assert_eq!(waits, [15, 30, 60, 120, 240, 480, 900, 900, 900]);
        assert_eq!(backoff(u32::MAX).as_secs(), 900);

        let slot: Slot = ([1; 32], "start", [0; 32], 0);
        let other: Slot = ([2; 32], "start", [0; 32], 0);
        let (mut gate, t0) = (Gate::default(), Instant::now());
        let s = Duration::from_secs;
        assert!(gate.ready(&slot, t0));
        assert_eq!(gate.fail(slot, t0), s(15));
        assert!(!gate.ready(&slot, t0 + s(14)) && gate.ready(&slot, t0 + s(15)));
        // Another circle's action is not held back.
        assert!(gate.ready(&other, t0));
        assert_eq!(gate.fail(slot, t0 + s(15)), s(30));
        assert!(!gate.ready(&slot, t0 + s(44)) && gate.ready(&slot, t0 + s(45)));

        // Accepted: in flight, and not sent again while it can land. One
        // that never lands waits longer still.
        gate.sent(slot, t0 + s(45), IN_FLIGHT);
        assert!(gate.flying(&slot, t0 + s(46)) && !gate.ready(&slot, t0 + s(46)));
        assert_eq!(gate.fail(slot, t0 + s(165)), s(60));
        assert!(!gate.flying(&slot, t0 + s(166)));

        // Landed: the count starts again.
        gate.landed(slot, t0 + s(300), Duration::ZERO);
        assert!(gate.ready(&slot, t0 + s(300)));
        assert_eq!(gate.fail(slot, t0 + s(300)), s(15));
        gate.landed(slot, t0 + s(400), s(120));
        assert!(!gate.ready(&slot, t0 + s(519)) && gate.ready(&slot, t0 + s(520)));
        gate.fail(other, t0);
        gate.forget(&other.0);
        assert!(gate.ready(&other, t0));
    }

    #[test]
    fn only_a_landed_transaction_is_charged_and_at_what_it_took() {
        let young = Duration::from_secs(5);
        assert_eq!(landing(&Value::Null, young), Landing::Waiting);
        assert_eq!(landing(&Value::Null, IN_FLIGHT), Landing::Expired);
        let seen = |level: &str, err: Value| json!({"confirmationStatus": level, "err": err});
        assert_eq!(
            landing(&seen("processed", Value::Null), young),
            Landing::Waiting
        );
        assert_eq!(
            landing(&seen("confirmed", Value::Null), young),
            Landing::Landed
        );
        assert_eq!(
            landing(&seen("finalized", Value::Null), IN_FLIGHT),
            Landing::Landed
        );
        assert_eq!(
            landing(
                &seen("confirmed", json!({"InstructionError": [0, "Custom"]})),
                young
            ),
            Landing::Failed
        );

        let took = |before: u64, after: u64| {
            measured(
                &json!({"meta": {"fee": 5_000, "preBalances": [before, 7], "postBalances": [after, 9]}}),
            )
        };
        assert_eq!(measured(&json!({"meta": null})), None);
        // `start`: the fee and the VRF's price, as measured.
        assert_eq!(
            landed_cost(&Kind::Plain, 1, took(1_000_000, 490_000)),
            510_000
        );
        // Not readable: the estimate.
        assert_eq!(landed_cost(&Kind::Plain, 510_000, None), 510_000);
        // A table's rent and prefund come back when it closes: only the
        // fee and the emptied book are spent.
        let circle = [3; 32];
        assert_eq!(
            landed_cost(&Kind::Create { circle }, 0, took(200_000_000, 113_300_000)),
            5_000 + 890_880
        );
        // What comes back is not income.
        let close = Kind::Close {
            circle,
            rounds: Some(3),
        };
        assert_eq!(landed_cost(&close, 0, took(10, 85_000_000)), 5_000);
        // A `pay` that had to create the token account.
        assert_eq!(
            landed_cost(&Kind::Pay { owed: 1 }, 0, took(3_000_000, 955_720)),
            5_000 + TOKEN_ACCOUNT_RENT
        );
    }
}
