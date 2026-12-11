#![cfg(feature = "runtime-tests")]
//! Seeded random walk over one circle from its first deposit to its last
//! payout: deposits in both tokens, credits, payments by hand, sealed bids,
//! price moves, rounds opening and settling, withdrawals, payouts, and
//! rollup resets. After every step the vault of each token must hold
//! exactly what the circle owes:
//!
//! * conservation: vault = every member's claim (balance, held payout,
//!   stake, requested and unpaid withdrawals, deposits not yet credited)
//!   + the pot and its remainder + what is left of each guarantee;
//! * no part of a claim is negative, so nobody was paid what others own;
//! * the circle's own ledger balances (`round::ledger`).
//!
//! Payouts read the mainnet copy of the circle: its bytes as of the last
//! commit that landed, owned by the delegation program. The program commits
//! after a settlement, a seat's first withdrawal request of the round and
//! the finish; the walk lets a commit land late or not at all. A reset puts
//! the circle back to the mainnet copy and empties the rollup-only accounts.
//!
//! At the end the circle is finished and everyone is paid: both vaults
//! must be empty to the atom.

mod common;
use common::*;
use std::collections::HashMap;

const STEPS: usize = 320;

struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        // SplitMix64.
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
    fn chance(&mut self, percent: u64) -> bool {
        self.below(100) < percent
    }
}

/// How a member behaves.
#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// Funds every round up front.
    Reliable,
    /// Deposits now and then.
    Sporadic,
    /// Pays until it wins, then takes everything out.
    Walker,
    /// Holds only the other token.
    AltOnly,
}

#[derive(Default, Debug)]
struct Stats {
    deposits: usize,
    hand_payments: usize,
    bids: usize,
    reveals: usize,
    settled: usize,
    forced: usize,
    covered: usize,
    defaults: usize,
    dividends: usize,
    alt_pots: usize,
    withdrawals: usize,
    payouts: usize,
    late_commits: usize,
    resets: usize,
    paid_out: u128,
}

struct Walk {
    world: World,
    rng: Rng,
    c: Address,
    members: Vec<Keypair>,
    kinds: Vec<Kind>,
    guarantor: Option<Keypair>,
    /// The mainnet copy of the circle: the last commit that landed.
    l1: Vec<u8>,
    /// A commit the rollup scheduled that has not landed yet.
    pending: Option<Vec<u8>>,
    /// Commitments of the open round: seat -> (discount, salt).
    bids: HashMap<u8, (u16, [u8; 32])>,
    unit_px: i64,
    alt_px: i64,
    alt_refused: bool,
    tee: bool,
    stats: Stats,
}

impl Walk {
    fn new(seed: u64) -> Self {
        let mut rng = Rng(seed);
        let mut world = World::local();
        let tee = seed % 5 == 4;
        let seats = 3 + rng.below(6) as u8;
        let t = Terms {
            seats_max: seats,
            mode: if rng.chance(15) {
                MODE_LOTTERY
            } else {
                MODE_AUCTION
            },
            sealing: if tee {
                SEALING_TEE
            } else {
                SEALING_COMMIT_REVEAL
            },
            alt_index: 0,
            stake: [0, 20 * ONE, 50 * ONE, 150 * ONE][rng.below(4) as usize],
            max_discount_bps: [0, 500, 3_000, 4_000][rng.below(4) as usize],
            late_bps: [0, 500, 2_000][rng.below(3) as usize],
            holdback_bps: [0, 2_000, 10_000][rng.below(3) as usize],
            holdback_new_bps: [0, 5_000, 10_000][rng.below(3) as usize],
            ..terms(1, world.now())
        };
        let (c, members) = world.forming(&t, USDC, 100_000 * ONE);
        for member in &members {
            world.env.mint_to(&ALT, &member.pubkey(), 10_000_000 * ONE);
        }
        let kinds: Vec<Kind> = (0..seats)
            .map(|_| match rng.below(10) {
                0..=3 => Kind::Reliable,
                4..=6 => Kind::Sporadic,
                7..=8 => Kind::Walker,
                _ => Kind::AltOnly,
            })
            .collect();
        // Some wallets joined with a finished circle behind them.
        let mut circle = world.circle(&c);
        for seat in circle.seat.iter_mut().take(seats as usize) {
            seat.tier = rng.below(2) as u8;
        }
        world.put_circle(&c, &circle);
        let guarantor = rng.chance(60).then(|| {
            let guarantor = world.wallet(100_000 * ONE);
            let seat = rng.below(seats as u64) as u8;
            let amount = (1 + rng.below(300)) * ONE;
            world.guarantee(&guarantor, &c, seat, amount).unwrap();
            guarantor
        });
        let mut draw_seed = [0u8; 32];
        draw_seed[..8].copy_from_slice(&rng.next().to_le_bytes());
        world.start(&c, draw_seed).unwrap();
        world.activate(&c).unwrap();
        world.seal(&c).unwrap();
        let l1 = world.env.data(&c);
        let mut walk = Self {
            world,
            rng,
            c,
            members,
            kinds,
            guarantor,
            l1,
            pending: None,
            bids: HashMap::new(),
            unit_px: USD_PX,
            alt_px: ALT_PX,
            alt_refused: false,
            tee,
            stats: Stats::default(),
        };
        // Reliable members fund the whole circle before it starts.
        for i in 0..walk.members.len() {
            if walk.kinds[i] == Kind::Reliable {
                walk.deposit(i, 0, (seats as u64 + 2) * 110 * ONE);
            }
        }
        walk
    }

    fn deposit(&mut self, i: usize, k: u8, amount: u64) {
        let member = self.members[i].insecure_clone();
        self.world
            .deposit(&member, &self.c, k, amount)
            .expect("deposit");
        self.stats.deposits += 1;
    }

    /// The rollup scheduled a commit of the circle as it is now.
    fn commit(&mut self) {
        self.pending = Some(self.world.env.data(&self.c));
        if self.rng.chance(75) {
            self.land();
        } else {
            self.stats.late_commits += 1;
        }
    }

    fn land(&mut self) {
        if let Some(bytes) = self.pending.take() {
            self.l1 = bytes;
        }
    }

    /// `pay` on mainnet, against the mainnet copy of the circle.
    fn pay(&mut self, wallet: &Address, k: u8) {
        let c = self.c;
        let live = self.world.env.data(&c);
        let before = self.world.balance(&c, wallet, k);
        self.world.env.set_data(c, self.l1.clone());
        self.world.env.set_owner(c, DELEGATION_PROGRAM);
        self.world
            .pay(&c, wallet, k)
            .expect("pay from the committed copy never fails");
        self.world.env.set_owner(c, ID);
        self.world.env.set_data(c, live);
        let paid = self.world.balance(&c, wallet, k) - before;
        if paid > 0 {
            self.stats.payouts += 1;
            self.stats.paid_out += u128::from(paid);
        }
    }

    /// The rollup lost its state: the circle is what mainnet has, the
    /// rollup-only accounts are new, and no bid survives.
    fn reset(&mut self) {
        let c = self.c;
        self.pending = None;
        self.world.env.set_data(c, self.l1.clone());
        let mut state = self.world.live(&c);
        (state.round, state.due, state.alt_px) = (0, 0, 0);
        let live = self.world.live_of(&c);
        self.world.env.set_data(live, bytes_of(&state));
        let mut state = self.world.book(&c);
        state.round = 0;
        state.count = 0;
        state.entries = [Entry::EMPTY; MAX_SEATS];
        self.world.env.set_data(book(&c), bytes_of(&state));
        self.bids.clear();
        self.stats.resets += 1;
    }

    /// Posts the walk's prices; a post the program refuses (too large a
    /// move after a long silence) leaves the old value in place.
    fn post(&mut self) {
        let flags = if self.alt_refused { REF_REFUSE } else { 0 };
        if self.world.post(UNIT_USD as u8, self.unit_px, 0).is_err() {
            self.unit_px = self.world.env.get::<Ref>(&self.world.reference()).slots[0]
                .px
                .value;
        }
        if self
            .world
            .post(UNIT_SLOTS as u8, self.alt_px, flags)
            .is_err()
        {
            self.alt_px = self.world.env.get::<Ref>(&self.world.reference()).slots[UNIT_SLOTS]
                .px
                .value;
        }
    }

    fn move_prices(&mut self) {
        let step = |rng: &mut Rng, px: i64, base: i64| {
            let moved = px + px / 400 * (rng.below(3) as i64 - 1);
            moved.clamp(base / 2, base * 2)
        };
        self.unit_px = step(&mut self.rng, self.unit_px, USD_PX);
        self.alt_px = step(&mut self.rng, self.alt_px, ALT_PX);
    }

    /// Moves the clock, usually posts, and ticks. Returns true when the
    /// tick settled a round.
    fn advance(&mut self, seconds: i64) -> bool {
        let c = self.c;
        self.world.env.set_time(self.world.now() + seconds);
        if self.rng.chance(90) {
            self.post();
        }
        let before = self.world.circle(&c);
        // A tick fails only on a stale reference; then nothing changed.
        if let Err(error) = self.world.tick(&c) {
            assert!(
                error.contains(&code(Error::StaleRef)),
                "tick failed for another reason: {error}"
            );
            return false;
        }
        let after = self.world.circle(&c);
        let opened = after.phase == PHASE_OPEN
            && (before.phase != PHASE_OPEN || after.round_open_at != before.round_open_at);
        if opened {
            self.bids.clear();
        }
        if before.phase != PHASE_OPEN || after.phase == PHASE_OPEN {
            return false;
        }
        // A round was settled.
        self.bids.clear();
        self.stats.settled += 1;
        let winner = &after.seat[after.last_winner as usize];
        assert_eq!(winner.won, before.round, "the winner won this round");
        assert_eq!(
            before.seat[after.last_winner as usize].won, 0,
            "and had not won before"
        );
        if winner.flags & SEAT_FORCED != 0
            && before.seat[after.last_winner as usize].flags & SEAT_FORCED == 0
        {
            self.stats.forced += 1;
        }
        if after.last_discount_bps > 0 {
            self.stats.dividends += 1;
        }
        if before.pot[1] > 0 {
            self.stats.alt_pots += 1;
        }
        for (old, new) in before.seat.iter().zip(after.seat.iter()) {
            self.stats.covered += usize::from(new.covered > old.covered);
            self.stats.defaults +=
                usize::from(new.status == SEAT_DEFAULTED && old.status == SEAT_ACTIVE);
        }
        self.commit();
        true
    }

    fn step(&mut self) {
        let c = self.c;
        let i = self.rng.below(self.members.len() as u64) as usize;
        let member = self.members[i].insecure_clone();
        let wallet = member.pubkey();
        let circle = self.world.circle(&c);
        let seat = circle.seat[circle.seat_of(&wallet.to_bytes()).unwrap()];
        let index = self.world.seat_index(&c, &wallet);
        match self.rng.below(100) {
            0..=13 => match self.kinds[i] {
                Kind::Reliable => {}
                Kind::Sporadic => {
                    let amount = (1 + self.rng.below(260)) * ONE;
                    self.deposit(i, 0, amount);
                }
                Kind::Walker if seat.won == 0 => self.deposit(i, 0, 110 * ONE),
                Kind::Walker => {}
                Kind::AltOnly => {
                    let amount = (2_000 + self.rng.below(7_000)) * ONE;
                    self.deposit(i, 1, amount);
                }
            },
            14..=22 => {
                self.world.credit(&c, &wallet).expect("credit");
            }
            23..=31 => {
                let k = if self.kinds[i] == Kind::AltOnly { 1 } else { 0 };
                if self.world.pay_due(&member, &c, k).is_ok() {
                    self.stats.hand_payments += 1;
                }
            }
            32..=45 => {
                let discount = self.rng.below(u64::from(circle.max_discount_bps) + 40) as u16;
                if self.tee {
                    if self.world.plain_bid(&member, &c, discount).is_ok() {
                        self.stats.bids += 1;
                    }
                } else {
                    let mut salt = [0u8; 32];
                    salt[..8].copy_from_slice(&self.rng.next().to_le_bytes());
                    let commit = commitment(discount, &salt, index);
                    if self
                        .world
                        .commit_bid_as(&member, &c, index, commit, None)
                        .is_ok()
                    {
                        self.bids.insert(index, (discount, salt));
                        self.stats.bids += 1;
                    }
                }
            }
            46..=55 => {
                // Whoever committed reveals, if it is time.
                let seats: Vec<u8> = self.bids.keys().copied().collect();
                for seat in seats {
                    let (discount, salt) = self.bids[&seat];
                    // Members joined in order: seat `i` is member `i`.
                    let owner = self.members[seat as usize].insecure_clone();
                    if self
                        .world
                        .reveal_bid_as(&owner, &c, seat, discount, salt, None)
                        .is_ok()
                    {
                        self.bids.remove(&seat);
                        self.stats.reveals += 1;
                    }
                }
            }
            56..=75 => {
                let seconds = 1 + self.rng.below(160) as i64;
                self.advance(seconds);
            }
            76..=84 => {
                let k = self.rng.below(2) as u8;
                let free = seat.bal[k as usize];
                // A walker takes everything once it has won; the others a part.
                let amount = match (self.kinds[i], seat.won) {
                    (Kind::Walker, 1..) => free,
                    _ if free > 0 => 1 + self.rng.below(free),
                    _ => 1,
                };
                if self.world.withdraw(&member, &c, k, amount).is_ok() {
                    self.stats.withdrawals += 1;
                    // Only a seat's first withdrawal of the round commits;
                    // the next commit carries the others.
                    if seat.flags & SEAT_WITHDREW == 0 {
                        self.commit();
                    }
                }
            }
            85..=92 => {
                let k = self.rng.below(2) as u8;
                self.pay(&wallet, k);
                if let Some(guarantor) = &self.guarantor {
                    let g = guarantor.pubkey();
                    self.pay(&g, 0);
                }
            }
            93..=94 => self.land(),
            95..=96 => self.reset(),
            97 => {
                self.alt_refused = !self.alt_refused;
            }
            _ => self.move_prices(),
        }
    }

    /// The conservation check, per token.
    fn check(&self, step: usize) {
        let c = self.c;
        let circle = self.world.circle(&c);
        let mainnet: Circle = read(&self.l1);
        for k in 0..TOKENS {
            let (held, owed_side) = ledger(&circle, k);
            assert_eq!(
                held, owed_side,
                "step {step}, token {k}: the circle's ledger"
            );
            let mut total = u128::from(circle.pot[k]) + u128::from(circle.carry[k]);
            for member in &self.members {
                let wallet = member.pubkey();
                let state = self.world.receipt(&c, &wallet);
                let seat = &circle.seat[state.seat as usize];
                assert_eq!(seat.member, wallet.to_bytes());
                assert!(
                    seat.credited[k] <= state.deposited[k],
                    "step {step}, token {k}: credited more than was deposited"
                );
                // While the circle runs a member is paid only what its seat
                // released. Once it is closed nothing credits a deposit any
                // more, so one the rollup never saw is paid back as well.
                let uncredited = state.deposited[k] - seat.credited[k];
                let released = if circle.status == STATUS_CLOSED {
                    seat.withdrawn[k] + uncredited
                } else {
                    seat.withdrawn[k]
                };
                assert!(
                    state.paid[k] <= released,
                    "step {step}, token {k}: paid {} of {released} released",
                    state.paid[k]
                );
                assert!(
                    state.paid[k] <= owed(&mainnet, &state, k),
                    "step {step}, token {k}: paid more than mainnet knows of"
                );
                total += u128::from(seat.bal[k])
                    + u128::from(seat.held[k])
                    + u128::from(seat.withdrawn[k] + uncredited - state.paid[k]);
                if k == 0 {
                    total += u128::from(seat.stake) + u128::from(seat.guarantee);
                }
            }
            if let Some(guarantor) = &self.guarantor {
                let state = self.world.receipt(&c, &guarantor.pubkey());
                let seat = &circle.seat[state.seat as usize];
                if k == 0 {
                    assert!(
                        state.paid[0] <= seat.guarantee,
                        "step {step}: a guarantor was paid more than is left"
                    );
                    total -= u128::from(state.paid[0]);
                } else {
                    assert_eq!(state.paid[k], 0);
                }
            }
            assert_eq!(
                u128::from(self.world.vault_balance(&c, k as u8)),
                total,
                "step {step}, token {k}: conservation"
            );
        }
    }

    /// Runs the remaining rounds, finishes, pays everyone, and checks that
    /// nothing is left anywhere.
    fn finish(&mut self) {
        let c = self.c;
        let mut guard = 0;
        while self.world.circle(&c).phase != PHASE_DONE {
            let circle = self.world.circle(&c);
            let next = if circle.phase == PHASE_OPEN {
                closes_at(&circle)
            } else {
                opens_at(&circle)
            };
            let wait = (next - self.world.now()).max(1);
            // A stale reference only delays a round.
            self.alt_refused = false;
            self.advance(wait);
            self.check(STEPS + guard);
            guard += 1;
            assert!(guard < 400, "the circle does not end");
        }
        let circle = self.world.circle(&c);
        let seats = circle.rounds as usize;
        let mut won: Vec<u8> = circle.seat[..MAX_SEATS]
            .iter()
            .filter(|seat| seat.status != SEAT_VACANT)
            .map(|seat| seat.won)
            .collect();
        won.sort();
        assert_eq!(
            won,
            (1..=seats as u8).collect::<Vec<u8>>(),
            "each seat won exactly one round"
        );
        assert!(
            circle
                .seat
                .iter()
                .all(|seat| seat.status != SEAT_DEFAULTED || seat.won != 0),
            "only a seat that had won can default"
        );

        self.world.finish(&c).expect("finish");
        self.commit();
        self.land();
        self.check(STEPS + guard);
        self.pay_everyone_and_close(STEPS + guard + 1);
    }

    /// Stops the circle where it is: no value is posted any more, and once
    /// it has stalled anyone's `finish` unwinds it. Then everyone is paid
    /// and nothing is left, as at the end of a whole circle. False when the
    /// circle had already played its last round.
    fn unwind(&mut self, step: usize) -> bool {
        let c = self.c;
        let circle = self.world.circle(&c);
        if circle.phase == PHASE_DONE {
            return false;
        }
        self.world
            .env
            .set_time(stalled_at(&circle).max(self.world.now()));
        self.world
            .finish(&c)
            .expect("finish unwinds a stalled circle");
        assert!(self.world.circle(&c).unwound());
        self.commit();
        self.land();
        self.check(step);
        self.pay_everyone_and_close(step + 1);
        true
    }

    /// Pays every wallet what the closed circle owes, checks both vaults are
    /// empty to the atom and every receipt has exactly its due, and closes.
    fn pay_everyone_and_close(&mut self, step: usize) {
        let c = self.c;
        let mut wallets: Vec<Address> = self.members.iter().map(|m| m.pubkey()).collect();
        wallets.extend(self.guarantor.as_ref().map(|g| g.pubkey()));
        for wallet in &wallets {
            for k in 0..TOKENS as u8 {
                self.pay(wallet, k);
            }
        }
        self.check(step);
        let closed = self.world.circle(&c);
        for k in 0..TOKENS {
            assert_eq!(
                self.world.vault_balance(&c, k as u8),
                0,
                "token {k}: the vault is empty to the atom"
            );
            // Everyone has exactly what the closed circle says.
            for wallet in &wallets {
                let state = self.world.receipt(&c, wallet);
                assert_eq!(state.paid[k], owed(&closed, &state, k));
            }
        }
        // And the circle closes: no token account refuses.
        for seat in 0..MAX_SEATS as u8 {
            if closed.seat[seat as usize].status != SEAT_VACANT {
                self.world.record_seat(&c, seat).expect("record");
            }
        }
        let organiser = self.members[0].insecure_clone();
        self.world
            .close_circle_as(&organiser, &c)
            .expect("close_circle");
    }
}

fn run(seed: u64) -> Stats {
    let mut walk = Walk::new(seed);
    walk.check(0);
    for step in 1..=STEPS {
        walk.step();
        walk.check(step);
    }
    walk.finish();
    walk.stats
}

/// A circle that stalls part way through (no more reference values) and is
/// unwound by `finish`: the vaults still cover every claim, and empty to the
/// atom once everyone is paid.
#[test]
fn a_stalled_circle_unwinds_to_the_atom_across_random_histories() {
    let mut unwound = 0;
    for seed in [5u64, 6, 8, 11, 13, 21, 34, 55] {
        let mut walk = Walk::new(seed);
        walk.check(0);
        let steps = 20 + (seed as usize * 7) % 100;
        for step in 1..=steps {
            walk.step();
            walk.check(step);
        }
        if walk.unwind(steps + 1) {
            unwound += 1;
        } else {
            walk.finish();
        }
        println!("seed {seed}: {steps} steps, {:?}", walk.stats);
    }
    assert!(
        unwound >= 6,
        "{unwound} of 8 stalled before their last round"
    );
}

#[test]
fn the_vaults_cover_every_claim_across_random_histories() {
    let mut total = Stats::default();
    for seed in [1u64, 2, 3, 4, 7, 9, 42, 99, 1234, 0xC417] {
        let stats = run(seed);
        println!("seed {seed}: {stats:?}");
        total.deposits += stats.deposits;
        total.hand_payments += stats.hand_payments;
        total.bids += stats.bids;
        total.reveals += stats.reveals;
        total.settled += stats.settled;
        total.forced += stats.forced;
        total.covered += stats.covered;
        total.defaults += stats.defaults;
        total.dividends += stats.dividends;
        total.alt_pots += stats.alt_pots;
        total.withdrawals += stats.withdrawals;
        total.payouts += stats.payouts;
        total.late_commits += stats.late_commits;
        total.resets += stats.resets;
        total.paid_out += stats.paid_out;
    }
    println!("total: {total:?}");
    // The walk went everywhere it was meant to.
    assert!(total.settled >= 40, "{total:?}");
    assert!(
        total.forced > 0 && total.covered > 0 && total.defaults > 0,
        "{total:?}"
    );
    assert!(total.dividends > 0 && total.alt_pots > 0, "{total:?}");
    assert!(total.reveals > 0 && total.hand_payments > 0, "{total:?}");
    assert!(total.withdrawals > 20 && total.payouts > 20, "{total:?}");
    assert!(total.resets > 0 && total.late_commits > 0, "{total:?}");
}

/// Hostile histories around what the walk above starts after: wallets
/// joining, leaving and joining again, guarantors standing behind seats
/// whose members then leave (and whose seats new members take), deposits
/// in both tokens while the circle forms, payouts and receipt closes sent
/// at any moment, by anyone. Then the circle either never fills and is
/// cancelled, or runs every round with whoever is left. After every step
/// each vault holds what the receipts still claim and the ledger
/// balances; at the end both vaults are empty, every receipt was paid
/// exactly what the circle owes it, and every wallet's tokens add up to
/// what they held at the start.
#[test]
fn forming_histories_refund_or_carry_every_atom() {
    let mut outcomes = [0usize; 2];
    let mut totals = [0usize; 8];
    for seed in [5u64, 6, 8, 11, 13, 21, 34, 55, 89, 144] {
        outcomes[usize::from(forming_walk(seed, &mut totals))] += 1;
    }
    println!(
        "cancelled {}, ran {}; done {totals:?}",
        outcomes[0], outcomes[1]
    );
    assert!(outcomes[0] > 0 && outcomes[1] > 0, "{outcomes:?}");
    // The walk went everywhere it was meant to.
    assert!(totals.iter().all(|&count| count > 0), "{totals:?}");
}

/// One hostile history; true when the circle ran, false when cancelled.
fn forming_walk(seed: u64, totals: &mut [usize; 8]) -> bool {
    let mut rng = Rng(seed);
    let mut world = World::local();
    let seats = 3 + rng.below(3) as u8;
    let t = Terms {
        seats_max: seats,
        alt_index: 0,
        stake: [0, 20 * ONE, 50 * ONE][rng.below(3) as usize],
        late_bps: [0, 500, 2_000][rng.below(3) as usize],
        holdback_bps: [0, 5_000][rng.below(2) as usize],
        holdback_new_bps: [0, 5_000, 10_000][rng.below(3) as usize],
        ..terms(1, world.now())
    };
    let organiser = world.member(0);
    world.create_circle(&organiser, &t, USDC).unwrap();
    let c = circle_pda(&organiser.pubkey(), 1);
    let members: Vec<Keypair> = (0..seats + 2).map(|_| world.member(5_000 * ONE)).collect();
    let guarantors: Vec<Keypair> = (0..3).map(|_| world.wallet(5_000 * ONE)).collect();
    let all: Vec<&Keypair> = members.iter().chain(&guarantors).collect();
    let everyone: Vec<Address> = all.iter().map(|k| k.pubkey()).collect();
    for wallet in &everyone {
        world.env.mint_to(&ALT, wallet, 1_000_000 * ONE);
    }
    let holdings = |world: &World| -> [u128; 2] {
        let mut sum = [0u128; 2];
        for wallet in &everyone {
            sum[0] += u128::from(world.env.token_balance(&world.env.ata(wallet, &USDC)));
            sum[1] += u128::from(world.env.token_balance(&world.env.ata(wallet, &ALT)));
        }
        sum
    };
    let start = holdings(&world);
    // Joins, leaves, guarantees, deposits, pays, closes, leaves of a
    // guaranteed seat, second guarantees of the same seat.
    let done = &mut [0usize; 8];

    for _ in 0..150 {
        let who = all[rng.below(all.len() as u64) as usize].insecure_clone();
        let seat = rng.below(u64::from(seats)) as u8;
        let k = rng.below(2) as u8;
        let backed = world.circle(&c).seat[seat as usize].guarantee > 0;
        let (kind, sent) = match rng.below(100) {
            0..=24 => (0, world.join(&who, &c)),
            25..=36 => {
                let index = world.circle(&c).seat_of(&who.pubkey().to_bytes());
                let backed = index.is_some_and(|i| world.circle(&c).seat[i].guarantee > 0);
                (if backed { 6 } else { 1 }, world.leave(&who, &c))
            }
            37..=51 => (
                2,
                world.guarantee(&who, &c, seat, (1 + rng.below(120)) * ONE),
            ),
            52..=66 => (3, world.deposit(&who, &c, k, (1 + rng.below(400)) * ONE)),
            67..=81 => (4, world.pay(&c, &who.pubkey(), k)),
            _ => (5, world.close_receipt(&who, &c)),
        };
        if sent.is_ok() {
            done[kind] += 1;
            done[7] += usize::from(kind == 2 && backed);
        }
        world.assert_solvent(&c, &everyone);
    }

    let circle = world.circle(&c);
    let ran = circle.seats >= MIN_SEATS;
    world.env.set_time(t.fill_deadline + 1);
    world.refresh();
    if ran {
        world.start(&c, [seed as u8; 32]).unwrap();
        world.activate(&c).unwrap();
        world.seal(&c).unwrap();
        let circle = world.circle(&c);
        // Some members fund every round, some a little, some nothing.
        for seat in circle.seat.iter().filter(|seat| seat.status == SEAT_ACTIVE) {
            let member = all
                .iter()
                .find(|k| k.pubkey().to_bytes() == seat.member)
                .unwrap()
                .insecure_clone();
            let amount = [0, 150 * ONE, 2_000 * ONE][rng.below(3) as usize];
            if amount > 0 {
                world.deposit(&member, &c, 0, amount).unwrap();
            }
            world.credit(&c, &member.pubkey()).unwrap();
        }
        while world.circle(&c).phase != PHASE_DONE {
            world.round(&c, &[]);
            world.assert_solvent(&c, &everyone);
        }
        world.finish(&c).unwrap();
    } else {
        world.cancel(&c).unwrap();
    }
    let closed = world.circle(&c);
    let holders: Vec<Address> = everyone
        .iter()
        .copied()
        .filter(|wallet| world.env.exists(&receipt(&c, wallet)))
        .collect();
    for wallet in &holders {
        for k in 0..TOKENS as u8 {
            world.pay(&c, wallet, k).expect("everyone can be paid");
        }
    }
    for k in 0..TOKENS {
        assert_eq!(
            world.vault_balance(&c, k as u8),
            0,
            "seed {seed}, token {k}: the vault is empty"
        );
        for wallet in &everyone {
            if world.env.exists(&receipt(&c, wallet)) {
                let state = world.receipt(&c, wallet);
                assert_eq!(state.paid[k], owed(&closed, &state, k), "seed {seed}");
            }
        }
    }
    assert_eq!(
        holdings(&world),
        start,
        "seed {seed}: no token made or lost"
    );
    println!("seed {seed}: ran {ran}, done {done:?}");
    for (kind, count) in done.iter().enumerate() {
        totals[kind] += count;
    }
    ran
}
