//! The table host: with `HOST_TABLES=1` the service key organises
//! test-token tables a person can join, one open at a time, and closes
//! each when it is over to get its rent back. `host_moves` is the pure
//! decision; the scheduler loop sends what it returns.
//!
//! The table's terms are defined here once, for the host that creates a
//! table and for the bots that decide whether a circle is one.

use chit::{circle::Terms, state::*};
use feed_kit::solana::Pubkey;
use serde_json::{json, Value};

use crate::spend::{Today, BOOK_KEPT, DELEGATION_RENT, FEE, TOKEN_ACCOUNT_RENT, VRF_FEE};

/// The hosted table: three seats (one person, two bots), two-minute rounds
/// that stay open the whole period, so a committed bid is revealed in the
/// last 30 s and a table takes about six minutes. `id` and `fill_deadline`
/// are set when a table is created. The app offers the same terms
/// (`mobile/core/chain.ts`).
pub const TABLE: Terms = Terms {
    id: 0,
    unit: 0,
    seats_max: 3,
    mode: MODE_AUCTION,
    sealing: SEALING_COMMIT_REVEAL,
    alt_index: NO_ALT,
    contribution_units: 10_000_000,
    stake: 5_000_000,
    period: 120,
    window: 120,
    on_time: 60,
    fill_deadline: 0,
    max_discount_bps: 3_000,
    late_bps: 500,
    holdback_bps: 2_000,
    holdback_new_bps: 5_000,
};

/// The terms of the table created at `now`.
pub fn table_terms(now: i64, fill_seconds: i64) -> Terms {
    Terms {
        id: now as u64,
        fill_deadline: now.saturating_add(fill_seconds),
        ..TABLE
    }
}

/// True for a circle on the table's terms. Bots pay only these, never a
/// stake or a contribution an organiser chose; the host counts only these
/// as its own.
pub fn is_table(circle: &Circle) -> bool {
    circle.practice()
        && circle.unit == TABLE.unit
        && circle.seats_max == TABLE.seats_max
        && circle.contribution_units == TABLE.contribution_units
        && circle.stake == TABLE.stake
        && circle.period == TABLE.period
        && circle.window == TABLE.window
        && circle.mode == TABLE.mode
        && circle.alt_index == TABLE.alt_index
}

/// The terms as `/status` shows them, under the app's names.
pub fn terms_json(fill_seconds: i64) -> Value {
    json!({
        "unit": TABLE.unit,
        "seatsMax": TABLE.seats_max,
        "mode": TABLE.mode,
        "sealing": TABLE.sealing,
        "altIndex": TABLE.alt_index,
        "contributionUnits": TABLE.contribution_units,
        "stake": TABLE.stake,
        "period": TABLE.period,
        "window": TABLE.window,
        "onTime": TABLE.on_time,
        "fillSeconds": fill_seconds,
        "maxDiscountBps": TABLE.max_discount_bps,
        "lateBps": TABLE.late_bps,
        "holdbackBps": TABLE.holdback_bps,
        "holdbackNewBps": TABLE.holdback_new_bps,
    })
}

/// What one table can take from the day's budget from `create_circle` to
/// `close_circle`. A table is created only with this much left, so one
/// that a person joined can also be started, paid and closed.
pub const TABLE_COST: u64 = (FEE + BOOK_KEPT)
    + (FEE + VRF_FEE)
    + (FEE + DELEGATION_RENT)
    + TABLE.seats_max as u64 * (FEE + TOKEN_ACCOUNT_RENT)
    + FEE;

/// The service key creates no table while it holds less than this: a table
/// locks about 0.087 SOL of rent and prefund until it closes.
pub const BALANCE_FLOOR: u64 = 120_000_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct HostPolicy {
    /// `HOST_TABLES`. Off, no table is created; the ones there are still
    /// run to their end and closed.
    pub enabled: bool,
    /// `HOST_MAX_RUNNING`: a table is created only while at most this many
    /// exist, so there are never more than this many and the open one.
    pub max_running: usize,
    /// `HOST_DAILY_CIRCLES`: tables created in one UTC day.
    pub daily_circles: u32,
    /// `HOST_DAILY_LAMPORTS`: what the service key spends on Solana in one
    /// UTC day.
    pub daily_lamports: u64,
    /// `HOST_FILL_SECONDS`: how long a table waits for its members.
    pub fill_seconds: i64,
    /// `HOST_CLOSE_AFTER_S`: how long a finished table stays readable.
    pub close_after_s: i64,
    pub balance_floor: u64,
}

impl Default for HostPolicy {
    fn default() -> Self {
        Self {
            enabled: false,
            max_running: 2,
            daily_circles: 20,
            daily_lamports: 60_000_000,
            // 30 days: an empty table that expired would be cancelled and
            // closed, and leave its book's rent behind for nothing.
            fill_seconds: 30 * 86_400,
            close_after_s: 600,
            balance_floor: BALANCE_FLOOR,
        }
    }
}

/// One known circle as the last pass read it on Solana.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Table {
    pub address: Pubkey,
    pub organiser: Pubkey,
    pub mint: Pubkey,
    /// On the table's terms (`is_table`).
    pub terms: bool,
    pub status: u8,
    pub seats: u8,
    pub seats_max: u8,
    pub fill_deadline: i64,
    pub delegated: bool,
    /// No receipt is owed more than it was paid.
    pub paid_up: bool,
    /// When the service first saw it closed.
    pub closed_since: Option<i64>,
    pub seal_nonce: [u8; 8],
    pub rounds: u8,
}

impl Table {
    /// The service key's own table.
    pub fn hosted(&self, key: &Pubkey) -> bool {
        self.organiser == *key && self.terms
    }

    /// Someone can still take a seat.
    pub fn open(&self, now: i64) -> bool {
        self.status == STATUS_FORMING && self.seats < self.seats_max && now <= self.fill_deadline
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HostMove {
    /// `create_circle` on [`table_terms`] at this time. The host takes no
    /// seat.
    Create { now: i64 },
    /// `close_circle`: the rent and what is left of the prefund return.
    Close { circle: Pubkey },
}

/// What the host does now. `circles` is every known circle; only those the
/// key organises on the table's terms count. `balance` is the key's on
/// Solana.
pub fn host_moves(
    now: i64,
    key: &Pubkey,
    circles: &[Table],
    today: &Today,
    balance: u64,
    policy: &HostPolicy,
) -> Vec<HostMove> {
    let hosted: Vec<&Table> = circles.iter().filter(|table| table.hosted(key)).collect();
    let mut moves: Vec<HostMove> = hosted
        .iter()
        .filter(|table| {
            let over = match table.status {
                STATUS_CANCELLED => true,
                STATUS_CLOSED => table
                    .closed_since
                    .is_some_and(|since| now.saturating_sub(since) >= policy.close_after_s),
                _ => false,
            };
            // The token program closes only an empty vault.
            over && !table.delegated && table.paid_up
        })
        .map(|table| HostMove::Close {
            circle: table.address,
        })
        .collect();
    let create = policy.enabled
        && !hosted.iter().any(|table| table.open(now))
        && hosted.len() <= policy.max_running
        && today.open
        && today.created < policy.daily_circles
        && today.spent.saturating_add(TABLE_COST) <= policy.daily_lamports
        && balance >= policy.balance_floor;
    if create {
        moves.push(HostMove::Create { now });
    }
    moves
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: i64 = 1_800_000_000;
    const KEY: Pubkey = [5; 32];
    const RICH: u64 = 500_000_000;

    fn policy() -> HostPolicy {
        HostPolicy {
            enabled: true,
            ..HostPolicy::default()
        }
    }

    const FRESH: Today = Today {
        created: 0,
        spent: 0,
        open: true,
    };

    /// A table of the host's, forming and empty.
    fn table(n: u8) -> Table {
        Table {
            address: [n; 32],
            organiser: KEY,
            mint: [9; 32],
            terms: true,
            status: STATUS_FORMING,
            seats: 0,
            seats_max: 3,
            fill_deadline: NOW + 1_000,
            delegated: false,
            paid_up: true,
            closed_since: None,
            seal_nonce: [0; 8],
            rounds: 0,
        }
    }

    fn running(n: u8) -> Table {
        Table {
            status: STATUS_ACTIVE,
            seats: 3,
            delegated: true,
            ..table(n)
        }
    }

    fn moves(circles: &[Table]) -> Vec<HostMove> {
        host_moves(NOW, &KEY, circles, &FRESH, RICH, &policy())
    }

    const CREATE: [HostMove; 1] = [HostMove::Create { now: NOW }];

    #[test]
    fn the_table_is_one_the_program_accepts() {
        let terms = table_terms(NOW, policy().fill_seconds);
        assert_eq!(terms.check(NOW), Ok(()));
        assert_eq!(
            (terms.id, terms.fill_deadline),
            (NOW as u64, NOW + 30 * 86_400)
        );
        assert_eq!(
            (terms.seats_max, terms.period, terms.window, terms.on_time),
            (3, 120, 120, 60)
        );
        // A bid is revealed in the last quarter of the window: 30 s.
        assert_eq!(terms.window / 4, 30);
        // The circle `create_circle` makes of them is a table; any other
        // stake, size or pace is not.
        // SAFETY: the program's account structs are plain integers.
        let mut circle: Box<Circle> = unsafe { Box::new(core::mem::zeroed()) };
        circle.flags = CIRCLE_PRACTICE;
        circle.unit = terms.unit;
        circle.seats_max = terms.seats_max;
        circle.mode = terms.mode;
        circle.alt_index = terms.alt_index;
        circle.contribution_units = terms.contribution_units;
        circle.stake = terms.stake;
        circle.period = terms.period;
        circle.window = terms.window;
        assert!(is_table(&circle));
        circle.flags = 0;
        assert!(!is_table(&circle));
        circle.flags = CIRCLE_PRACTICE;
        circle.seats_max = 5;
        assert!(!is_table(&circle));
        circle.seats_max = 3;
        circle.stake = u64::MAX;
        assert!(!is_table(&circle));
        assert_eq!(terms_json(60)["onTime"], 60);
        assert_eq!(terms_json(60)["fillSeconds"], 60);
        assert_eq!(TABLE_COST, 11_548_720);
    }

    #[test]
    fn the_host_creates_one_table_and_never_a_second_while_one_is_open() {
        assert_eq!(moves(&[]), CREATE);
        // Open, with no seat taken or with two: no other.
        let mut open = table(1);
        assert_eq!(moves(&[open]), []);
        open.seats = 2;
        assert_eq!(moves(&[open]), []);
        // Full (it starts next), or past its deadline: the next table.
        open.seats = 3;
        assert_eq!(moves(&[open]), CREATE);
        open.seats = 1;
        open.fill_deadline = NOW - 1;
        assert_eq!(moves(&[open]), CREATE);
        // Two running and no open one: a third. Three: no more.
        assert_eq!(moves(&[running(1), running(2)]), CREATE);
        assert_eq!(moves(&[running(1), running(2), running(3)]), []);
        // Off: none at all.
        let off = HostPolicy::default();
        assert_eq!(host_moves(NOW, &KEY, &[], &FRESH, RICH, &off), []);
    }

    #[test]
    fn the_host_stops_at_the_daily_cap_the_lamport_budget_and_the_balance_floor() {
        let policy = policy();
        let at = |today: Today, balance: u64| host_moves(NOW, &KEY, &[], &today, balance, &policy);
        // The 20th table of the day, and no 21st.
        let created = |created: u32| Today { created, ..FRESH };
        assert_eq!(at(created(19), RICH), CREATE);
        assert_eq!(at(created(20), RICH), []);
        // A table is created only with a whole table's cost left of the
        // day's lamports.
        let spent = |spent: u64| Today { spent, ..FRESH };
        let room = policy.daily_lamports - TABLE_COST;
        assert_eq!(at(spent(room), RICH), CREATE);
        assert_eq!(at(spent(room + 1), RICH), []);
        assert_eq!(at(spent(u64::MAX), RICH), []);
        // The ledger was missing: nothing today.
        let closed = Today {
            open: false,
            ..FRESH
        };
        assert_eq!(at(closed, RICH), []);
        // Below 0.12 SOL the key keeps what it has.
        assert_eq!(at(FRESH, BALANCE_FLOOR), CREATE);
        assert_eq!(at(FRESH, BALANCE_FLOOR - 1), []);
    }

    #[test]
    fn the_host_closes_only_paid_up_circles_after_the_linger() {
        let linger = policy().close_after_s;
        let closed = |since: Option<i64>| Table {
            status: STATUS_CLOSED,
            seats: 3,
            closed_since: since,
            ..table(1)
        };
        let close = HostMove::Close { circle: [1; 32] };
        // The open table keeps a new one from being made in these.
        let open = table(9);
        let moves = |table: Table| moves(&[table, open]);
        // Seen closed for ten minutes, everyone paid: closed.
        assert_eq!(moves(closed(Some(NOW - linger))), [close]);
        assert_eq!(moves(closed(Some(NOW - linger + 1))), []);
        assert_eq!(moves(closed(None)), []);
        // A receipt still owed, or the circle still delegated: not yet.
        let mut owed = closed(Some(NOW - linger));
        owed.paid_up = false;
        assert_eq!(moves(owed), []);
        let mut delegated = closed(Some(NOW - linger));
        delegated.delegated = true;
        assert_eq!(moves(delegated), []);
        // Running or forming: never.
        assert_eq!(moves(running(1)), []);
        // Cancelled: at once, when every deposit went back.
        let mut cancelled = table(1);
        cancelled.status = STATUS_CANCELLED;
        assert_eq!(moves(cancelled), [close]);
        cancelled.paid_up = false;
        assert_eq!(moves(cancelled), []);
    }

    #[test]
    fn only_the_keys_own_tables_count_or_are_closed() {
        // Someone else's open table, and one of the key's own on other
        // terms: the host still opens its table, and closes neither.
        let mut theirs = table(1);
        theirs.organiser = [6; 32];
        let mut custom = table(2);
        custom.terms = false;
        assert_eq!(moves(&[theirs, custom]), CREATE);
        theirs.status = STATUS_CANCELLED;
        custom.status = STATUS_CANCELLED;
        assert_eq!(moves(&[theirs, custom]), CREATE);
    }
}
