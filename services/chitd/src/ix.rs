//! The program's instructions as the service sends them, and the addresses
//! it derives. `tests` compares every builder with the instruction the
//! program accepted in LiteSVM (`clients/chit/fixtures/chit.json`, the same
//! file the TypeScript client is checked against).

use chit::{circle::Terms, opcode, state::*};
use feed_kit::solana::{find_program_address, AccountMeta, Instruction, Pubkey};
use rollup_kit::{
    magicblock::{
        fee_vault_address, Nonce, DELEGATION_PROGRAM_ID, EPHEMERAL_VAULT_ID, MAGIC_CONTEXT_ID,
        MAGIC_PROGRAM_ID,
    },
    per::{acl, crank, vrf},
};

pub const SYSTEM: Pubkey = [0; 32];
/// `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`.
pub const TOKEN_PROGRAM: Pubkey = [
    6, 221, 246, 225, 215, 101, 161, 147, 217, 203, 225, 70, 206, 235, 121, 172, 28, 180, 133, 237,
    95, 91, 55, 145, 58, 140, 245, 133, 126, 255, 0, 169,
];
/// `SysvarS1otHashes111111111111111111111111111`.
pub const SLOT_HASHES: Pubkey = [
    6, 167, 213, 23, 25, 47, 10, 175, 198, 242, 101, 227, 251, 119, 204, 122, 218, 130, 197, 41,
    208, 190, 59, 19, 110, 45, 0, 85, 32, 0, 0, 0,
];

fn r(pubkey: Pubkey) -> AccountMeta {
    AccountMeta {
        pubkey,
        is_signer: false,
        is_writable: false,
    }
}
fn w(pubkey: Pubkey) -> AccountMeta {
    AccountMeta {
        pubkey,
        is_signer: false,
        is_writable: true,
    }
}
fn rs(pubkey: Pubkey) -> AccountMeta {
    AccountMeta {
        pubkey,
        is_signer: true,
        is_writable: false,
    }
}
fn ws(pubkey: Pubkey) -> AccountMeta {
    AccountMeta {
        pubkey,
        is_signer: true,
        is_writable: true,
    }
}

/// The deployed program, the validator its config names (all zeros in
/// local mode, where no instruction carries a rollup tail), and the nonce
/// `Ref` is at, which the sponsor keeps (`main` reads it at startup).
#[derive(Clone, Copy)]
pub struct Chit {
    pub program: Pubkey,
    pub validator: Pubkey,
    pub ref_nonce: Nonce,
}

impl Chit {
    pub fn new(validator: Pubkey) -> Self {
        Self {
            program: chit::ID.to_bytes(),
            validator,
            ref_nonce: [0; 8],
        }
    }

    pub fn with_ref_nonce(self, ref_nonce: Nonce) -> Self {
        Self { ref_nonce, ..self }
    }

    fn rollup(&self) -> bool {
        self.validator != [0; 32]
    }
    fn pda(&self, seeds: &[&[u8]]) -> Pubkey {
        find_program_address(seeds, &self.program)
    }
    fn ix(&self, data: Vec<u8>, accounts: Vec<AccountMeta>) -> Instruction {
        Instruction {
            program_id: self.program,
            accounts,
            data,
        }
    }

    pub fn sponsor(&self) -> Pubkey {
        self.pda(&[SPONSOR_SEED])
    }
    pub fn config(&self) -> Pubkey {
        self.pda(&[CONFIG_SEED])
    }
    /// `Ref`, at the sponsor's nonce.
    pub fn reference(&self) -> Pubkey {
        self.pda(&[REF_SEED, &self.ref_nonce])
    }
    pub fn record(&self, wallet: &Pubkey) -> Pubkey {
        self.pda(&[RECORD_SEED, wallet])
    }
    pub fn circle(&self, organiser: &Pubkey, id: u64) -> Pubkey {
        self.pda(&[CIRCLE_SEED, organiser, &id.to_le_bytes()])
    }
    /// Where the open round's bids are: the rollup's ephemeral book at the
    /// circle's seal nonce, which no commit can take to mainnet, or the
    /// mainnet book in local mode.
    pub fn bids(&self, circle: &Pubkey, nonce: &Nonce) -> Pubkey {
        if self.rollup() {
            self.pda(&[BIDS_SEED, circle, nonce])
        } else {
            self.book(circle)
        }
    }
    /// The mainnet book every circle is created with.
    pub fn book(&self, circle: &Pubkey) -> Pubkey {
        self.pda(&[BOOK_SEED, circle])
    }
    /// `Live`, at the circle's seal nonce.
    pub fn live(&self, circle: &Pubkey, nonce: &Nonce) -> Pubkey {
        self.pda(&[LIVE_SEED, circle, nonce])
    }
    pub fn receipt(&self, circle: &Pubkey, wallet: &Pubkey) -> Pubkey {
        self.pda(&[RECEIPT_SEED, circle, wallet])
    }
    pub fn vault(&self, circle: &Pubkey, mint: &Pubkey) -> Pubkey {
        self.pda(&[VAULT_SEED, circle, mint])
    }
    /// The wallet's canonical associated token account.
    pub fn ata(&self, wallet: &Pubkey, mint: &Pubkey) -> Pubkey {
        find_program_address(
            &[wallet, &TOKEN_PROGRAM, mint],
            &chit::custody::ASSOCIATED_TOKEN_PROGRAM_ID.to_bytes(),
        )
    }
    /// The circle's crank, at the nonce the circle keeps.
    pub fn crank(&self, circle: &Pubkey, nonce: &Nonce) -> Pubkey {
        let seed = crank::nonce_seed(chit::round::CRANK_SEED, nonce);
        crank::find_ephemeral_crank_pda(circle, &seed).0.to_bytes()
    }
    pub fn permission(&self, account: &Pubkey) -> Pubkey {
        find_program_address(
            &[b"permission:", account],
            &acl::PERMISSION_PROGRAM_ID.to_bytes(),
        )
    }

    fn commit_tail(&self) -> Vec<AccountMeta> {
        if !self.rollup() {
            return vec![];
        }
        vec![
            w(MAGIC_CONTEXT_ID.to_bytes()),
            w(fee_vault_address(&self.validator).to_bytes()),
            r(MAGIC_PROGRAM_ID.to_bytes()),
        ]
    }

    fn delegation_tail(&self, account: &Pubkey) -> Vec<AccountMeta> {
        let dlp = DELEGATION_PROGRAM_ID.to_bytes();
        vec![
            w(self.pda(&[b"buffer", account])),
            w(find_program_address(&[b"delegation", account], &dlp)),
            w(find_program_address(
                &[b"delegation-metadata", account],
                &dlp,
            )),
            r(dlp),
            r(self.program),
        ]
    }

    // ---- mainnet ----

    /// 7. In rollup mode the seed only salts the VRF request.
    pub fn start(&self, payer: &Pubkey, circle: &Pubkey, seed: &[u8; 32]) -> Instruction {
        let mut data = vec![opcode::START];
        data.extend_from_slice(seed);
        let mut accounts = vec![ws(*payer), r(self.config()), w(*circle)];
        if self.rollup() {
            accounts.extend([
                r(chit::PROGRAM_IDENTITY.0),
                w(chit::circle::VRF_QUEUE.to_bytes()),
                r(SYSTEM),
                r(SLOT_HASHES),
                r(vrf::VRF_PROGRAM_ID.to_bytes()),
            ]);
        }
        self.ix(data, accounts)
    }

    /// 9. Send it with a 400,000 unit compute limit.
    pub fn activate(&self, payer: &Pubkey, circle: &Pubkey) -> Instruction {
        let mut accounts = vec![ws(*payer), r(self.config()), w(*circle), r(SYSTEM)];
        if self.rollup() {
            accounts.extend(self.delegation_tail(circle));
        }
        self.ix(vec![opcode::ACTIVATE], accounts)
    }

    /// Instruction 3: the organiser pays the rent of the circle, its book and its
    /// vault, and the circle's prefund. `alt_mint` is the other token of a
    /// circle that accepts one (`terms.alt_index`).
    pub fn create_circle(
        &self,
        organiser: &Pubkey,
        terms: &Terms,
        mint: &Pubkey,
        alt_mint: Option<&Pubkey>,
    ) -> Instruction {
        let circle = self.circle(organiser, terms.id);
        let mut data = vec![opcode::CREATE_CIRCLE];
        data.extend_from_slice(&terms.id.to_le_bytes());
        data.extend_from_slice(&terms.unit.to_le_bytes());
        data.extend_from_slice(&[terms.seats_max, terms.mode, terms.sealing, terms.alt_index]);
        data.extend_from_slice(&terms.contribution_units.to_le_bytes());
        data.extend_from_slice(&terms.stake.to_le_bytes());
        data.extend_from_slice(&terms.period.to_le_bytes());
        data.extend_from_slice(&terms.window.to_le_bytes());
        data.extend_from_slice(&terms.on_time.to_le_bytes());
        data.extend_from_slice(&terms.fill_deadline.to_le_bytes());
        data.extend_from_slice(&terms.max_discount_bps.to_le_bytes());
        data.extend_from_slice(&terms.late_bps.to_le_bytes());
        data.extend_from_slice(&terms.holdback_bps.to_le_bytes());
        data.extend_from_slice(&terms.holdback_new_bps.to_le_bytes());
        let alt = match alt_mint.filter(|_| terms.alt_index != NO_ALT) {
            Some(alt) => [w(self.vault(&circle, alt)), r(*alt)],
            None => [r(SYSTEM), r(SYSTEM)],
        };
        let [alt_vault, alt_mint] = alt;
        self.ix(
            data,
            vec![
                ws(*organiser),
                r(self.config()),
                w(circle),
                w(self.book(&circle)),
                w(self.vault(&circle, mint)),
                r(*mint),
                alt_vault,
                alt_mint,
                r(TOKEN_PROGRAM),
                r(SYSTEM),
            ],
        )
    }

    /// Instruction 25: the organiser, once the circle is closed or cancelled and its
    /// vaults are empty. `sealed` is the circle's `seal_nonce`.
    pub fn close_circle(
        &self,
        organiser: &Pubkey,
        circle: &Pubkey,
        mint: &Pubkey,
        alt_mint: Option<&Pubkey>,
        sealed: &Nonce,
    ) -> Instruction {
        self.ix(
            vec![opcode::CLOSE_CIRCLE],
            vec![
                ws(*organiser),
                w(*circle),
                w(self.book(circle)),
                w(self.vault(circle, mint)),
                alt_mint.map_or(r(SYSTEM), |alt| w(self.vault(circle, alt))),
                w(self.live(circle, sealed)),
                r(TOKEN_PROGRAM),
            ],
        )
    }

    /// Instruction 28: the receipt's wallet, once it is paid in full and the circle is
    /// closed or cancelled.
    pub fn close_receipt(&self, wallet: &Pubkey, circle: &Pubkey) -> Instruction {
        self.ix(
            vec![opcode::CLOSE_RECEIPT],
            vec![ws(*wallet), r(*circle), w(self.receipt(circle, wallet))],
        )
    }

    /// The associated token program's `CreateIdempotent`: makes `wallet`'s
    /// token account for `mint` at `payer`'s cost, and does nothing when it
    /// is there. `pay` sends tokens only to that account.
    pub fn create_token_account(
        &self,
        payer: &Pubkey,
        wallet: &Pubkey,
        mint: &Pubkey,
    ) -> Instruction {
        Instruction {
            program_id: chit::custody::ASSOCIATED_TOKEN_PROGRAM_ID.to_bytes(),
            accounts: vec![
                ws(*payer),
                w(self.ata(wallet, mint)),
                r(*wallet),
                r(*mint),
                r(SYSTEM),
                r(TOKEN_PROGRAM),
            ],
            data: vec![1],
        }
    }

    /// 4.
    pub fn join(&self, wallet: &Pubkey, circle: &Pubkey, mint: &Pubkey) -> Instruction {
        self.ix(
            vec![opcode::JOIN],
            vec![
                ws(*wallet),
                r(self.config()),
                w(*circle),
                w(self.receipt(circle, wallet)),
                r(self.record(wallet)),
                w(self.ata(wallet, mint)),
                w(self.vault(circle, mint)),
                r(TOKEN_PROGRAM),
                r(SYSTEM),
            ],
        )
    }

    /// 10.
    pub fn deposit(
        &self,
        wallet: &Pubkey,
        circle: &Pubkey,
        mint: &Pubkey,
        k: u8,
        amount: u64,
    ) -> Instruction {
        let mut data = vec![opcode::DEPOSIT, k];
        data.extend_from_slice(&amount.to_le_bytes());
        self.ix(
            data,
            vec![
                rs(*wallet),
                r(self.config()),
                r(*circle),
                w(self.receipt(circle, wallet)),
                w(self.ata(wallet, mint)),
                w(self.vault(circle, mint)),
                r(TOKEN_PROGRAM),
            ],
        )
    }

    /// 23. Anyone; safe to send again.
    pub fn pay(&self, circle: &Pubkey, wallet: &Pubkey, mint: &Pubkey, k: u8) -> Instruction {
        self.ix(
            vec![opcode::PAY, k],
            vec![
                r(self.config()),
                r(*circle),
                w(self.receipt(circle, wallet)),
                w(self.vault(circle, mint)),
                w(self.ata(wallet, mint)),
                r(TOKEN_PROGRAM),
            ],
        )
    }

    /// 24.
    pub fn record_seat(&self, circle: &Pubkey, seat: u8, member: &Pubkey) -> Instruction {
        self.ix(
            vec![opcode::RECORD, seat],
            vec![w(*circle), w(self.record(member))],
        )
    }

    // ---- rollup ----

    /// Instruction 13: the reporter makes `Ref` at `nonce` (fresh for every send) and
    /// the sponsor keeps the nonce. `current` is the nonce the sponsor
    /// names now, when it names one: another `Ref` is made only once that
    /// one is gone.
    pub fn init_ref(
        &self,
        reporter: &Pubkey,
        nonce: &Nonce,
        current: Option<&Nonce>,
    ) -> Instruction {
        let mut accounts = vec![
            ws(*reporter),
            r(self.config()),
            w(self.sponsor()),
            w(self.pda(&[REF_SEED, nonce])),
            r(SYSTEM),
            w(EPHEMERAL_VAULT_ID.to_bytes()),
            r(MAGIC_PROGRAM_ID.to_bytes()),
        ];
        if let Some(current) = current {
            accounts.push(r(self.pda(&[REF_SEED, current])));
        }
        let mut data = vec![opcode::INIT_REF];
        data.extend_from_slice(nonce);
        self.ix(data, accounts)
    }

    /// 14.
    pub fn post_ref(
        &self,
        reporter: &Pubkey,
        slot: u8,
        value: i64,
        confidence: u64,
        publish_time: i64,
        flags: u8,
    ) -> Instruction {
        let mut data = vec![opcode::POST_REF, slot];
        data.extend_from_slice(&value.to_le_bytes());
        data.extend_from_slice(&confidence.to_le_bytes());
        data.extend_from_slice(&publish_time.to_le_bytes());
        data.push(flags);
        self.ix(
            data,
            vec![
                rs(*reporter),
                r(self.config()),
                r(self.sponsor()),
                w(self.reference()),
            ],
        )
    }

    /// 15, at `nonce` (fresh for every send). `sealed` is the circle's
    /// `seal_nonce` (zeros before the first seal): once it has one, the
    /// accounts made at it go along, and `seal` runs only if they are gone.
    ///
    /// The book's permission is writable only in a Tee circle (`tee`),
    /// which creates it: the rollup refuses a transaction that lists a
    /// non-delegated account writable and leaves it as it was.
    pub fn seal(
        &self,
        payer: &Pubkey,
        circle: &Pubkey,
        tee: bool,
        nonce: &Nonce,
        sealed: &Nonce,
    ) -> Instruction {
        let book = self.bids(circle, nonce);
        let permission = self.permission(&book);
        let mut accounts = vec![
            ws(*payer),
            r(self.config()),
            w(*circle),
            w(book),
            w(self.live(circle, nonce)),
            r(SYSTEM),
            w(EPHEMERAL_VAULT_ID.to_bytes()),
            r(MAGIC_PROGRAM_ID.to_bytes()),
            if tee { w(permission) } else { r(permission) },
            r(acl::PERMISSION_PROGRAM_ID.to_bytes()),
        ];
        if self.rollup() && *sealed != [0; 8] {
            let old = self.bids(circle, sealed);
            accounts.extend([
                r(old),
                r(self.live(circle, sealed)),
                r(self.permission(&old)),
            ]);
        }
        let mut data = vec![opcode::SEAL];
        data.extend_from_slice(nonce);
        self.ix(data, accounts)
    }

    /// 16.
    pub fn credit(&self, circle: &Pubkey, wallet: &Pubkey) -> Instruction {
        self.ix(
            vec![opcode::CREDIT],
            vec![w(*circle), r(self.receipt(circle, wallet))],
        )
    }

    /// `session` is the session account when `signer` is a session key.
    fn bid_accounts(
        &self,
        signer: &Pubkey,
        session: Option<Pubkey>,
        circle: &Pubkey,
        nonce: &Nonce,
    ) -> Vec<AccountMeta> {
        vec![
            rs(*signer),
            r(*circle),
            w(self.bids(circle, nonce)),
            r(session.unwrap_or(SYSTEM)),
            r(self.config()),
        ]
    }

    /// 18, commit and reveal circles.
    pub fn place_bid(
        &self,
        signer: &Pubkey,
        session: Option<Pubkey>,
        (circle, nonce): (&Pubkey, &Nonce),
        seat: u8,
        commit: &[u8; 32],
    ) -> Instruction {
        let mut data = vec![opcode::PLACE_BID, seat];
        data.extend_from_slice(commit);
        self.ix(data, self.bid_accounts(signer, session, circle, nonce))
    }

    /// 18, Tee circles.
    pub fn place_bid_plain(
        &self,
        signer: &Pubkey,
        session: Option<Pubkey>,
        (circle, nonce): (&Pubkey, &Nonce),
        seat: u8,
        discount_bps: u16,
    ) -> Instruction {
        let mut data = vec![opcode::PLACE_BID, seat];
        data.extend_from_slice(&discount_bps.to_le_bytes());
        let mut accounts = self.bid_accounts(signer, session, circle, nonce);
        if self.rollup() {
            accounts.push(r(self.permission(&self.bids(circle, nonce))));
        }
        self.ix(data, accounts)
    }

    /// 19.
    pub fn reveal_bid(
        &self,
        signer: &Pubkey,
        session: Option<Pubkey>,
        (circle, nonce): (&Pubkey, &Nonce),
        seat: u8,
        discount_bps: u16,
        salt: &[u8; 32],
    ) -> Instruction {
        let mut data = vec![opcode::REVEAL_BID, seat];
        data.extend_from_slice(&discount_bps.to_le_bytes());
        data.extend_from_slice(salt);
        self.ix(data, self.bid_accounts(signer, session, circle, nonce))
    }

    /// 20. No signer.
    pub fn tick(&self, circle: &Pubkey, nonce: &Nonce) -> Instruction {
        let mut accounts = vec![
            w(*circle),
            w(self.bids(circle, nonce)),
            r(self.config()),
            r(self.sponsor()),
            r(self.reference()),
            w(self.live(circle, nonce)),
        ];
        accounts.extend(self.commit_tail());
        self.ix(vec![opcode::TICK], accounts)
    }

    /// 22.
    /// `crank` is the circle's `crank_nonce`: a circle with a crank sends
    /// it along, to be cancelled and its rent returned to the circle.
    pub fn finish(&self, circle: &Pubkey, nonce: &Nonce, crank: &Nonce) -> Instruction {
        // A rollup circle that was never sealed has no book: any account.
        let book = if self.rollup() && *nonce == [0; 8] {
            r(SYSTEM)
        } else {
            w(self.bids(circle, nonce))
        };
        let mut accounts = vec![w(*circle), book, r(self.config())];
        accounts.extend(self.commit_tail());
        if self.rollup() && *crank != [0; 8] {
            accounts.extend([
                w(self.crank(circle, crank)),
                w(EPHEMERAL_VAULT_ID.to_bytes()),
                r(crank::HYDRA_EPHEMERAL_PROGRAM_ID.to_bytes()),
            ]);
        }
        self.ix(vec![opcode::FINISH], accounts)
    }

    /// 27, rollup mode only, at `nonce` (fresh for every send). `current`
    /// is the circle's `crank_nonce` (zeros before its first crank).
    pub fn schedule(
        &self,
        circle: &Pubkey,
        sealed: &Nonce,
        nonce: &Nonce,
        current: &Nonce,
    ) -> Instruction {
        let mut accounts = vec![
            w(*circle),
            r(self.bids(circle, sealed)),
            r(self.config()),
            r(self.sponsor()),
            r(self.reference()),
            r(self.live(circle, sealed)),
            w(self.crank(circle, nonce)),
            w(EPHEMERAL_VAULT_ID.to_bytes()),
            r(MAGIC_PROGRAM_ID.to_bytes()),
            r(crank::HYDRA_EPHEMERAL_PROGRAM_ID.to_bytes()),
        ];
        if *current != [0; 8] {
            accounts.push(r(self.crank(circle, current)));
        }
        let mut data = vec![opcode::SCHEDULE];
        data.extend_from_slice(nonce);
        self.ix(data, accounts)
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use feed_kit::solana::{b58, pubkey};
    use serde_json::Value;

    /// The fixture the program's LiteSVM run wrote.
    pub fn fixture() -> Value {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../clients/chit/fixtures/chit.json"
        );
        serde_json::from_str(&std::fs::read_to_string(path).expect("the client fixture")).unwrap()
    }

    pub fn key(value: &Value) -> Pubkey {
        pubkey(value.as_str().expect("an address")).unwrap()
    }

    pub fn unhex(text: &str) -> Vec<u8> {
        (0..text.len() / 2)
            .map(|i| u8::from_str_radix(&text[2 * i..2 * i + 2], 16).unwrap())
            .collect()
    }

    pub fn nonce_of(value: &Value) -> Nonce {
        unhex(value.as_str().unwrap()).try_into().unwrap()
    }

    fn array(value: &Value) -> [u8; 32] {
        unhex(value.as_str().unwrap()).try_into().unwrap()
    }

    fn number(value: &Value) -> u64 {
        match value {
            Value::String(text) => text.parse().unwrap(),
            other => other.as_u64().unwrap(),
        }
    }

    /// Each account as (address, signer, writable).
    fn metas(accounts: &[AccountMeta]) -> Vec<(Pubkey, bool, bool)> {
        accounts
            .iter()
            .map(|m| (m.pubkey, m.is_signer, m.is_writable))
            .collect()
    }

    #[track_caller]
    fn recorded<'a>(fixture: &'a Value, name: &str) -> &'a Value {
        fixture["instructions"]
            .as_array()
            .unwrap()
            .iter()
            .find(|ix| ix["name"] == name)
            .unwrap_or_else(|| panic!("no {name} in the fixture"))
    }

    #[track_caller]
    fn same(fixture: &Value, name: &str, built: Instruction) {
        let recorded = recorded(fixture, name);
        assert_eq!(
            b58(&built.program_id),
            fixture["programId"].as_str().unwrap()
        );
        assert_eq!(
            built.data,
            unhex(recorded["data"].as_str().unwrap()),
            "{name}: data"
        );
        let accounts: Vec<(String, bool, bool)> = built
            .accounts
            .iter()
            .map(|m| (b58(&m.pubkey), m.is_signer, m.is_writable))
            .collect();
        let expected: Vec<(String, bool, bool)> = recorded["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| {
                (
                    a[0].as_str().unwrap().to_string(),
                    a[1].as_bool().unwrap(),
                    a[2].as_bool().unwrap(),
                )
            })
            .collect();
        assert_eq!(accounts, expected, "{name}: accounts");
    }

    #[test]
    fn the_constants_are_the_addresses_they_name() {
        assert_eq!(
            b58(&TOKEN_PROGRAM),
            "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
        );
        assert_eq!(
            b58(&SLOT_HASHES),
            "SysvarS1otHashes111111111111111111111111111"
        );
    }

    #[test]
    fn addresses_match_the_program() {
        let f = fixture();
        let (i, p) = (&f["inputs"], &f["pdas"]);
        let chit = Chit::new(key(&i["validator"])).with_ref_nonce(nonce_of(&i["refNonce"]));
        let (organiser, circle) = (key(&i["organiser"]), key(&p["circle"]));
        let usdc = key(&i["usdcMint"]);
        assert_eq!(chit.config(), key(&p["config"]));
        assert_eq!(chit.sponsor(), key(&p["sponsor"]));
        assert_eq!(chit.reference(), key(&p["ref"]));
        assert_eq!(chit.record(&organiser), key(&p["record"]));
        assert_eq!(chit.circle(&organiser, 1), circle);
        let nonce: Nonce = unhex(i["sealNonce"].as_str().unwrap()).try_into().unwrap();
        assert_eq!(chit.live(&circle, &nonce), key(&p["live"]));
        assert_eq!(chit.receipt(&circle, &organiser), key(&p["receipt"]));
        assert_eq!(chit.vault(&circle, &usdc), key(&p["vault"]));
        assert_eq!(
            chit.crank(&circle, &nonce_of(&i["crankNonce"])),
            key(&p["crank"])
        );
        assert_eq!(chit.bids(&circle, &nonce), key(&p["bids"]));
        assert_eq!(
            chit.permission(&chit.bids(&circle, &nonce)),
            key(&p["permission"])
        );
        assert_eq!(Chit::new([0; 32]).bids(&circle, &nonce), key(&p["book"]));
    }

    #[test]
    fn create_close_and_close_receipt_match_what_the_program_accepted() {
        let f = fixture();
        let i = &f["inputs"];
        let chit = Chit::new(key(&i["validator"])).with_ref_nonce(nonce_of(&i["refNonce"]));
        let circle = key(&f["pdas"]["circle"]);
        let (organiser, member1) = (key(&i["organiser"]), key(&i["member1"]));
        let (usdc, alt) = (key(&i["usdcMint"]), key(&i["altMint"]));
        let t = &i["terms"];
        let terms = Terms {
            id: number(&t["id"]),
            unit: number(&t["unit"]) as u16,
            seats_max: number(&t["seatsMax"]) as u8,
            mode: number(&t["mode"]) as u8,
            sealing: number(&t["sealing"]) as u8,
            alt_index: number(&t["altIndex"]) as u8,
            contribution_units: number(&t["contributionUnits"]),
            stake: number(&t["stake"]),
            period: number(&t["period"]) as i64,
            window: number(&t["window"]) as i64,
            on_time: number(&t["onTime"]) as i64,
            fill_deadline: number(&t["fillDeadline"]) as i64,
            max_discount_bps: number(&t["maxDiscountBps"]) as u16,
            late_bps: number(&t["lateBps"]) as u16,
            holdback_bps: number(&t["holdbackBps"]) as u16,
            holdback_new_bps: number(&t["holdbackNewBps"]) as u16,
        };
        assert_eq!(chit.circle(&organiser, terms.id), circle);
        assert_eq!(chit.book(&circle), key(&f["pdas"]["book"]));
        same(
            &f,
            "createCircle",
            chit.create_circle(&organiser, &terms, &usdc, Some(&alt)),
        );
        same(
            &f,
            "closeCircle",
            chit.close_circle(
                &organiser,
                &circle,
                &usdc,
                Some(&alt),
                &nonce_of(&i["sealNonce"]),
            ),
        );
        same(&f, "closeReceipt", chit.close_receipt(&member1, &circle));
        same(
            &f,
            "initRef",
            chit.init_ref(&key(&i["reporter"]), &nonce_of(&i["refNonce"]), None),
        );
        // After a rollup lost `Ref`: the one the sponsor still names goes
        // along, read-only, and nothing else changes.
        let lost = nonce_of(&i["sealNonce"]);
        let again = chit.init_ref(&key(&i["reporter"]), &nonce_of(&i["refNonce"]), Some(&lost));
        let first = chit.init_ref(&key(&i["reporter"]), &nonce_of(&i["refNonce"]), None);
        assert_eq!(again.data, first.data);
        assert_eq!(metas(&again.accounts[..7]), metas(&first.accounts));
        assert_eq!(
            metas(&again.accounts[7..]),
            metas(&[r(chit.pda(&[REF_SEED, &lost]))])
        );

        // The hosted table has one token: the places of the other vault and
        // its mint are held by the system program, which nothing writes.
        let table = crate::host::table_terms(1_000, 60);
        let (made, closed) = (
            chit.create_circle(&organiser, &table, &usdc, None),
            chit.close_circle(&organiser, &circle, &usdc, None, &[0; 8]),
        );
        assert_eq!(made.data.len(), 1 + 70);
        assert_eq!(made.accounts.len(), 10);
        let none = metas(&[r(SYSTEM)]);
        assert_eq!(metas(&made.accounts[6..8]), [none[0], none[0]]);
        assert_eq!(metas(&closed.accounts[4..5]), none);
        // An alternate mint handed to a circle that takes none is ignored.
        let ignored = chit.create_circle(&organiser, &table, &usdc, Some(&alt));
        assert_eq!(metas(&ignored.accounts), metas(&made.accounts));
    }

    #[test]
    fn pay_is_preceded_by_the_idempotent_token_account_creation() {
        let f = fixture();
        let i = &f["inputs"];
        let chit = Chit::new(key(&i["validator"]));
        let (payer, wallet, mint) = (key(&i["admin"]), key(&i["organiser"]), key(&i["usdcMint"]));
        let create = chit.create_token_account(&payer, &wallet, &mint);
        assert_eq!(
            b58(&create.program_id),
            "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
        );
        // `CreateIdempotent`, not `Create` (0), which fails on an account
        // that exists.
        assert_eq!(create.data, [1]);
        // The account it makes is the one the program's `pay` pays into.
        let pay = recorded(&f, "pay");
        let token_account = pay["accounts"][4][0].as_str().unwrap();
        assert_eq!(b58(&create.accounts[1].pubkey), token_account);
        assert_eq!(
            metas(&create.accounts),
            metas(&[
                ws(payer),
                w(key(&pay["accounts"][4][0])),
                r(wallet),
                r(mint),
                r(SYSTEM),
                r(TOKEN_PROGRAM)
            ])
        );
    }

    #[test]
    fn every_builder_matches_what_the_program_accepted() {
        let f = fixture();
        let i = &f["inputs"];
        let chit = Chit::new(key(&i["validator"])).with_ref_nonce(nonce_of(&i["refNonce"]));
        let local = Chit::new([0; 32]).with_ref_nonce(nonce_of(&i["local"]["refNonce"]));
        let circle = key(&f["pdas"]["circle"]);
        let (organiser, member1) = (key(&i["organiser"]), key(&i["member1"]));
        let (admin, reporter, usdc) = (key(&i["admin"]), key(&i["reporter"]), key(&i["usdcMint"]));
        let (session_key, session) = (key(&i["sessionKey"]), Some(key(&f["pdas"]["session"])));
        let seed = array(&i["startSeed"]);
        let l = &i["local"];
        let local_circle = key(&l["circle"]);
        let (nonce, tee_nonce, local_nonce) = (
            nonce_of(&i["sealNonce"]),
            nonce_of(&i["tee"]["sealNonce"]),
            nonce_of(&l["sealNonce"]),
        );

        same(&f, "start", chit.start(&admin, &circle, &seed));
        same(&f, "startLocal", local.start(&admin, &local_circle, &seed));
        same(&f, "activate", chit.activate(&admin, &circle));
        same(&f, "activateLocal", local.activate(&admin, &local_circle));
        same(&f, "join", chit.join(&organiser, &circle, &usdc));
        let d = &i["deposit"];
        same(
            &f,
            "deposit",
            chit.deposit(
                &organiser,
                &circle,
                &usdc,
                number(&d["k"]) as u8,
                number(&d["amount"]),
            ),
        );
        same(&f, "pay", chit.pay(&circle, &organiser, &usdc, 0));
        same(&f, "record", chit.record_seat(&circle, 0, &organiser));
        let post = &i["postRef"];
        same(
            &f,
            "postRef",
            chit.post_ref(
                &reporter,
                number(&post["slot"]) as u8,
                number(&post["value"]) as i64,
                number(&post["confidence"]),
                number(&post["publishTime"]) as i64,
                number(&post["flags"]) as u8,
            ),
        );
        same(
            &f,
            "seal",
            chit.seal(&admin, &circle, false, &nonce, &[0; 8]),
        );
        same(&f, "credit", chit.credit(&circle, &member1));
        let bid = &i["bid"];
        let (seat, bps) = (
            number(&bid["seat"]) as u8,
            number(&bid["discountBps"]) as u16,
        );
        let (salt, commit) = (array(&bid["salt"]), array(&bid["commit"]));
        assert_eq!(chit::sealed::commitment(bps, &salt, seat), commit);
        same(
            &f,
            "placeBid",
            chit.place_bid(&session_key, session, (&circle, &nonce), seat, &commit),
        );
        same(
            &f,
            "revealBid",
            chit.reveal_bid(&session_key, session, (&circle, &nonce), seat, bps, &salt),
        );
        let tee = &i["tee"];
        same(
            &f,
            "sealTee",
            chit.seal(&admin, &key(&tee["circle"]), true, &tee_nonce, &[0; 8]),
        );
        same(
            &f,
            "placeBidPlain",
            chit.place_bid_plain(
                &key(&tee["member"]),
                None,
                (&key(&tee["circle"]), &tee_nonce),
                number(&tee["seat"]) as u8,
                number(&tee["discountBps"]) as u16,
            ),
        );
        same(
            &f,
            "sealLocal",
            local.seal(&admin, &local_circle, false, &local_nonce, &[0; 8]),
        );
        let local_bid = &l["bid"];
        let (local_seat, local_bps) = (
            number(&local_bid["seat"]) as u8,
            number(&local_bid["discountBps"]) as u16,
        );
        let bidder = key(&l["bidder"]);
        same(
            &f,
            "placeBidLocal",
            local.place_bid(
                &bidder,
                None,
                (&local_circle, &local_nonce),
                local_seat,
                &array(&local_bid["commit"]),
            ),
        );
        same(
            &f,
            "revealBidLocal",
            local.reveal_bid(
                &bidder,
                None,
                (&local_circle, &local_nonce),
                local_seat,
                local_bps,
                &array(&local_bid["salt"]),
            ),
        );
        same(&f, "tick", chit.tick(&circle, &nonce));
        same(&f, "tickLocal", local.tick(&local_circle, &local_nonce));
        same(
            &f,
            "finish",
            chit.finish(&circle, &nonce, &nonce_of(&i["crankNonce"])),
        );
        same(
            &f,
            "finishLocal",
            local.finish(&local_circle, &local_nonce, &[0; 8]),
        );
        same(
            &f,
            "schedule",
            chit.schedule(&circle, &nonce, &nonce_of(&i["crankNonce"]), &[0; 8]),
        );
    }
}
