//! Chit's test helpers on top of `rollup_kit_test::Env`: PDAs, one method
//! per instruction, and a few that play a whole round. Each method appends
//! the rollup tails when the world was initialised with a validator.
#![allow(dead_code, unused_imports)]

/// The opcode, not the harness's start-of-time constant of the same name.
pub use chit::opcode::START;
pub use chit::{
    circle::{draw, Terms, CIRCLE_PREFUND},
    custody::owed,
    opcode::*,
    reference::{MAX_REF_AGE, PRICE_SCALE},
    round::{
        alt_amount, closes_at, late_fee, ledger, opens_at, reveals_at, stalled_at, tick_seconds,
        COMMIT_RESERVE, CRANK_SEED, MIN_STALL, QUIET,
    },
    sealed::{commitment, permission_address},
    session::{ACTION_BID, ACTION_PAY, ACTION_WITHDRAW, ALL_ACTIONS, MAX_SESSION_SECONDS},
    state::*,
    Error, ID, PROGRAM_IDENTITY, VRF_CALLBACK_SIGNER,
};
pub use rollup_kit::{
    per::{acl, crank, vrf},
    pinocchio::error::ProgramError,
    session::Session,
    Error as KitError,
};
pub use rollup_kit_test::*;

pub const LOCAL: [u8; 32] = [0; 32];
pub const VALIDATOR: [u8; 32] = [7; 32];
pub const USDC: Address = Address::new_from_array([0xA1; 32]);
pub const PRACTICE: Address = Address::new_from_array([0xA2; 32]);
/// The other token circles may accept (`Config.alt_mints[0]`).
pub const ALT: Address = Address::new_from_array([0xA3; 32]);
pub const HYDRA: Address = crank::HYDRA_EPHEMERAL_PROGRAM_ID;

/// One whole token of a 6-decimal mint.
pub const ONE: u64 = 1_000_000;
/// Unit slot 0: one dollar, 1 USDC.
pub const UNIT_USD: u16 = 0;
pub const USD_PX: i64 = 1_000_000_000_000;
/// Unit slot 1: one rupee, 0.0118 USDC.
pub const UNIT_INR: u16 = 1;
pub const INR_PX: i64 = 11_800_000_000;
/// The other token: 0.02 USDC each, in `Ref` slot `UNIT_SLOTS`.
pub const ALT_PX: i64 = 20_000_000_000;
/// The contribution of the default circle: 100 dollars.
pub const DUE: u64 = 100 * ONE;
pub const STAKE: u64 = 50 * ONE;

pub fn pda(seeds: &[&[u8]]) -> Address {
    Address::find_program_address(seeds, &ID).0
}
pub fn config() -> Address {
    pda(&[CONFIG_SEED])
}
pub fn sponsor() -> Address {
    pda(&[SPONSOR_SEED])
}
/// `Ref`, which `init_ref` makes at a nonce the sponsor keeps.
pub fn ref_at(nonce: &[u8; 8]) -> Address {
    pda(&[REF_SEED, nonce])
}
pub fn record(wallet: &Address) -> Address {
    pda(&[RECORD_SEED, wallet.as_ref()])
}
pub fn circle_pda(organiser: &Address, id: u64) -> Address {
    pda(&[CIRCLE_SEED, organiser.as_ref(), &id.to_le_bytes()])
}
pub fn book(circle: &Address) -> Address {
    pda(&[BOOK_SEED, circle.as_ref()])
}
/// The rollup's book of bids, an ephemeral account `seal` makes at a nonce.
pub fn bids_at(circle: &Address, nonce: &[u8; 8]) -> Address {
    pda(&[BIDS_SEED, circle.as_ref(), nonce])
}
/// `Live`, which `seal` makes at a nonce.
pub fn live_at(circle: &Address, nonce: &[u8; 8]) -> Address {
    pda(&[LIVE_SEED, circle.as_ref(), nonce])
}
pub fn receipt(circle: &Address, wallet: &Address) -> Address {
    pda(&[RECEIPT_SEED, circle.as_ref(), wallet.as_ref()])
}
pub fn vault(circle: &Address, mint: &Address) -> Address {
    pda(&[VAULT_SEED, circle.as_ref(), mint.as_ref()])
}
pub fn session(owner: &Address, key: &Address) -> Address {
    pda(&[b"session", owner.as_ref(), key.as_ref()])
}
/// The crank `schedule` makes for `circle` at `nonce`.
pub fn crank_at(circle: &Address, nonce: &[u8; 8]) -> Address {
    crank::crank_address(circle, &crank::nonce_seed(CRANK_SEED, nonce))
}

/// The bytes of an account struct, to write a patched one back.
pub fn bytes_of<T: Copy>(value: &T) -> Vec<u8> {
    unsafe { std::slice::from_raw_parts(value as *const T as *const u8, size_of::<T>()) }.to_vec()
}

/// The salt a test bidder uses: anything only they know.
pub fn salt(seat: u8) -> [u8; 32] {
    [seat ^ 0x5A; 32]
}

/// `SetComputeUnitLimit`, for the few instructions that need more than the
/// default 200,000.
pub fn compute_limit(units: u32) -> Instruction {
    let mut data = vec![2u8];
    data.extend_from_slice(&units.to_le_bytes());
    Instruction {
        program_id: "ComputeBudget111111111111111111111111111111"
            .parse()
            .unwrap(),
        accounts: vec![],
        data,
    }
}

/// The terms of the circle most tests use: four seats, 100 dollars a round
/// of 600 seconds with a 400 second window, bids by commit and reveal.
pub fn terms(id: u64, now: i64) -> Terms {
    Terms {
        id,
        unit: UNIT_USD,
        seats_max: 4,
        mode: MODE_AUCTION,
        sealing: SEALING_COMMIT_REVEAL,
        alt_index: NO_ALT,
        contribution_units: 100_000_000,
        stake: STAKE,
        period: 600,
        window: 400,
        on_time: 100,
        fill_deadline: now + 3_600,
        max_discount_bps: 3_000,
        late_bps: 500,
        holdback_bps: 2_000,
        holdback_new_bps: 5_000,
    }
}

pub fn terms_data(t: &Terms) -> Vec<u8> {
    let mut d = vec![CREATE_CIRCLE];
    d.extend_from_slice(&t.id.to_le_bytes());
    d.extend_from_slice(&t.unit.to_le_bytes());
    d.extend_from_slice(&[t.seats_max, t.mode, t.sealing, t.alt_index]);
    d.extend_from_slice(&t.contribution_units.to_le_bytes());
    d.extend_from_slice(&t.stake.to_le_bytes());
    for v in [t.period, t.window, t.on_time, t.fill_deadline] {
        d.extend_from_slice(&v.to_le_bytes());
    }
    for v in [
        t.max_discount_bps,
        t.late_bps,
        t.holdback_bps,
        t.holdback_new_bps,
    ] {
        d.extend_from_slice(&v.to_le_bytes());
    }
    d
}

pub type Sent = Result<TransactionMetadata, String>;

pub struct World {
    pub env: Env,
    pub reporter: Keypair,
    pub attester: Keypair,
    pub validator: [u8; 32],
    next_wallet: u8,
    /// The last nonce `nonce` handed out.
    next_nonce: u64,
    /// When `refresh` last posted.
    last_post: i64,
}

impl World {
    /// The program loaded and the three mints created; nothing initialised.
    /// The admin is `env.payer`, which is also the program's upgrade
    /// authority.
    pub fn new() -> Self {
        let mut env = Env::new(ID, program_so!("chit"));
        let admin = env.payer.pubkey();
        env.set_upgrade_authority(Some(admin));
        let reporter = env.funded(Keypair::new_from_array([3; 32]));
        let attester = env.funded(Keypair::new_from_array([4; 32]));
        for mint in [USDC, PRACTICE, ALT] {
            env.create_mint(mint, 6);
        }
        Self {
            env,
            reporter,
            attester,
            validator: LOCAL,
            next_wallet: 10,
            next_nonce: 0,
            last_post: i64::MIN,
        }
    }

    /// Initialised in local mode, with `Ref` created and every price posted.
    pub fn local() -> Self {
        let mut world = Self::new();
        world.init(LOCAL).expect("init_config");
        world.init_ref().expect("init_ref");
        world.refresh();
        world
    }

    pub fn rollup(&self) -> bool {
        self.validator != LOCAL
    }
    /// A fresh creator's nonce, as a client picks one (never all zeros).
    pub fn nonce(&mut self) -> [u8; 8] {
        self.next_nonce += 1;
        let mut nonce = self.next_nonce.to_le_bytes();
        nonce[7] = 0xC5;
        nonce
    }
    pub fn admin(&self) -> Address {
        self.env.payer.pubkey()
    }
    pub fn now(&self) -> i64 {
        self.env.now
    }

    fn commit_tail(&self) -> Vec<AccountMeta> {
        if self.rollup() {
            commit_tail(&self.validator)
        } else {
            vec![]
        }
    }

    // ---- setup ----

    /// `init_config` for `validator`, sent by the admin.
    pub fn init_ix(&self, validator: [u8; 32]) -> Instruction {
        let mut data = vec![INIT_CONFIG];
        data.extend_from_slice(&validator);
        data.extend_from_slice(self.reporter.pubkey().as_ref());
        data.extend_from_slice(self.attester.pubkey().as_ref());
        for mint in [USDC, PRACTICE, ALT] {
            data.extend_from_slice(mint.as_ref());
        }
        data.extend_from_slice(&[0; 32]);
        let mut accounts = self.init_accounts();
        if validator != LOCAL {
            accounts.extend(self.env.delegation_tail(&sponsor()));
        }
        self.env.ix(data, accounts)
    }

    /// `init_config`'s accounts before the delegation tail.
    pub fn init_accounts(&self) -> Vec<AccountMeta> {
        vec![
            ws(self.admin()),
            w(config()),
            w(sponsor()),
            r(SYSTEM),
            r(self.env.program_data()),
        ]
    }

    pub fn init(&mut self, validator: [u8; 32]) -> Sent {
        self.validator = validator;
        self.env.send_payer(self.init_ix(validator))
    }

    /// `set_config` as `signer`, keeping the roles and mints and setting
    /// `pause`; `new_admin` zero keeps the admin.
    pub fn set_config_as(&mut self, signer: &Keypair, new_admin: [u8; 32], pause: u8) -> Sent {
        let mints = self.env.get::<Config>(&config()).alt_mints;
        self.set_config_with_alts(signer, new_admin, pause, mints)
    }

    pub fn set_config_with_alts(
        &mut self,
        signer: &Keypair,
        new_admin: [u8; 32],
        pause: u8,
        mints: [[u8; 32]; 2],
    ) -> Sent {
        let mut data = vec![SET_CONFIG];
        data.extend_from_slice(&new_admin);
        data.extend_from_slice(self.reporter.pubkey().as_ref());
        data.extend_from_slice(self.attester.pubkey().as_ref());
        for mint in [USDC.to_bytes(), PRACTICE.to_bytes(), mints[0], mints[1]] {
            data.extend_from_slice(&mint);
        }
        data.push(pause);
        let accounts = vec![rs(signer.pubkey()), w(config())];
        self.env.send(self.env.ix(data, accounts), &[signer])
    }

    pub fn pause(&mut self, flags: u8) {
        let admin = self.env.payer.insecure_clone();
        self.set_config_as(&admin, [0; 32], flags)
            .expect("set_config");
    }

    pub fn attest_as(&mut self, attester: &Keypair, wallet: &Address, sgt: [u8; 32]) -> Sent {
        let mut data = vec![ATTEST];
        data.extend_from_slice(wallet.as_ref());
        data.extend_from_slice(&sgt);
        let accounts = vec![
            ws(attester.pubkey()),
            r(config()),
            w(record(wallet)),
            r(SYSTEM),
        ];
        self.env.send(self.env.ix(data, accounts), &[attester])
    }

    pub fn attest(&mut self, wallet: &Address) {
        let attester = self.attester.insecure_clone();
        self.attest_as(&attester, wallet, [0x51; 32])
            .expect("attest");
    }

    /// A funded wallet with token accounts for all three mints and `usdc`
    /// atoms of USDC and of the practice mint. Not attested.
    pub fn wallet(&mut self, usdc: u64) -> Keypair {
        self.next_wallet += 1;
        let key = self
            .env
            .funded(Keypair::new_from_array([self.next_wallet; 32]));
        self.env.mint_to(&USDC, &key.pubkey(), usdc);
        self.env.mint_to(&PRACTICE, &key.pubkey(), usdc);
        self.env.mint_to(&ALT, &key.pubkey(), 0);
        key
    }

    /// A wallet with an attested Genesis Token.
    pub fn member(&mut self, usdc: u64) -> Keypair {
        let key = self.wallet(usdc);
        self.attest(&key.pubkey());
        key
    }

    // ---- reference ----

    /// `init_ref` at `nonce`; once the sponsor keeps a nonce, the current
    /// `Ref` goes along.
    pub fn init_ref_ix(&self, reporter: &Address, nonce: [u8; 8]) -> Instruction {
        let mut accounts = vec![
            ws(*reporter),
            r(config()),
            w(sponsor()),
            w(ref_at(&nonce)),
            r(SYSTEM),
            w(MAGIC_VAULT),
            r(MAGIC_PROGRAM),
        ];
        if self.env.exists(&sponsor()) && self.ref_nonce() != [0; 8] {
            accounts.push(r(self.reference()));
        }
        let mut data = vec![INIT_REF];
        data.extend_from_slice(&nonce);
        self.env.ix(data, accounts)
    }

    pub fn init_ref_with(&mut self, reporter: &Keypair, nonce: [u8; 8]) -> Sent {
        if self.rollup() && !self.env.exists(&ref_at(&nonce)) {
            self.env.stage_ephemeral(ref_at(&nonce), size_of::<Ref>());
        }
        let ix = self.init_ref_ix(&reporter.pubkey(), nonce);
        self.env.send(ix, &[reporter])
    }

    pub fn init_ref_as(&mut self, reporter: &Keypair) -> Sent {
        let nonce = self.nonce();
        self.init_ref_with(reporter, nonce)
    }

    pub fn init_ref(&mut self) -> Sent {
        let reporter = self.reporter.insecure_clone();
        self.init_ref_as(&reporter)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn post_ref_as(
        &mut self,
        reporter: &Keypair,
        slot: u8,
        value: i64,
        confidence: u64,
        publish_time: i64,
        flags: u8,
    ) -> Sent {
        let mut data = vec![POST_REF, slot];
        data.extend_from_slice(&value.to_le_bytes());
        data.extend_from_slice(&confidence.to_le_bytes());
        data.extend_from_slice(&publish_time.to_le_bytes());
        data.push(flags);
        let accounts = vec![
            rs(reporter.pubkey()),
            r(config()),
            r(sponsor()),
            w(self.reference()),
        ];
        self.env.send(self.env.ix(data, accounts), &[reporter])
    }

    /// Posts `value` into `slot` at the current time.
    pub fn post(&mut self, slot: u8, value: i64, flags: u8) -> Sent {
        let reporter = self.reporter.insecure_clone();
        self.post_ref_as(&reporter, slot, value, 0, self.env.now, flags)
    }

    /// Posts every price the tests use at the current time, unless that
    /// was already done this second.
    pub fn refresh(&mut self) {
        if self.last_post == self.env.now {
            return;
        }
        self.last_post = self.env.now;
        for (slot, value) in [
            (UNIT_USD as u8, USD_PX),
            (UNIT_INR as u8, INR_PX),
            (UNIT_SLOTS as u8, ALT_PX),
        ] {
            self.post(slot, value, 0).expect("post_ref");
        }
    }

    /// Moves the clock to `time` (never back) and posts fresh prices.
    pub fn at(&mut self, time: i64) {
        self.env.set_time(time.max(self.env.now));
        self.refresh();
    }

    // ---- forming ----

    pub fn create_circle(&mut self, organiser: &Keypair, t: &Terms, mint: Address) -> Sent {
        let o = organiser.pubkey();
        let c = circle_pda(&o, t.id);
        let (alt_vault, alt_mint) = if t.alt_index == NO_ALT {
            (r(SYSTEM), r(SYSTEM))
        } else {
            (w(vault(&c, &ALT)), r(ALT))
        };
        let accounts = vec![
            ws(o),
            r(config()),
            w(c),
            w(book(&c)),
            w(vault(&c, &mint)),
            r(mint),
            alt_vault,
            alt_mint,
            r(TOKEN_PROGRAM),
            r(SYSTEM),
        ];
        self.env
            .send(self.env.ix(terms_data(t), accounts), &[organiser])
    }

    pub fn circle(&self, c: &Address) -> Box<Circle> {
        Box::new(self.env.get::<Circle>(c))
    }
    /// The nonce `Ref` was made at, which the sponsor keeps.
    pub fn ref_nonce(&self) -> [u8; 8] {
        self.env.get::<Sponsor>(&sponsor()).ref_nonce
    }
    /// `Ref`, at the sponsor's nonce.
    pub fn reference(&self) -> Address {
        ref_at(&self.ref_nonce())
    }
    /// The circle's crank, at the nonce the circle keeps.
    pub fn crank_of(&self, c: &Address) -> Address {
        crank_at(c, &self.circle(c).crank_nonce)
    }
    /// The nonce the circle was sealed at (zeros before `seal`).
    pub fn seal_nonce(&self, c: &Address) -> [u8; 8] {
        self.circle(c).seal_nonce
    }
    /// Where the circle's bids go: the rollup's ephemeral book at the
    /// circle's nonce in rollup mode, the mainnet book in local mode.
    pub fn book_of(&self, c: &Address) -> Address {
        if self.rollup() {
            bids_at(c, &self.seal_nonce(c))
        } else {
            book(c)
        }
    }
    /// The circle's `Live`, at its nonce.
    pub fn live_of(&self, c: &Address) -> Address {
        live_at(c, &self.seal_nonce(c))
    }
    /// The book the bids are in.
    pub fn book(&self, c: &Address) -> Book {
        self.env.get::<Book>(&self.book_of(c))
    }
    pub fn live(&self, c: &Address) -> Live {
        self.env.get::<Live>(&self.live_of(c))
    }
    pub fn receipt(&self, c: &Address, wallet: &Address) -> Receipt {
        self.env.get::<Receipt>(&receipt(c, wallet))
    }
    pub fn record(&self, wallet: &Address) -> Record {
        self.env.get::<Record>(&record(wallet))
    }
    pub fn seat(&self, c: &Address, wallet: &Address) -> Seat {
        let circle = self.circle(c);
        circle.seat[circle.seat_of(&wallet.to_bytes()).expect("a member")]
    }
    pub fn seat_index(&self, c: &Address, wallet: &Address) -> u8 {
        self.circle(c)
            .seat_of(&wallet.to_bytes())
            .expect("a member") as u8
    }
    fn mint_of(&self, c: &Address, k: u8) -> Address {
        let circle = self.circle(c);
        Address::new_from_array(if k == 0 { circle.mint } else { circle.alt_mint })
    }
    /// What the circle's vault of token `k` holds.
    pub fn vault_balance(&self, c: &Address, k: u8) -> u64 {
        self.env.token_balance(&vault(c, &self.mint_of(c, k)))
    }
    /// What `wallet` holds of the circle's token `k`.
    pub fn balance(&self, c: &Address, wallet: &Address, k: u8) -> u64 {
        self.env
            .token_balance(&self.env.ata(wallet, &self.mint_of(c, k)))
    }

    pub fn join(&mut self, wallet: &Keypair, c: &Address) -> Sent {
        let key = wallet.pubkey();
        let mint = self.mint_of(c, 0);
        let accounts = vec![
            ws(key),
            r(config()),
            w(*c),
            w(receipt(c, &key)),
            r(record(&key)),
            w(self.env.ata(&key, &mint)),
            w(vault(c, &mint)),
            r(TOKEN_PROGRAM),
            r(SYSTEM),
        ];
        self.env.send(self.env.ix(vec![JOIN], accounts), &[wallet])
    }

    pub fn guarantee(&mut self, guarantor: &Keypair, c: &Address, seat: u8, amount: u64) -> Sent {
        self.guarantee_for(guarantor, c, seat, amount, None)
    }

    pub fn guarantee_for(
        &mut self,
        guarantor: &Keypair,
        c: &Address,
        seat: u8,
        amount: u64,
        first_for: Option<Address>,
    ) -> Sent {
        let key = guarantor.pubkey();
        let mint = self.mint_of(c, 0);
        let mut data = vec![GUARANTEE, seat];
        data.extend_from_slice(&amount.to_le_bytes());
        if let Some(member) = first_for {
            data.extend_from_slice(member.as_ref());
        }
        let accounts = vec![
            ws(key),
            r(config()),
            w(*c),
            w(receipt(c, &key)),
            w(self.env.ata(&key, &mint)),
            w(vault(c, &mint)),
            r(TOKEN_PROGRAM),
            r(SYSTEM),
        ];
        self.env.send(self.env.ix(data, accounts), &[guarantor])
    }

    pub fn leave(&mut self, wallet: &Keypair, c: &Address) -> Sent {
        let key = wallet.pubkey();
        let mint = self.mint_of(c, 0);
        let accounts = vec![
            ws(key),
            w(*c),
            w(receipt(c, &key)),
            w(self.env.ata(&key, &mint)),
            w(vault(c, &mint)),
            w(self.env.ata(&key, &ALT)),
            w(vault(c, &ALT)),
            r(TOKEN_PROGRAM),
        ];
        self.env.send(self.env.ix(vec![LEAVE], accounts), &[wallet])
    }

    pub fn start_ix(&self, c: &Address, seed: [u8; 32]) -> Instruction {
        let mut data = vec![START];
        data.extend_from_slice(&seed);
        let mut accounts = vec![ws(self.admin()), r(config()), w(*c)];
        if self.rollup() {
            accounts.extend([
                r(Address::new_from_array(PROGRAM_IDENTITY.0)),
                w(vrf::DEFAULT_QUEUE),
                r(SYSTEM),
                r(slot_hashes()),
                r(vrf::VRF_PROGRAM_ID),
            ]);
        }
        self.env.ix(data, accounts)
    }

    pub fn start(&mut self, c: &Address, seed: [u8; 32]) -> Sent {
        self.env.send_payer(self.start_ix(c, seed))
    }

    /// The VRF program's callback: `on_draw` signed by its identity for
    /// this program. Nobody holds a key for that address, so the
    /// transaction goes in with LiteSVM's signature checks off; the program
    /// still sees who the message says signed.
    pub fn deliver_draw(&mut self, c: &Address, randomness: [u8; 32]) -> Sent {
        let mut data = vec![ON_DRAW];
        data.extend_from_slice(&randomness);
        let ix = self.env.ix(data, vec![rs(VRF_CALLBACK_SIGNER), w(*c)]);
        let message = solana_message::Message::new(&[ix], Some(&self.admin()));
        self.env.svm = self.env.svm.clone().with_sigverify(false);
        self.env.svm.expire_blockhash();
        let mut tx = solana_transaction::Transaction::new_unsigned(message);
        tx.message.recent_blockhash = self.env.svm.latest_blockhash();
        let sent = self
            .env
            .svm
            .send_transaction(tx)
            .map_err(|f| format!("{:?} | {}", f.err, f.meta.pretty_logs()));
        self.env.svm = self.env.svm.clone().with_sigverify(true);
        sent
    }

    pub fn activate(&mut self, c: &Address) -> Sent {
        let mut accounts = vec![ws(self.admin()), r(config()), w(*c), r(SYSTEM)];
        let mut instructions = vec![];
        if self.rollup() {
            accounts.extend(self.env.delegation_tail(c));
            instructions.push(compute_limit(400_000));
        }
        instructions.push(self.env.ix(vec![ACTIVATE], accounts));
        let payer = self.env.payer.insecure_clone();
        self.env.send_all(&instructions, &[&payer])
    }

    pub fn cancel(&mut self, c: &Address) -> Sent {
        self.env.send_payer(self.env.ix(vec![CANCEL], vec![w(*c)]))
    }

    pub fn close_circle_as(&mut self, organiser: &Keypair, c: &Address) -> Sent {
        let circle = self.circle(c);
        let mint = Address::new_from_array(circle.mint);
        let alt_vault = if circle.has_alt() {
            w(vault(c, &ALT))
        } else {
            r(SYSTEM)
        };
        let accounts = vec![
            ws(organiser.pubkey()),
            w(*c),
            w(book(c)),
            w(vault(c, &mint)),
            alt_vault,
            w(self.live_of(c)),
            r(TOKEN_PROGRAM),
        ];
        self.env
            .send(self.env.ix(vec![CLOSE_CIRCLE], accounts), &[organiser])
    }

    // ---- custody ----

    pub fn deposit(&mut self, wallet: &Keypair, c: &Address, k: u8, amount: u64) -> Sent {
        let key = wallet.pubkey();
        let mint = self.mint_of(c, k);
        let mut data = vec![DEPOSIT, k];
        data.extend_from_slice(&amount.to_le_bytes());
        let accounts = vec![
            rs(key),
            r(config()),
            r(*c),
            w(receipt(c, &key)),
            w(self.env.ata(&key, &mint)),
            w(vault(c, &mint)),
            r(TOKEN_PROGRAM),
        ];
        self.env.send(self.env.ix(data, accounts), &[wallet])
    }

    pub fn credit(&mut self, c: &Address, wallet: &Address) -> Sent {
        let accounts = vec![w(*c), r(receipt(c, wallet))];
        self.env.send_payer(self.env.ix(vec![CREDIT], accounts))
    }

    /// `request_withdrawal` signed by `signer` for `owner`'s seat.
    pub fn withdraw_as(
        &mut self,
        signer: &Keypair,
        owner: &Address,
        c: &Address,
        k: u8,
        amount: u64,
        session: Option<Address>,
    ) -> Sent {
        let mint = self.mint_of(c, k);
        let mut data = vec![REQUEST_WITHDRAWAL, k];
        data.extend_from_slice(&amount.to_le_bytes());
        let mut accounts = vec![
            rs(signer.pubkey()),
            w(*c),
            r(receipt(c, owner)),
            r(config()),
            r(session.unwrap_or(SYSTEM)),
            r(vault(c, &mint)),
            r(self.env.ata(owner, &mint)),
        ];
        accounts.extend(self.commit_tail());
        self.env.send(self.env.ix(data, accounts), &[signer])
    }

    pub fn withdraw(&mut self, wallet: &Keypair, c: &Address, k: u8, amount: u64) -> Sent {
        self.withdraw_as(wallet, &wallet.pubkey(), c, k, amount, None)
    }

    pub fn pay_ix(&self, c: &Address, wallet: &Address, k: u8) -> Instruction {
        let mint = self.mint_of(c, k);
        let accounts = vec![
            r(config()),
            r(*c),
            w(receipt(c, wallet)),
            w(vault(c, &mint)),
            w(self.env.ata(wallet, &mint)),
            r(TOKEN_PROGRAM),
        ];
        self.env.ix(vec![PAY, k], accounts)
    }

    pub fn pay(&mut self, c: &Address, wallet: &Address, k: u8) -> Sent {
        self.env.send_payer(self.pay_ix(c, wallet, k))
    }

    pub fn close_receipt(&mut self, wallet: &Keypair, c: &Address) -> Sent {
        let key = wallet.pubkey();
        let accounts = vec![ws(key), r(*c), w(receipt(c, &key))];
        self.env
            .send(self.env.ix(vec![CLOSE_RECEIPT], accounts), &[wallet])
    }

    pub fn record_seat(&mut self, c: &Address, seat: u8) -> Sent {
        let member = Address::new_from_array(self.circle(c).seat[seat as usize].member);
        let accounts = vec![w(*c), w(record(&member))];
        self.env
            .send_payer(self.env.ix(vec![RECORD, seat], accounts))
    }

    // ---- sessions ----

    pub fn open_session(
        &mut self,
        owner: &Keypair,
        key: &Address,
        expires_at: i64,
        actions: u8,
    ) -> Sent {
        let o = owner.pubkey();
        let mut data = vec![OPEN_SESSION];
        data.extend_from_slice(key.as_ref());
        data.extend_from_slice(&expires_at.to_le_bytes());
        data.push(actions);
        let accounts = vec![ws(o), w(session(&o, key)), r(SYSTEM)];
        self.env.send(self.env.ix(data, accounts), &[owner])
    }

    pub fn close_session(&mut self, owner: &Keypair, key: &Address) -> Sent {
        let o = owner.pubkey();
        let accounts = vec![ws(o), w(session(&o, key))];
        self.env
            .send(self.env.ix(vec![CLOSE_SESSION], accounts), &[owner])
    }

    // ---- rounds ----

    /// `seal` at a fresh nonce.
    pub fn seal(&mut self, c: &Address) -> Sent {
        let nonce = self.nonce();
        self.seal_with(c, nonce)
    }

    /// `seal`'s instruction at `nonce`: the accounts there, and once the
    /// circle has been sealed, those at its current nonce. The book's
    /// permission is writable only in a Tee circle, which creates it: a real
    /// rollup refuses a transaction that lists a non-delegated account
    /// writable and leaves it as it was.
    pub fn seal_ix(&self, c: &Address, nonce: [u8; 8]) -> Instruction {
        let book = if self.rollup() {
            bids_at(c, &nonce)
        } else {
            book(c)
        };
        let permission = permission_address(&book);
        let mut accounts = vec![
            ws(self.admin()),
            r(config()),
            w(*c),
            w(book),
            w(live_at(c, &nonce)),
            r(SYSTEM),
            w(MAGIC_VAULT),
            r(MAGIC_PROGRAM),
            if self.circle(c).sealing == SEALING_TEE {
                w(permission)
            } else {
                r(permission)
            },
            r(acl::PERMISSION_PROGRAM_ID),
        ];
        let sealed = self.seal_nonce(c);
        if self.rollup() && sealed != [0; 8] {
            let old = bids_at(c, &sealed);
            accounts.extend([r(old), r(live_at(c, &sealed)), r(permission_address(&old))]);
        }
        let mut data = vec![SEAL];
        data.extend_from_slice(&nonce);
        self.env.ix(data, accounts)
    }

    /// `seal` at `nonce`, with the ephemeral accounts staged for the mock.
    pub fn seal_with(&mut self, c: &Address, nonce: [u8; 8]) -> Sent {
        if self.rollup() {
            for (account, len) in [
                (live_at(c, &nonce), size_of::<Live>()),
                (bids_at(c, &nonce), size_of::<Book>()),
            ] {
                if !self.env.exists(&account) {
                    self.env.stage_ephemeral(account, len);
                }
            }
        }
        self.env.send_payer(self.seal_ix(c, nonce))
    }

    pub fn tick_ix(&self, c: &Address) -> Instruction {
        let mut accounts = vec![
            w(*c),
            w(self.book_of(c)),
            r(config()),
            r(sponsor()),
            r(self.reference()),
            w(self.live_of(c)),
        ];
        accounts.extend(self.commit_tail());
        self.env.ix(vec![TICK], accounts)
    }

    pub fn tick(&mut self, c: &Address) -> Sent {
        self.env.send_payer(self.tick_ix(c))
    }

    /// `finish`; in rollup mode a circle with a crank sends it along, to be
    /// cancelled.
    pub fn finish_ix(&self, c: &Address) -> Instruction {
        // A rollup circle that was never sealed has no book: any account.
        let book = if self.rollup() && self.seal_nonce(c) == [0; 8] {
            r(SYSTEM)
        } else {
            w(self.book_of(c))
        };
        let mut accounts = vec![w(*c), book, r(config())];
        accounts.extend(self.commit_tail());
        if self.rollup() && self.circle(c).crank_nonce != [0; 8] {
            accounts.extend([w(self.crank_of(c)), w(MAGIC_VAULT), r(HYDRA)]);
        }
        self.env.ix(vec![FINISH], accounts)
    }

    pub fn finish(&mut self, c: &Address) -> Sent {
        self.env.send_payer(self.finish_ix(c))
    }

    /// `schedule` at a fresh nonce.
    pub fn schedule(&mut self, c: &Address) -> Sent {
        let nonce = self.nonce();
        self.schedule_with(c, nonce)
    }

    /// `schedule`'s instruction at `nonce`; once the circle has had a crank,
    /// the current one goes along.
    pub fn schedule_ix(&self, c: &Address, nonce: [u8; 8]) -> Instruction {
        let mut accounts = vec![
            w(*c),
            r(self.book_of(c)),
            r(config()),
            r(sponsor()),
            r(self.reference()),
            r(self.live_of(c)),
            w(crank_at(c, &nonce)),
            w(MAGIC_VAULT),
            r(MAGIC_PROGRAM),
            r(HYDRA),
        ];
        if self.circle(c).crank_nonce != [0; 8] {
            accounts.push(r(self.crank_of(c)));
        }
        let mut data = vec![SCHEDULE];
        data.extend_from_slice(&nonce);
        self.env.ix(data, accounts)
    }

    pub fn schedule_with(&mut self, c: &Address, nonce: [u8; 8]) -> Sent {
        self.env.send_payer(self.schedule_ix(c, nonce))
    }

    /// `pay_due` signed by `signer` for `owner`'s seat.
    pub fn pay_due_as(
        &mut self,
        signer: &Keypair,
        owner: &Address,
        c: &Address,
        k: u8,
        max_amount: u64,
        session: Option<Address>,
    ) -> Sent {
        let mut data = vec![PAY_DUE, k];
        data.extend_from_slice(&max_amount.to_le_bytes());
        let accounts = vec![
            rs(signer.pubkey()),
            w(*c),
            r(receipt(c, owner)),
            r(self.live_of(c)),
            r(sponsor()),
            r(self.reference()),
            r(session.unwrap_or(SYSTEM)),
        ];
        self.env.send(self.env.ix(data, accounts), &[signer])
    }

    pub fn pay_due(&mut self, wallet: &Keypair, c: &Address, k: u8) -> Sent {
        self.pay_due_as(wallet, &wallet.pubkey(), c, k, u64::MAX, None)
    }

    fn bid_accounts(
        &self,
        signer: &Address,
        c: &Address,
        session: Option<Address>,
    ) -> Vec<AccountMeta> {
        vec![
            rs(*signer),
            r(*c),
            w(self.book_of(c)),
            r(session.unwrap_or(SYSTEM)),
            r(config()),
        ]
    }

    /// `place_bid` with a commitment (commit and reveal circles).
    pub fn commit_bid_as(
        &mut self,
        signer: &Keypair,
        c: &Address,
        seat: u8,
        commit: [u8; 32],
        session: Option<Address>,
    ) -> Sent {
        let mut data = vec![PLACE_BID, seat];
        data.extend_from_slice(&commit);
        let accounts = self.bid_accounts(&signer.pubkey(), c, session);
        self.env.send(self.env.ix(data, accounts), &[signer])
    }

    /// Commits `wallet`'s bid of `discount_bps` with the test salt.
    pub fn commit_bid(&mut self, wallet: &Keypair, c: &Address, discount_bps: u16) -> Sent {
        let seat = self.seat_index(c, &wallet.pubkey());
        let commit = commitment(discount_bps, &salt(seat), seat);
        self.commit_bid_as(wallet, c, seat, commit, None)
    }

    pub fn reveal_bid_as(
        &mut self,
        signer: &Keypair,
        c: &Address,
        seat: u8,
        discount_bps: u16,
        salt: [u8; 32],
        session: Option<Address>,
    ) -> Sent {
        let mut data = vec![REVEAL_BID, seat];
        data.extend_from_slice(&discount_bps.to_le_bytes());
        data.extend_from_slice(&salt);
        let accounts = self.bid_accounts(&signer.pubkey(), c, session);
        self.env.send(self.env.ix(data, accounts), &[signer])
    }

    pub fn reveal_bid(&mut self, wallet: &Keypair, c: &Address, discount_bps: u16) -> Sent {
        let seat = self.seat_index(c, &wallet.pubkey());
        self.reveal_bid_as(wallet, c, seat, discount_bps, salt(seat), None)
    }

    /// `place_bid` with a plain discount (Tee circles).
    pub fn plain_bid_as(
        &mut self,
        signer: &Keypair,
        c: &Address,
        seat: u8,
        discount_bps: u16,
        session: Option<Address>,
    ) -> Sent {
        let mut data = vec![PLACE_BID, seat];
        data.extend_from_slice(&discount_bps.to_le_bytes());
        let mut accounts = self.bid_accounts(&signer.pubkey(), c, session);
        if self.rollup() {
            accounts.push(r(permission_address(&self.book_of(c))));
        }
        self.env.send(self.env.ix(data, accounts), &[signer])
    }

    pub fn plain_bid(&mut self, wallet: &Keypair, c: &Address, discount_bps: u16) -> Sent {
        let seat = self.seat_index(c, &wallet.pubkey());
        self.plain_bid_as(wallet, c, seat, discount_bps, None)
    }

    // ---- whole flows ----

    /// A circle of `t.seats_max` attested members, each holding `funds` of
    /// its mint, joined in order; nothing drawn yet.
    pub fn forming(&mut self, t: &Terms, mint: Address, funds: u64) -> (Address, Vec<Keypair>) {
        let organiser = self.member(funds);
        self.create_circle(&organiser, t, mint)
            .expect("create_circle");
        let c = circle_pda(&organiser.pubkey(), t.id);
        let mut members = vec![organiser];
        while members.len() < t.seats_max as usize {
            members.push(self.member(funds));
        }
        for member in &members {
            self.join(member, &c).expect("join");
        }
        (c, members)
    }

    /// A full circle drawn in seat order (seat `i` is `members[i]` and wins
    /// by default in round `i + 1`), activated and sealed. Local mode only.
    pub fn active(&mut self, t: &Terms, funds: u64) -> (Address, Vec<Keypair>) {
        let (c, members) = self.forming(t, USDC, funds);
        self.start(&c, [0; 32]).expect("start");
        self.in_seat_order(&c);
        self.activate(&c).expect("activate");
        self.seal(&c).expect("seal");
        (c, members)
    }

    /// Rewrites the draw to seat order, so tests can say who wins a round
    /// nobody bids in.
    pub fn in_seat_order(&mut self, c: &Address) {
        let mut circle = self.circle(c);
        for i in 0..circle.rounds {
            circle.order[i as usize] = i;
        }
        self.put_circle(c, &circle);
    }

    pub fn put_circle(&mut self, c: &Address, circle: &Circle) {
        self.env.set_data(*c, bytes_of(circle));
    }

    /// Deposits `amount` of token 0 for each member and credits it.
    pub fn fund(&mut self, c: &Address, members: &[Keypair], amount: u64) {
        for member in members {
            self.deposit(member, c, 0, amount).expect("deposit");
            self.credit(c, &member.pubkey()).expect("credit");
        }
    }

    /// Opens the current round at its opening time.
    pub fn open(&mut self, c: &Address) {
        let circle = self.circle(c);
        assert_eq!(circle.phase, PHASE_SETTLED, "a round is already open");
        self.at(opens_at(&circle));
        self.tick(c).expect("tick opens the round");
        assert_eq!(self.circle(c).phase, PHASE_OPEN);
    }

    /// Settles the open round at the end of its window.
    pub fn settle(&mut self, c: &Address) {
        let circle = self.circle(c);
        assert_eq!(circle.phase, PHASE_OPEN, "no round is open");
        self.env.set_time(closes_at(&circle));
        self.tick(c).expect("tick settles the round");
        assert_ne!(self.circle(c).phase, PHASE_OPEN);
    }

    /// Commits and reveals `bids` in the open round of a commit and reveal
    /// circle, then settles it.
    pub fn bid_and_settle(&mut self, c: &Address, bids: &[(&Keypair, u16)]) {
        for (wallet, discount) in bids {
            self.commit_bid(wallet, c, *discount).expect("commit");
        }
        let circle = self.circle(c);
        self.env.set_time(reveals_at(&circle));
        for (wallet, discount) in bids {
            self.reveal_bid(wallet, c, *discount).expect("reveal");
        }
        self.settle(c);
    }

    /// Plays one whole round: open, bid, settle.
    pub fn round(&mut self, c: &Address, bids: &[(&Keypair, u16)]) {
        self.open(c);
        self.bid_and_settle(c, bids);
    }

    /// What `close_circle` leaves of the circle's book: an empty account of
    /// this program holding the rent of an empty account, so the circle's
    /// address never holds a circle again. Returns that rent.
    #[track_caller]
    pub fn assert_book_retired(&self, c: &Address) -> u64 {
        let book = book(c);
        let rent = self.env.svm.minimum_balance_for_rent_exemption(0);
        assert_eq!(
            (
                self.env.owner(&book),
                self.env.data(&book).len(),
                self.env.lamports(&book)
            ),
            (Some(ID), 0, rent),
            "the book is kept, empty"
        );
        rent
    }

    /// Asserts the circle's ledger balances and its vaults hold exactly
    /// what members and guarantors are still owed.
    #[track_caller]
    pub fn assert_solvent(&self, c: &Address, wallets: &[Address]) {
        let circle = self.circle(c);
        for k in 0..TOKENS {
            let (held, owed) = ledger(&circle, k);
            assert_eq!(held, owed, "token {k}: the circle's ledger");
            if circle.mint_of(k).is_none() {
                continue;
            }
            let (mut deposited, mut paid) = (0u128, 0u128);
            for wallet in wallets {
                if !self.env.exists(&receipt(c, wallet)) {
                    continue;
                }
                let state = self.receipt(c, wallet);
                deposited += u128::from(state.deposited[k]);
                paid += u128::from(state.paid[k]);
            }
            assert_eq!(
                u128::from(self.vault_balance(c, k as u8)),
                deposited - paid,
                "token {k}: the vault holds deposits less payouts"
            );
        }
    }
}

pub fn slot_hashes() -> Address {
    "SysvarS1otHashes111111111111111111111111111"
        .parse()
        .unwrap()
}
