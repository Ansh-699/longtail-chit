//! Read both ledgers and submit the actions chosen by `scheduler::decide`,
//! `host::host_moves`, `bots::bot_move` and `push::events`. The signed
//! local rehearsal in `scripts/local-e2e.mjs --chitd` runs this loop on
//! live validators.
//!
//! Solana takes a fee for a transaction that fails, so everything sent
//! there is simulated first (`senders`), a refused send waits before its
//! next try (`spend::Gate`), and what the service key pays for goes
//! through one daily budget (`spend::Ledger`). The rollup charges nothing
//! and is sent to as before.

use std::{
    collections::{BTreeSet, HashMap},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chit::{custody::owed, state::*};
use feed_kit::{
    now_s,
    rpc::Rpc,
    solana::{b58, pubkey, set_compute_unit_limit, sign_transaction, Instruction, Keypair, Pubkey},
    topup::delegated_lamports_transfer,
};
use rollup_kit::{
    account::Layout,
    magicblock::{Nonce, DELEGATION_PROGRAM_ID},
};
use serde_json::{json, Value};

use crate::{
    bots::{bot_move, draw, humans, BotMove, Seen, DEPOSIT},
    host::{
        host_moves, is_table, table_terms, terms_json, HostMove, HostPolicy, Table, TABLE_COST,
    },
    ix::Chit,
    push,
    scheduler::{
        affordable, decide, fee_payer, for_service, read, rent_exempt, top_up, Action, TopUpPolicy,
        View,
    },
    spend::{
        landed_cost, landing, measured, Finished, Flying, Gate, Kind, Landing, Ledger, Measured,
        Slot, BOOK_KEPT, DELEGATION_RENT, FEE, IN_FLIGHT, TOKEN_ACCOUNT_RENT, VRF_FEE,
    },
    status::{HostStatus, SchedulerStatus},
};

/// A VRF request that landed is not repeated within this long: the draw
/// comes back in its own transaction.
const START_AGAIN_AFTER: Duration = Duration::from_secs(120);
/// Nor a top-up of the same account: it reached a local rollup in about
/// half a second, and a pass must not stack them while one is on its way.
const TOP_UP_AGAIN_AFTER: Duration = Duration::from_secs(120);
/// Nor a table: the new circle may take this long to show on every RPC
/// node, and until it does nothing says a table is open.
const CREATE_AGAIN_AFTER: Duration = Duration::from_secs(60);
/// A bot's Solana transaction is not sent again while the last one can
/// still land or show.
const BOT_AGAIN_AFTER: Duration = Duration::from_secs(30);
/// Circles are looked for at most this often.
const DISCOVER_EVERY: Duration = Duration::from_secs(10);
/// Between passes while someone sits at a table that is not over: a reveal
/// window is 30 s.
const BUSY_EVERY: Duration = Duration::from_secs(2);
const IDLE_EVERY: Duration = Duration::from_secs(10);

const NOBODY: Pubkey = [0; 32];
/// The host's `create_circle`: one at a time, whatever its address.
const CREATE: Slot = (NOBODY, "create", NOBODY, 0);

/// The two senders. Solana's simulates first: a transaction that would
/// fail is refused there instead of landing and paying its fee. The
/// rollup's does not: fees there are zero and the simulation is one more
/// round trip.
pub fn senders(l1_url: &str, rollup_url: &str) -> Result<(Rpc, Rpc)> {
    Ok((Rpc::new(l1_url)?.with_preflight(), Rpc::new(rollup_url)?))
}

/// True while someone sits in a circle that is not over.
fn busy(circle: &Circle) -> bool {
    circle.seats > 0 && circle.status <= STATUS_ACTIVE
}

/// The wait between two passes.
fn cadence(busy: bool) -> Duration {
    if busy {
        BUSY_EVERY
    } else {
        IDLE_EVERY
    }
}

/// True when the RPC answered a send with an error: the transaction was
/// refused and cannot land. A request that failed on the way may have
/// been taken all the same.
fn refused(error: &anyhow::Error) -> bool {
    let text = format!("{error:#}");
    !text.contains("request failed") && !text.contains("invalid response")
}

/// The table host's part of the runner.
pub struct Host {
    pub policy: HostPolicy,
    pub ledger: Ledger,
    /// The test mint tables are created on (`Config.practice_mint`).
    pub mint: Pubkey,
    pub status: Arc<Mutex<HostStatus>>,
}

/// A transaction of the service key on Solana, until it lands or expires.
struct Pending {
    signature: String,
    /// `None` for one an earlier process sent.
    slot: Option<Slot>,
    estimate: u64,
    kind: Kind,
    sent: Instant,
}

/// What `act` needs of the circle it acts on.
struct Acting<'a> {
    mint: [Pubkey; TOKENS],
    /// The running circle's `seal_nonce` and `crank_nonce`.
    nonces: (Nonce, Nonce),
    l1: &'a Circle,
    receipts: &'a [Receipt],
}

pub struct Runner {
    pub l1: Rpc,
    /// Where circles run: the rollup, or the same endpoint in local mode.
    pub rollup: Rpc,
    pub key: Keypair,
    pub chit: Chit,
    pub bots: Vec<Keypair>,
    pub http: reqwest::Client,
    /// The Worker's URL and service token, for push events.
    pub worker: Option<(String, String)>,
    pub status: Arc<Mutex<SchedulerStatus>>,
    pub top_up: TopUpPolicy,
    /// Circles seen so far; a delegated circle stays known after a restart
    /// because discovery also asks the delegation program.
    pub known: BTreeSet<Pubkey>,
    pub host: Host,
    /// The nonce `Ref` is at, when it can change while the service runs.
    ref_nonce: Option<tokio::sync::watch::Receiver<Nonce>>,
    /// Each circle as it ran at the last pass, for push events.
    seen: HashMap<Pubkey, Box<Circle>>,
    /// When each Solana action may next be sent.
    gate: Gate,
    pending: Vec<Pending>,
    /// What each receipt was owed in total when its last `pay` landed: no
    /// other is sent until it is owed more.
    paid: HashMap<(Pubkey, Pubkey, u8), u64>,
    /// When each circle was first seen closed.
    closed_seen: HashMap<Pubkey, i64>,
    /// Every circle read in this pass.
    tables: Vec<Table>,
    discovered: Option<Instant>,
    /// A known circle was not found in this pass.
    missing: bool,
    busy: bool,
    /// The service key was below the host's floor when last asked.
    low_balance: bool,
    /// Tee books are unreadable, including to bidders.
    sealed_bids: HashMap<(Pubkey, Pubkey), (Nonce, u8)>,
}

/// A creator's nonce for `seal`, `schedule` or `init_ref`: random, never
/// all zeros. A pass whose create is refused (`AddressTaken`) sends
/// another next pass.
pub fn fresh_nonce() -> Nonce {
    loop {
        let nonce: Nonce = rand::random();
        if nonce != [0; 8] {
            return nonce;
        }
    }
}

fn account_data(value: &Value) -> Option<Vec<u8>> {
    B64.decode(value["data"][0].as_str()?).ok()
}

async fn balance(rpc: &Rpc, key: &Pubkey) -> Result<u64> {
    let result = rpc
        .call("getBalance", json!([b58(key), {"commitment": "confirmed"}]))
        .await?;
    result["value"].as_u64().context("getBalance: no value")
}

impl Runner {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        l1: Rpc,
        rollup: Rpc,
        key: Keypair,
        chit: Chit,
        bots: Vec<Keypair>,
        worker: Option<(String, String)>,
        known: Vec<Pubkey>,
        status: Arc<Mutex<SchedulerStatus>>,
        top_up: TopUpPolicy,
        host: Host,
    ) -> Self {
        // What an earlier process sent and never saw land.
        let now = now_s();
        let pending = host
            .ledger
            .flying()
            .iter()
            .map(|sent| Pending {
                signature: sent.signature.clone(),
                slot: None,
                estimate: sent.estimate,
                kind: sent.kind,
                sent: Instant::now()
                    .checked_sub(Duration::from_secs(now.saturating_sub(sent.sent_at)))
                    .unwrap_or_else(Instant::now),
            })
            .collect();
        let runner = Self {
            l1,
            rollup,
            key,
            chit,
            bots,
            http: reqwest::Client::new(),
            worker,
            status,
            top_up,
            known: known.into_iter().collect(),
            host,
            ref_nonce: None,
            seen: HashMap::new(),
            gate: Gate::default(),
            pending,
            paid: HashMap::new(),
            closed_seen: HashMap::new(),
            tables: vec![],
            discovered: None,
            missing: false,
            busy: false,
            low_balance: false,
            sealed_bids: HashMap::new(),
        };
        runner.publish();
        runner
    }

    /// Follows `Ref` when the service makes it again (`main::keep_ref`).
    pub fn following(mut self, ref_nonce: tokio::sync::watch::Receiver<Nonce>) -> Self {
        self.ref_nonce = Some(ref_nonce);
        self
    }

    /// How long to wait before the next pass.
    pub fn cadence(&self) -> Duration {
        cadence(self.busy)
    }

    fn rollup_mode(&self) -> bool {
        self.chit.validator != [0; 32]
    }

    /// Accounts of `owner` that start with `disc` (and match `more`), with
    /// their data.
    async fn program_accounts(
        &self,
        owner: &Pubkey,
        disc: &[u8; 8],
        more: Vec<Value>,
    ) -> Result<Vec<(Pubkey, Vec<u8>)>> {
        let mut filters = vec![json!({"memcmp": {"offset": 0, "bytes": b58(disc)}})];
        filters.extend(more);
        let result = self
            .l1
            .call(
                "getProgramAccounts",
                json!([b58(owner), {"encoding": "base64", "commitment": "confirmed", "filters": filters}]),
            )
            .await?;
        result
            .as_array()
            .ok_or_else(|| anyhow!("getProgramAccounts: not a list"))?
            .iter()
            .map(|entry| {
                let key = pubkey(entry["pubkey"].as_str().unwrap_or_default())?;
                let data = account_data(&entry["account"]).ok_or_else(|| anyhow!("no data"))?;
                Ok((key, data))
            })
            .collect()
    }

    /// Circles on mainnet: the program's own, and the delegated ones the
    /// delegation program holds.
    async fn discover(&mut self) -> Result<()> {
        let size = json!({"dataSize": Circle::LEN});
        for owner in [self.chit.program, DELEGATION_PROGRAM_ID.to_bytes()] {
            for (key, _) in self
                .program_accounts(&owner, &Circle::DISC, vec![size.clone()])
                .await?
            {
                self.known.insert(key);
            }
        }
        Ok(())
    }

    async fn send(
        &self,
        rpc: &Rpc,
        signer: &Keypair,
        instructions: &[Instruction],
    ) -> Result<String> {
        let blockhash = rpc.latest_blockhash().await?;
        let (wire, _) = sign_transaction(signer, instructions, &blockhash)?;
        rpc.send_transaction(&wire).await
    }

    fn count(&self, name: &str) {
        *self
            .status
            .lock()
            .expect("status lock")
            .sent
            .entry(name.to_string())
            .or_default() += 1;
    }

    /// One Solana transaction paid by the service key, inside the day's
    /// budget. `Ok(true)` when it was sent; `Ok(false)` when it waits (the
    /// last one is in flight or was refused not long ago) or the budget
    /// has no room for `estimate`.
    ///
    /// Its estimate is written to the ledger before it is sent and stays
    /// there until `settle` sees it land or expire, so a process that dies
    /// in between cannot spend the same lamports again.
    async fn spend(
        &mut self,
        slot: Slot,
        instructions: Vec<Instruction>,
        estimate: u64,
        kind: Kind,
    ) -> Result<bool> {
        let now = Instant::now();
        let flying = self.pending.iter().any(|sent| sent.slot == Some(slot));
        if flying || !self.gate.ready(&slot, now) {
            return Ok(false);
        }
        if !self.host.ledger.allows(estimate) {
            tracing::debug!(
                "{} for {} waits: no room in the day's budget",
                slot.1,
                b58(&slot.0)
            );
            return Ok(false);
        }
        let refusal = |gate: &mut Gate, error: anyhow::Error| {
            let wait = gate.fail(slot, now).as_secs();
            error.context(format!(
                "{} for {} (next try in {wait} s)",
                slot.1,
                b58(&slot.0)
            ))
        };
        let signed = match self.l1.latest_blockhash().await {
            Ok(blockhash) => sign_transaction(&self.key, &instructions, &blockhash),
            Err(error) => Err(error),
        };
        let (wire, signature) = match signed {
            Ok(signed) => signed,
            Err(error) => return Err(refusal(&mut self.gate, error)),
        };
        let signature = b58(&signature);
        let held = self.host.ledger.sent(Flying {
            signature: signature.clone(),
            estimate,
            sent_at: now_s(),
            kind,
        });
        if !held {
            bail!(
                "{} for {} was not sent: the ledger could not be written",
                slot.1,
                b58(&slot.0)
            );
        }
        let sent = match self.l1.send_transaction(&wire).await {
            Err(error) if refused(&error) => {
                self.host.ledger.settle(&signature, None);
                return Err(refusal(&mut self.gate, error));
            }
            // Not answered: it may have been taken. `settle` finds out.
            other => other,
        };
        self.gate.sent(slot, now, IN_FLIGHT);
        self.pending.push(Pending {
            signature,
            slot: Some(slot),
            estimate,
            kind,
            sent: now,
        });
        match sent {
            Ok(_) => {
                self.count(slot.1);
                Ok(true)
            }
            Err(error) => Err(error.context(format!("{} for {}", slot.1, b58(&slot.0)))),
        }
    }

    /// What the fee payer of a landed transaction paid, if the RPC says.
    async fn measure(&self, signature: &str) -> Option<Measured> {
        let options = json!({"commitment": "confirmed", "encoding": "json", "maxSupportedTransactionVersion": 0});
        let transaction = self
            .l1
            .call("getTransaction", json!([signature, options]))
            .await
            .ok()?;
        measured(&transaction)
    }

    /// Finds out what became of every transaction in flight. One that
    /// landed is charged to the day's budget; one that expired is not.
    async fn settle(&mut self) -> Result<()> {
        if self.pending.is_empty() {
            return Ok(());
        }
        let signatures: Vec<&str> = self
            .pending
            .iter()
            .map(|sent| sent.signature.as_str())
            .collect();
        let result = self
            .l1
            .call("getSignatureStatuses", json!([signatures]))
            .await?;
        let statuses = result["value"]
            .as_array()
            .filter(|statuses| statuses.len() == self.pending.len())
            .context("getSignatureStatuses: not one status for each signature")?
            .clone();
        let now = Instant::now();
        for (sent, status) in std::mem::take(&mut self.pending).into_iter().zip(statuses) {
            let name = sent.slot.map_or("transaction", |slot| slot.1);
            match landing(&status, now.duration_since(sent.sent)) {
                Landing::Waiting => self.pending.push(sent),
                Landing::Expired => {
                    self.host.ledger.settle(&sent.signature, None);
                    if let Some(slot) = sent.slot {
                        self.gate.fail(slot, now);
                    }
                    self.fail(&anyhow!("{name} {} never landed", sent.signature));
                }
                Landing::Failed => {
                    self.host.ledger.settle(&sent.signature, Some(FEE));
                    if let Some(slot) = sent.slot {
                        self.gate.fail(slot, now);
                    }
                    self.fail(&anyhow!(
                        "{name} {} failed on Solana: {}",
                        sent.signature,
                        status["err"]
                    ));
                }
                Landing::Landed => {
                    let took = self.measure(&sent.signature).await;
                    let cost = landed_cost(&sent.kind, sent.estimate, took);
                    self.host.ledger.settle(&sent.signature, Some(cost));
                    self.landed(sent, now);
                }
            }
        }
        Ok(())
    }

    fn landed(&mut self, sent: Pending, now: Instant) {
        if let Some(slot) = sent.slot {
            let rest = match slot.1 {
                "create" => CREATE_AGAIN_AFTER,
                "start" => START_AGAIN_AFTER,
                "topUp" => TOP_UP_AGAIN_AFTER,
                _ => Duration::ZERO,
            };
            self.gate.landed(slot, now, rest);
        }
        match (sent.kind, sent.slot) {
            (Kind::Create { circle }, _) => {
                self.host.ledger.created();
                self.known.insert(circle);
            }
            (
                Kind::Close {
                    circle,
                    rounds: Some(rounds),
                },
                _,
            ) => self.host.ledger.finished(Finished {
                circle: b58(&circle),
                rounds,
                closed_at: now_s(),
                close_signature: sent.signature,
            }),
            (Kind::Pay { owed }, Some(slot)) => {
                self.paid.insert((slot.0, slot.2, slot.3), owed);
            }
            _ => {}
        }
    }

    /// A delegated fee payer's balance in the rollup, noted in the status.
    async fn rollup_balance(&self, account: &Pubkey, len: usize) -> Result<u64> {
        let lamports = balance(&self.rollup, account)
            .await
            .with_context(|| format!("the rollup balance of {}", b58(account)))?;
        let mut status = self.status.lock().expect("status lock");
        let payer = status.fee_payers.entry(b58(account)).or_default();
        payer.rollup_lamports = lamports;
        payer.spendable_lamports = lamports.saturating_sub(rent_exempt(len));
        Ok(lamports)
    }

    /// Sends `amount` lamports from the reporter key on mainnet to the
    /// delegated `account` in the rollup, unless one is already on its way
    /// or the key cannot spare it.
    async fn send_top_up(&mut self, account: &Pubkey, amount: u64) -> Result<()> {
        let slot: Slot = (*account, "topUp", NOBODY, 0);
        if !self.gate.ready(&slot, Instant::now()) {
            return Ok(());
        }
        let keeper = self.key.pubkey();
        let available = balance(&self.l1, &keeper).await?;
        if !affordable(available, amount) {
            self.gate.fail(slot, Instant::now());
            bail!(
                "{} needs a top-up but the reporter {} holds only {available} lamports: fund it",
                b58(account),
                b58(&keeper)
            );
        }
        let instruction = delegated_lamports_transfer(&keeper, account, amount, &rand::random())?;
        let estimate = FEE.saturating_add(amount);
        if self
            .spend(slot, vec![instruction], estimate, Kind::Plain)
            .await?
        {
            let mut status = self.status.lock().expect("status lock");
            let payer = status.fee_payers.entry(b58(account)).or_default();
            payer.top_ups += 1;
            payer.last_top_up_at = Some(now_s());
        }
        Ok(())
    }

    /// The sponsor pays the rent of `Ref` in the rollup.
    async fn sponsor(&mut self) -> Result<()> {
        let sponsor = self.chit.sponsor();
        let lamports = self.rollup_balance(&sponsor, Sponsor::LEN).await?;
        match top_up(lamports, Sponsor::LEN, &self.top_up) {
            Some(amount) => self.send_top_up(&sponsor, amount).await,
            None => Ok(()),
        }
    }

    async fn act(&mut self, circle: &Pubkey, acting: &Acting<'_>, action: Action) -> Result<()> {
        let (chit, me) = (self.chit, self.key.pubkey());
        let (sealed, crank) = acting.nonces;
        let slot = |name: &'static str| -> Slot { (*circle, name, NOBODY, 0) };
        let (name, instructions) = match action {
            // Solana: the service key pays, inside the day's budget.
            Action::TopUp { amount } => return self.send_top_up(circle, amount).await,
            Action::Start => {
                // The seed salts the request; the draw is the VRF's.
                let mut seed = [0u8; 32];
                seed[..8].copy_from_slice(&now_s().to_le_bytes());
                let start = vec![chit.start(&me, circle, &seed)];
                let cost = FEE + VRF_FEE;
                return self
                    .spend(slot("start"), start, cost, Kind::Plain)
                    .await
                    .map(drop);
            }
            Action::Activate => {
                let activate = vec![set_compute_unit_limit(400_000), chit.activate(&me, circle)];
                let cost = FEE + DELEGATION_RENT;
                return self
                    .spend(slot("activate"), activate, cost, Kind::Plain)
                    .await
                    .map(drop);
            }
            Action::Cancel => {
                let cancel = vec![Instruction {
                    program_id: chit.program,
                    accounts: vec![feed_kit::solana::AccountMeta {
                        pubkey: *circle,
                        is_signer: false,
                        is_writable: true,
                    }],
                    data: vec![chit::opcode::CANCEL],
                }];
                return self
                    .spend(slot("cancel"), cancel, FEE, Kind::Plain)
                    .await
                    .map(drop);
            }
            Action::Pay { wallet, k } => {
                let owed = acting
                    .receipts
                    .iter()
                    .find(|receipt| receipt.wallet == wallet)
                    .map_or(0, |receipt| owed(acting.l1, receipt, k as usize));
                // The `pay` for this much landed already; the receipt read
                // in this pass may not show it yet.
                let key = (*circle, wallet, k);
                if self.paid.get(&key).is_some_and(|paid| *paid >= owed) {
                    return Ok(());
                }
                // `pay` sends only to the wallet's own token account, and
                // the circle cannot be closed with tokens left in its
                // vault: make the account when the wallet closed it.
                let mint = acting.mint[k as usize];
                let pay = vec![
                    chit.create_token_account(&me, &wallet, &mint),
                    chit.pay(circle, &wallet, &mint, k),
                ];
                let cost = FEE + TOKEN_ACCOUNT_RENT;
                return self
                    .spend((*circle, "pay", wallet, k), pay, cost, Kind::Pay { owed })
                    .await
                    .map(drop);
            }
            Action::Record { seat, member } => {
                let record = vec![chit.record_seat(circle, seat, &member)];
                return self
                    .spend((*circle, "record", member, seat), record, FEE, Kind::Plain)
                    .await
                    .map(drop);
            }
            // The rollup: no fee.
            Action::Seal { tee } => (
                "seal",
                vec![chit.seal(&me, circle, tee, &fresh_nonce(), &sealed)],
            ),
            Action::Schedule => (
                "schedule",
                vec![chit.schedule(circle, &sealed, &fresh_nonce(), &crank)],
            ),
            Action::Credit { wallet } => ("credit", vec![chit.credit(circle, &wallet)]),
            Action::Tick => ("tick", vec![chit.tick(circle, &sealed)]),
            Action::Finish => ("finish", vec![chit.finish(circle, &sealed, &crank)]),
        };
        self.send(&self.rollup, &self.key, &instructions)
            .await
            .with_context(|| format!("{name} for {}", b58(circle)))?;
        self.count(name);
        Ok(())
    }

    /// One Solana transaction a bot pays for itself. A refused one waits
    /// before its next try; an accepted one is not repeated while it can
    /// still land.
    async fn bot_l1(
        &mut self,
        slot: Slot,
        index: usize,
        instructions: &[Instruction],
    ) -> Result<()> {
        let now = Instant::now();
        if !self.gate.ready(&slot, now) {
            return Ok(());
        }
        match self.send(&self.l1, &self.bots[index], instructions).await {
            Ok(_) => {
                self.gate.sent(slot, now, BOT_AGAIN_AFTER);
                self.count("bot");
                Ok(())
            }
            Err(error) => {
                let wait = self.gate.fail(slot, now).as_secs();
                Err(error.context(format!(
                    "{} of {} in {} (next try in {wait} s)",
                    slot.1,
                    b58(&slot.2),
                    b58(&slot.0)
                )))
            }
        }
    }

    /// `circle` is the circle where it runs; `delegated` says whether the
    /// delegation program holds it on Solana.
    async fn bots(
        &mut self,
        address: &Pubkey,
        circle: &Circle,
        delegated: bool,
        receipts: &[Receipt],
    ) {
        if self.bots.is_empty() || !is_table(circle) {
            return;
        }
        let nonce = circle.seal_nonce;
        let wallets: Vec<Pubkey> = self.bots.iter().map(Keypair::pubkey).collect();
        let book: Option<Book> = if circle.status == STATUS_ACTIVE
            && circle.phase == PHASE_OPEN
            && circle.sealing == SEALING_COMMIT_REVEAL
        {
            match self.rollup.account(&self.chit.bids(address, &nonce)).await {
                Ok(data) => data
                    .and_then(|data| read::<Book>(&data))
                    .filter(|book| book.round == circle.round && book.circle == *address),
                Err(error) => return self.fail(&error),
            }
        } else {
            None
        };
        let people = humans(circle, &wallets);
        let now = now_s() as i64;
        let join = |wallet: &Pubkey| -> Slot { (*address, "join", *wallet, 0) };
        // A seat a bot's `join` is on its way to is taken.
        let coming = wallets
            .iter()
            .filter(|wallet| self.gate.flying(&join(wallet), Instant::now()))
            .count();
        let mut vacancies =
            usize::from(circle.seats_max.saturating_sub(circle.seats)).saturating_sub(coming);
        for (index, wallet) in wallets.iter().enumerate() {
            let seen = Seen {
                circle,
                delegated,
                humans: people,
                entry: circle
                    .seat_of(wallet)
                    .and_then(|seat| book.as_ref().map(|book| &book.entries[seat])),
                receipt: receipts
                    .iter()
                    .find(|receipt| receipt.wallet == *wallet && receipt.kind == RECEIPT_MEMBER),
            };
            let random = draw(&self.bots[index], address, circle);
            let Some(step) = bot_move(&seen, wallet, now, random) else {
                continue;
            };
            let chit = self.chit;
            let bidder = (*address, *wallet);
            let sent = match step {
                BotMove::Join => {
                    if vacancies == 0 || !self.gate.ready(&join(wallet), Instant::now()) {
                        continue;
                    }
                    vacancies -= 1;
                    // Fund atomically, before anyone can start the full circle.
                    let funded = [
                        chit.join(wallet, address, &circle.mint),
                        chit.deposit(wallet, address, &circle.mint, 0, DEPOSIT),
                    ];
                    self.bot_l1(join(wallet), index, &funded).await
                }
                BotMove::Deposit { amount } => {
                    let deposit = [chit.deposit(wallet, address, &circle.mint, 0, amount)];
                    self.bot_l1((*address, "deposit", *wallet, 0), index, &deposit)
                        .await
                }
                BotMove::CloseReceipt => {
                    let close = [chit.close_receipt(wallet, address)];
                    self.bot_l1((*address, "closeReceipt", *wallet, 0), index, &close)
                        .await
                }
                BotMove::Bid { seat, discount_bps } => {
                    if self.sealed_bids.get(&bidder) == Some(&(nonce, circle.round)) {
                        continue;
                    }
                    let bid =
                        chit.place_bid_plain(wallet, None, (address, &nonce), seat, discount_bps);
                    let sent = self.bot_rollup(index, bid).await;
                    if sent.is_ok() {
                        self.sealed_bids.insert(bidder, (nonce, circle.round));
                    }
                    sent
                }
                BotMove::Commit {
                    seat,
                    discount_bps,
                    salt,
                } => {
                    let commit = chit::sealed::commitment(discount_bps, &salt, seat);
                    let bid = chit.place_bid(wallet, None, (address, &nonce), seat, &commit);
                    self.bot_rollup(index, bid).await
                }
                BotMove::Reveal {
                    seat,
                    discount_bps,
                    salt,
                } => {
                    let reveal =
                        chit.reveal_bid(wallet, None, (address, &nonce), seat, discount_bps, &salt);
                    self.bot_rollup(index, reveal).await
                }
            };
            // One bot's refusal does not cost the others their move.
            if let Err(error) = sent {
                self.fail(&error);
            }
        }
    }

    async fn bot_rollup(&mut self, index: usize, instruction: Instruction) -> Result<()> {
        self.send(&self.rollup, &self.bots[index], &[instruction])
            .await?;
        self.count("bot");
        Ok(())
    }

    /// Everything remembered about a circle that is gone.
    fn forget(&mut self, address: &Pubkey) {
        self.known.remove(address);
        self.seen.remove(address);
        self.gate.forget(address);
        self.paid.retain(|key, _| key.0 != *address);
        self.closed_seen.remove(address);
        self.sealed_bids.retain(|key, _| key.0 != *address);
    }

    /// Reads one circle on both layers and does what it needs. An error is
    /// a failed read: nothing is known about the circle in this pass. What
    /// fails to send is counted and does not stop the rest.
    async fn circle(&mut self, address: Pubkey) -> Result<()> {
        let info = self
            .l1
            .call(
                "getAccountInfo",
                json!([b58(&address), {"encoding": "base64", "commitment": "confirmed"}]),
            )
            .await?;
        let Some(l1) = account_data(&info["value"]).and_then(|data| read::<Circle>(&data)) else {
            // Closed and gone, or not there yet on the node that answered.
            self.forget(&address);
            self.missing = true;
            return Ok(());
        };
        let delegated =
            info["value"]["owner"].as_str() == Some(&b58(&DELEGATION_PROGRAM_ID.to_bytes()));
        if (!delegated && info["value"]["owner"].as_str() != Some(&b58(&self.chit.program)))
            || self.chit.circle(&l1.organiser, l1.id) != address
        {
            self.forget(&address);
            bail!("unexpected owner or circle address");
        }
        let rollup_mode = self.rollup_mode();
        let rollup: Option<Circle> = if delegated {
            self.rollup
                .account(&address)
                .await?
                .and_then(|data| read(&data))
        } else {
            None
        };
        // Forming and drawn circles exist only on base. Bots must join
        // there before the draw and delegation can happen.
        let running = if rollup_mode && delegated {
            rollup.as_ref()
        } else {
            Some(&l1)
        };
        // `Live` and the book are at the nonce the running circle keeps, and
        // so is its crank.
        let nonces = running.map_or(([0; 8], [0; 8]), |circle| {
            (circle.seal_nonce, circle.crank_nonce)
        });
        let (sealed, crank) = nonces;
        let live: Option<Live> = if sealed == [0; 8] || l1.status != STATUS_ACTIVE {
            None
        } else {
            self.rollup
                .account(&self.chit.live(&address, &sealed))
                .await?
                .and_then(|data| read(&data))
        };
        let crank_exists = rollup_mode
            && crank != [0; 8]
            && self
                .rollup
                .account(&self.chit.crank(&address, &crank))
                .await?
                .is_some();
        let circle_filter = json!({"memcmp": {"offset": 16, "bytes": b58(&address)}});
        let receipts: Vec<Receipt> = self
            .program_accounts(&self.chit.program, &Receipt::DISC, vec![circle_filter])
            .await?
            .iter()
            .filter_map(|(_, data)| read(data))
            .collect();
        // A running circle pays for everything it does in the rollup: its
        // top-up goes first.
        let lamports = match (rollup_mode && delegated, rollup.as_ref()) {
            (true, Some(_)) => Some(self.rollup_balance(&address, Circle::LEN).await?),
            _ => None,
        };

        // Read whole: the host and the cadence may count on it.
        let now = now_s() as i64;
        let closed_since =
            (l1.status == STATUS_CLOSED).then(|| *self.closed_seen.entry(address).or_insert(now));
        self.tables.push(Table {
            address,
            organiser: l1.organiser,
            mint: l1.mint,
            terms: is_table(&l1),
            status: l1.status,
            seats: l1.seats,
            seats_max: l1.seats_max,
            fill_deadline: l1.fill_deadline,
            delegated,
            paid_up: receipts
                .iter()
                .all(|receipt| (0..TOKENS).all(|k| owed(&l1, receipt, k) <= receipt.paid[k])),
            closed_since,
            seal_nonce: l1.seal_nonce,
            rounds: l1.rounds,
        });
        self.busy |= busy(&l1);

        let view = View {
            now,
            rollup_mode,
            l1: &l1,
            delegated,
            rollup: rollup.as_ref(),
            live: live.as_ref(),
            crank_exists,
            receipts: &receipts,
        };
        let mut actions: Vec<Action> = fee_payer(&view, lamports, &self.top_up)
            .into_iter()
            .collect();
        actions.extend(decide(&view));
        // On Solana the service key pays only for the circles it organises.
        let actions = for_service(actions, l1.organiser == self.key.pubkey());
        let acting = Acting {
            mint: [l1.mint, l1.alt_mint],
            nonces,
            l1: &l1,
            receipts: &receipts,
        };
        for action in actions {
            if let Err(error) = self.act(&address, &acting, action).await {
                self.fail(&error);
            }
        }
        if let Some(circle) = running {
            if let (Some(before), Some((url, token))) = (self.seen.get(&address), &self.worker) {
                let due = live.as_ref().map_or(0, |live| live.due);
                let events = push::events(before, circle, due);
                push::send(&self.http, url, token, &address, &events).await;
            }
            self.bots(&address, circle, delegated, &receipts).await;
            self.seen.insert(address, Box::new(*circle));
        }
        Ok(())
    }

    /// Creates the next table and closes the finished ones. `complete`:
    /// every known circle was read in this pass, so "no table is open" is
    /// a fact and not a gap.
    async fn host(&mut self, complete: bool) -> Result<()> {
        let (chit, me) = (self.chit, self.key.pubkey());
        let now = now_s() as i64;
        let today = self.host.ledger.today();
        let policy = HostPolicy {
            enabled: self.host.policy.enabled && complete,
            ..self.host.policy
        };
        // Only a new table needs the key's balance.
        let wanted = host_moves(now, &me, &self.tables, &today, u64::MAX, &policy);
        let wanted = wanted.contains(&HostMove::Create { now });
        if !wanted {
            self.low_balance = false;
        }
        let creating = wanted
            && self.gate.ready(&CREATE, Instant::now())
            && !self.pending.iter().any(|sent| sent.slot == Some(CREATE));
        let available = if creating {
            let available = balance(&self.l1, &me).await?;
            self.low_balance = available < policy.balance_floor;
            available
        } else {
            0
        };
        for step in host_moves(now, &me, &self.tables, &today, available, &policy) {
            let sent = match step {
                HostMove::Create { now } => {
                    let terms = table_terms(now, policy.fill_seconds);
                    let circle = chit.circle(&me, terms.id);
                    let create = vec![chit.create_circle(&me, &terms, &self.host.mint, None)];
                    let cost = FEE + BOOK_KEPT;
                    self.spend(CREATE, create, cost, Kind::Create { circle })
                        .await
                }
                HostMove::Close { circle } => {
                    let Some(table) = self.tables.iter().find(|table| table.address == circle)
                    else {
                        continue;
                    };
                    let rounds = (table.status == STATUS_CLOSED).then_some(table.rounds);
                    let close =
                        vec![chit.close_circle(&me, &circle, &table.mint, None, &table.seal_nonce)];
                    let kind = Kind::Close { circle, rounds };
                    self.spend((circle, "close", NOBODY, 0), close, FEE, kind)
                        .await
                }
            };
            if let Err(error) = sent {
                self.fail(&error);
            }
        }
        Ok(())
    }

    /// The host's part of `/status`.
    fn publish(&self) {
        let (me, now) = (self.key.pubkey(), now_s() as i64);
        let (ledger, policy) = (&self.host.ledger, &self.host.policy);
        let today = ledger.today();
        let hosted: Vec<&Table> = self
            .tables
            .iter()
            .filter(|table| table.hosted(&me))
            .collect();
        let mut status = self.host.status.lock().expect("status lock");
        status.enabled = policy.enabled;
        status.key = b58(&me);
        status.table = hosted
            .iter()
            .find(|table| table.open(now))
            .map(|table| b58(&table.address));
        status.hosted = hosted.iter().map(|table| b58(&table.address)).collect();
        status.created_today = today.created;
        status.spent_today = ledger.spent();
        status.daily_budget = ledger.budget();
        let paused = !today.open
            || today.spent.saturating_add(TABLE_COST) > ledger.budget()
            || today.created >= policy.daily_circles
            || self.low_balance;
        if paused && !status.paused && policy.enabled {
            tracing::warn!(
                "host: no new table for now (ledger open: {}, {} of {} lamports spent or held, {} of {} tables today, key below its floor: {})",
                today.open,
                today.spent,
                ledger.budget(),
                today.created,
                policy.daily_circles,
                self.low_balance
            );
        }
        status.paused = paused;
        status.recent = ledger.recent().to_vec();
        status.terms = terms_json(policy.fill_seconds);
    }

    /// One pass over every known circle. An error in one circle is counted
    /// and does not stop the others.
    pub async fn pass(&mut self) {
        if let Some(nonce) = &self.ref_nonce {
            self.chit = self.chit.with_ref_nonce(*nonce.borrow());
        }
        self.host.ledger.roll(now_s());
        if let Err(error) = self.settle().await {
            self.fail(&error);
        }
        if self
            .discovered
            .is_none_or(|at| at.elapsed() >= DISCOVER_EVERY)
        {
            match self.discover().await {
                Ok(()) => self.discovered = Some(Instant::now()),
                Err(error) => self.fail(&error),
            }
        }
        if self.rollup_mode() {
            if let Err(error) = self.sponsor().await {
                self.fail(&error);
            }
        }
        // Until circles were looked for once, none known is not none there.
        let mut complete = self.discovered.is_some();
        self.tables.clear();
        (self.busy, self.missing) = (false, false);
        let circles: Vec<Pubkey> = self.known.iter().copied().collect();
        for address in &circles {
            if let Err(error) = self.circle(*address).await {
                complete = false;
                self.fail(&error);
            }
        }
        if self.missing {
            // Gone, or a node that is behind: look again before a table is
            // made in its place.
            complete = false;
            self.discovered = None;
        }
        if let Err(error) = self.host(complete).await {
            self.fail(&error);
        }
        self.publish();
        let mut status = self.status.lock().expect("status lock");
        status.passes += 1;
        status.circles = circles.len();
        status.last_pass_at = Some(now_s());
    }

    fn fail(&self, error: &anyhow::Error) {
        tracing::warn!("scheduler: {error:#}");
        let mut status = self.status.lock().expect("status lock");
        status.errors += 1;
        status.last_error = Some(format!("{error:#}").chars().take(300).collect());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::TABLE;
    use axum::{routing::post, Json, Router};

    const BLOCKHASH: [u8; 32] = [3; 32];
    const MINT: Pubkey = [9; 32];
    const PERSON: Pubkey = [4; 32];

    /// Every `sendTransaction` a mock RPC got: the wire bytes and options.
    type Sent = Arc<Mutex<Vec<(Vec<u8>, Value)>>>;

    /// A JSON-RPC server. `answer` gives the reply body (`{"result": ..}`
    /// or `{"error": ..}`) for a request, or `None` for the usual one: a
    /// blockhash, and a signature for a transaction.
    async fn mock(
        answer: impl Fn(&Value) -> Option<Value> + Clone + Send + Sync + 'static,
    ) -> (String, Sent, tokio::task::JoinHandle<()>) {
        let sent: Sent = Arc::new(Mutex::new(Vec::new()));
        let log = sent.clone();
        let app = Router::new().route(
            "/",
            post(move |Json(request): Json<Value>| {
                let (answer, log) = (answer.clone(), log.clone());
                async move {
                    let method = request["method"].as_str().unwrap();
                    if method == "sendTransaction" {
                        let wire = B64.decode(request["params"][0].as_str().unwrap()).unwrap();
                        log.lock()
                            .unwrap()
                            .push((wire, request["params"][1].clone()));
                    }
                    Json(answer(&request).unwrap_or_else(|| match method {
                        "getLatestBlockhash" => {
                            json!({"result": {"value": {"blockhash": b58(&BLOCKHASH)}}})
                        }
                        "sendTransaction" => json!({"result": "sent"}),
                        other => panic!("unexpected call: {other}"),
                    }))
                }
            }),
        );
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", server.local_addr().unwrap());
        let task = tokio::spawn(async move { axum::serve(server, app).await.unwrap() });
        (url, sent, task)
    }

    fn bytes<T: Layout>(account: &T) -> Vec<u8> {
        // SAFETY: a Layout is plain integers with no implicit padding, read
        // only for this copy.
        unsafe { core::slice::from_raw_parts((account as *const T).cast::<u8>(), T::LEN) }.to_vec()
    }

    /// A table of `organiser`'s, forming and empty.
    fn table(organiser: Pubkey) -> Box<Circle> {
        // SAFETY: Circle is a Layout of plain integers.
        let mut circle: Box<Circle> = unsafe { Box::new(core::mem::zeroed()) };
        circle.disc = Circle::DISC;
        circle.version = Circle::VERSION;
        circle.organiser = organiser;
        circle.id = 1;
        circle.flags = CIRCLE_PRACTICE;
        circle.alt_index = NO_ALT;
        circle.seats_max = TABLE.seats_max;
        circle.stake = TABLE.stake;
        circle.contribution_units = TABLE.contribution_units;
        circle.window = TABLE.window;
        circle.period = TABLE.period;
        circle.fill_deadline = now_s() as i64 + 600;
        circle.mint = MINT;
        circle
    }

    fn sit(circle: &mut Circle, index: usize, member: Pubkey) {
        circle.seat[index].status = SEAT_ACTIVE;
        circle.seat[index].member = member;
        circle.seats += 1;
    }

    /// The reply to `getAccountInfo` for a circle the program owns.
    fn account(chit: &Chit, circle: &Circle) -> Value {
        json!({"result": {"value": {"owner": b58(&chit.program), "data": [B64.encode(bytes(circle)), "base64"]}}})
    }

    fn service() -> Keypair {
        Keypair::from_seed(&[5; 32])
    }

    fn host(enabled: bool) -> Host {
        Host {
            policy: HostPolicy {
                enabled,
                ..HostPolicy::default()
            },
            ledger: Ledger::memory(60_000_000),
            mint: MINT,
            status: Arc::new(Mutex::new(HostStatus::default())),
        }
    }

    fn runner(l1_url: &str, chit: Chit, bots: Vec<Keypair>, host: Host) -> Runner {
        let (l1, rollup) = senders(l1_url, "http://127.0.0.1:0").unwrap();
        Runner::new(
            l1,
            rollup,
            service(),
            chit,
            bots,
            None,
            vec![],
            Arc::new(Mutex::new(SchedulerStatus::default())),
            TopUpPolicy::default(),
            host,
        )
    }

    fn wires(sent: &Sent) -> Vec<Vec<u8>> {
        sent.lock()
            .unwrap()
            .iter()
            .map(|(wire, _)| wire.clone())
            .collect()
    }

    /// Statuses and transactions as Solana reports a landed transaction
    /// that took `took` lamports from its fee payer.
    fn landed(request: &Value, took: u64) -> Option<Value> {
        match request["method"].as_str().unwrap() {
            "getSignatureStatuses" => {
                let count = request["params"][0].as_array().unwrap().len();
                let status = json!({"confirmationStatus": "confirmed", "err": null});
                Some(json!({"result": {"value": vec![status; count]}}))
            }
            "getTransaction" => Some(json!({"result": {"meta": {
                "fee": 5_000,
                "preBalances": [400_000_000u64],
                "postBalances": [400_000_000u64 - took],
            }}})),
            _ => None,
        }
    }

    #[tokio::test]
    async fn the_l1_sender_simulates_first_and_the_rollup_sender_does_not() {
        let (l1_url, l1_sent, l1_task) = mock(|_| None).await;
        let (rollup_url, rollup_sent, rollup_task) = mock(|_| None).await;
        let (l1, rollup) = senders(&l1_url, &rollup_url).unwrap();
        l1.send_transaction(&[1]).await.unwrap();
        rollup.send_transaction(&[2]).await.unwrap();
        let options = |sent: &Sent| sent.lock().unwrap()[0].1.clone();
        assert_eq!(options(&l1_sent)["skipPreflight"], json!(false));
        assert_eq!(options(&l1_sent)["preflightCommitment"], json!("confirmed"));
        assert_eq!(options(&rollup_sent)["skipPreflight"], json!(true));
        // The runner sends the service key's and the bots' Solana
        // transactions through the first, and nothing else.
        let chit = Chit::new([1; 32]);
        let runner = runner(&l1_url, chit, vec![], host(false));
        assert_eq!(
            (runner.l1.url(), runner.rollup.url()),
            (l1_url.as_str(), "http://127.0.0.1:0")
        );
        runner
            .send(&runner.l1, &runner.key, &[chit.credit(&[2; 32], &[3; 32])])
            .await
            .unwrap();
        assert_eq!(l1_sent.lock().unwrap()[1].1["skipPreflight"], json!(false));
        l1_task.abort();
        rollup_task.abort();
    }

    #[tokio::test]
    async fn two_bots_join_and_fund_on_base_after_one_person() {
        let chit = Chit::new([1; 32]);
        let organiser = service().pubkey();
        let address = chit.circle(&organiser, 1);
        let state = Arc::new(Mutex::new(table(organiser)));
        let served = state.clone();
        let (url, sent, task) = mock(move |request| match request["method"].as_str().unwrap() {
            "getAccountInfo" => Some(account(&chit, &served.lock().unwrap())),
            "getProgramAccounts" => Some(json!({"result": []})),
            _ => None,
        })
        .await;
        // Three keys for a table with two seats left.
        let bots: Vec<_> = (10..13).map(|i| Keypair::from_seed(&[i; 32])).collect();
        let circle = **state.lock().unwrap();
        let expected: Vec<_> = bots
            .iter()
            .take(2)
            .map(|bot| {
                let wallet = bot.pubkey();
                let funded = [
                    chit.join(&wallet, &address, &circle.mint),
                    chit.deposit(&wallet, &address, &circle.mint, 0, DEPOSIT),
                ];
                sign_transaction(bot, &funded, &BLOCKHASH).unwrap().0
            })
            .collect();
        let mut runner = runner(&url, chit, bots, host(true));

        // Nobody sits at the table: the bots stay away.
        runner.circle(address).await.unwrap();
        assert_eq!(wires(&sent), Vec::<Vec<u8>>::new());
        assert!(!runner.busy);
        // A person joins: two bots take the other seats, each with its
        // deposit, in transactions Solana simulates first.
        sit(&mut state.lock().unwrap(), 0, PERSON);
        runner.circle(address).await.unwrap();
        assert_eq!(wires(&sent), expected);
        assert!(sent
            .lock()
            .unwrap()
            .iter()
            .all(|(_, options)| options["skipPreflight"] == json!(false)));
        assert!(runner.busy);
        assert_eq!((cadence(true).as_secs(), cadence(false).as_secs()), (2, 10));
        // The next pass still reads one seat taken: nothing is sent twice,
        // and the third key does not go for a seat that is on its way.
        runner.circle(address).await.unwrap();
        assert_eq!(wires(&sent).len(), 2);
        assert_eq!(runner.status.lock().unwrap().errors, 0);
        task.abort();
    }

    #[tokio::test]
    async fn the_service_key_starts_only_its_own_table() {
        let chit = Chit::new([1; 32]);
        let me = service().pubkey();
        let full = |organiser: Pubkey| {
            let mut circle = table(organiser);
            for (index, member) in [PERSON, [10; 32], [11; 32]].into_iter().enumerate() {
                sit(&mut circle, index, member);
            }
            circle
        };
        let (theirs, ours) = (full([2; 32]), full(me));
        let addresses = [chit.circle(&[2; 32], 1), chit.circle(&me, 1)];
        let (url, sent, task) = mock(move |request| match request["method"].as_str().unwrap() {
            "getAccountInfo" => {
                let asked = request["params"][0].as_str().unwrap();
                let circle = if asked == b58(&addresses[0]) {
                    &theirs
                } else {
                    &ours
                };
                Some(account(&chit, circle))
            }
            "getProgramAccounts" => Some(json!({"result": []})),
            _ => None,
        })
        .await;
        let mut runner = runner(&url, chit, vec![], host(true));
        // Full and ready, but someone else's: its members start it.
        runner.circle(addresses[0]).await.unwrap();
        assert_eq!(wires(&sent).len(), 0);
        // The service key's own: `start`, simulated first.
        runner.circle(addresses[1]).await.unwrap();
        let (wire, options) = sent.lock().unwrap()[0].clone();
        assert_eq!(wire[wire.len() - 33], chit::opcode::START);
        assert_eq!(options["skipPreflight"], json!(false));
        // Held in the budget while it is in flight, and not sent again.
        assert_eq!(
            (runner.host.ledger.spent(), runner.host.ledger.today().spent),
            (0, FEE + VRF_FEE)
        );
        runner.circle(addresses[1]).await.unwrap();
        assert_eq!(wires(&sent).len(), 1);
        assert_eq!(runner.status.lock().unwrap().sent["start"], 1);
        task.abort();
    }

    #[tokio::test]
    async fn a_refused_send_is_not_retried_every_pass_and_charges_nothing() {
        let chit = Chit::new([1; 32]);
        let me = service().pubkey();
        let mut circle = table(me);
        for (index, member) in [PERSON, [10; 32], [11; 32]].into_iter().enumerate() {
            sit(&mut circle, index, member);
        }
        let address = chit.circle(&me, 1);
        let (url, sent, task) = mock(move |request| {
            match request["method"].as_str().unwrap() {
                "getAccountInfo" => Some(account(&chit, &circle)),
                "getProgramAccounts" => Some(json!({"result": []})),
                // What a failed simulation answers.
                "sendTransaction" => Some(json!({"error": {
                    "code": -32002,
                    "message": "Transaction simulation failed: custom program error: 0x1770",
                }})),
                _ => None,
            }
        })
        .await;
        let mut runner = runner(&url, chit, vec![], host(true));
        for _ in 0..3 {
            runner.circle(address).await.unwrap();
        }
        // One attempt, counted as a failure; the next waits 15 s.
        assert_eq!(wires(&sent).len(), 1);
        let status = runner.status.lock().unwrap().clone();
        assert_eq!(status.errors, 1);
        assert!(status.last_error.unwrap().contains("next try in 15 s"));
        assert!(!status.sent.contains_key("start"));
        let slot: Slot = (address, "start", NOBODY, 0);
        let now = Instant::now();
        assert!(!runner.gate.ready(&slot, now + Duration::from_secs(13)));
        assert!(runner.gate.ready(&slot, now + Duration::from_secs(15)));
        // Refused: nothing in flight, nothing spent.
        assert!(runner.pending.is_empty() && runner.host.ledger.flying().is_empty());
        assert_eq!(runner.host.ledger.today().spent, 0);
        assert!(refused(&anyhow!("sendTransaction: {{\"code\":-32002}}")));
        // A send that was never answered may have been taken: it stays in
        // flight until Solana says.
        let lost = anyhow!("timed out").context("sendTransaction: request failed");
        assert!(!refused(&lost));
        task.abort();
    }

    #[tokio::test]
    async fn pay_carries_the_token_account_creation() {
        let chit = Chit::new([1; 32]);
        let me = service().pubkey();
        let address = chit.circle(&me, 1);
        // Closed and back on Solana; the person took 50 out and was never
        // paid (the action a commit carries was dropped).
        let mut circle = table(me);
        sit(&mut circle, 0, PERSON);
        circle.status = STATUS_CLOSED;
        circle.rounds = 3;
        circle.seat[0].credited[0] = 105_000_000;
        circle.seat[0].withdrawn[0] = 50_000_000;
        let state = Arc::new(Mutex::new(circle));
        // SAFETY: Receipt is a Layout of plain integers.
        let mut receipt: Receipt = unsafe { core::mem::zeroed() };
        receipt.disc = Receipt::DISC;
        receipt.version = Receipt::VERSION;
        receipt.kind = RECEIPT_MEMBER;
        receipt.circle = address;
        receipt.wallet = PERSON;
        receipt.deposited[0] = 105_000_000;
        let receipt_address = b58(&chit.receipt(&address, &PERSON));
        let (served, landing) = (state.clone(), Arc::new(Mutex::new(false)));
        let lands = landing.clone();
        let (url, sent, task) = mock(move |request| {
            match request["method"].as_str().unwrap() {
                "getAccountInfo" => Some(account(&chit, &served.lock().unwrap())),
                // Stale on purpose: the receipt never shows what was paid.
                "getProgramAccounts" => Some(json!({"result": [{
                    "pubkey": receipt_address,
                    "account": {"data": [B64.encode(bytes(&receipt)), "base64"]},
                }]})),
                "getSignatureStatuses" if !*lands.lock().unwrap() => {
                    Some(json!({"result": {"value": [null]}}))
                }
                _ => landed(request, 5_000 + TOKEN_ACCOUNT_RENT),
            }
        })
        .await;
        let mut runner = runner(&url, chit, vec![], host(false));
        runner.circle(address).await.unwrap();
        // One transaction: the person's token account, made if it is not
        // there, then the payment into it.
        let expected = sign_transaction(
            &service(),
            &[
                chit.create_token_account(&me, &PERSON, &MINT),
                chit.pay(&address, &PERSON, &MINT, 0),
            ],
            &BLOCKHASH,
        )
        .unwrap()
        .0;
        assert_eq!(wires(&sent), [expected]);
        assert_eq!(sent.lock().unwrap()[0].1["skipPreflight"], json!(false));

        // In flight: not sent again, and not charged yet.
        runner.settle().await.unwrap();
        runner.circle(address).await.unwrap();
        assert_eq!(wires(&sent).len(), 1);
        assert_eq!(runner.host.ledger.spent(), 0);
        // Landed: charged what it took, the account's rent included.
        *landing.lock().unwrap() = true;
        runner.settle().await.unwrap();
        assert_eq!(runner.host.ledger.spent(), 5_000 + TOKEN_ACCOUNT_RENT);
        assert!(runner.host.ledger.flying().is_empty());
        // A receipt that still reads unpaid is not paid a second time.
        runner.circle(address).await.unwrap();
        assert_eq!(wires(&sent).len(), 1);
        // Owed more than was paid then: one more.
        state.lock().unwrap().seat[0].withdrawn[0] = 60_000_000;
        runner.circle(address).await.unwrap();
        assert_eq!(wires(&sent).len(), 2);
        assert_eq!(runner.status.lock().unwrap().errors, 0);

        // Still owed: the host does not close the table, linger or not.
        runner.closed_seen.insert(address, 0);
        runner.tables.clear();
        runner.circle(address).await.unwrap();
        assert!(!runner.tables[0].paid_up && runner.tables[0].hosted(&me));
        runner.host(true).await.unwrap();
        assert_eq!(wires(&sent).len(), 2);
        task.abort();
    }

    #[tokio::test]
    async fn the_host_sends_one_create_and_charges_it_when_it_lands() {
        let chit = Chit::new([1; 32]);
        let me = service().pubkey();
        let (url, sent, task) = mock(move |request| {
            match request["method"].as_str().unwrap() {
                "getBalance" => Some(json!({"result": {"value": 400_000_000u64}})),
                // The rent and the prefund leave the key with the fee.
                _ => landed(request, 86_700_000),
            }
        })
        .await;

        // A ledger that says the day is spent (the file was missing):
        // nothing is created, and nothing is asked of the RPC.
        let dir = crate::spend::tests::Dir::new("host");
        std::fs::write(dir.0.join("stray"), "").unwrap();
        let mut closed = host(true);
        closed.ledger = Ledger::open(&dir.0, 60_000_000, now_s());
        let mut shut = runner(&url, chit, vec![], closed);
        shut.host(true).await.unwrap();
        shut.publish();
        assert_eq!(wires(&sent).len(), 0);
        assert!(shut.host.status.lock().unwrap().paused);

        let mut runner = runner(&url, chit, vec![], host(true));
        // Not every circle was read: no table is made on a guess.
        runner.host(false).await.unwrap();
        assert_eq!(wires(&sent).len(), 0);
        runner.host(true).await.unwrap();
        let (wire, options) = sent.lock().unwrap()[0].clone();
        assert_eq!(wire[wire.len() - 71], chit::opcode::CREATE_CIRCLE);
        assert_eq!(options["skipPreflight"], json!(false));
        // In flight: no second table.
        runner.host(true).await.unwrap();
        assert_eq!(wires(&sent).len(), 1);
        assert_eq!(runner.host.ledger.today().created, 0);

        // Landed: counted, charged the fee and the book it leaves behind
        // (the rest returns at close), and known before discovery finds it.
        runner.settle().await.unwrap();
        let today = runner.host.ledger.today();
        assert_eq!((today.created, today.spent), (1, FEE + BOOK_KEPT));
        assert_eq!(runner.known.len(), 1);
        let created = *runner.known.iter().next().unwrap();
        let terms = &wire[wire.len() - 70..];
        let id = u64::from_le_bytes(terms[..8].try_into().unwrap());
        assert_eq!(created, chit.circle(&me, id));
        assert!(now_s() - id < 60);
        let deadline = i64::from_le_bytes(terms[54..62].try_into().unwrap());
        assert_eq!(deadline, id as i64 + 30 * 86_400);
        // And no other straight after, while it may not show yet.
        runner.host(true).await.unwrap();
        assert_eq!(wires(&sent).len(), 1);

        runner.publish();
        let status = runner.host.status.lock().unwrap().clone();
        assert!(status.enabled && !status.paused);
        assert_eq!(status.key, b58(&me));
        assert_eq!((status.created_today, status.spent_today), (1, 895_880));
        assert_eq!(status.daily_budget, 60_000_000);
        assert_eq!(status.terms["seatsMax"], 3);
        task.abort();
    }

    #[tokio::test]
    async fn a_pass_hosts_only_after_it_has_looked_for_circles() {
        let chit = Chit::new([1; 32]);
        let found = Arc::new(Mutex::new(false));
        let finds = found.clone();
        let (l1_url, sent, l1_task) =
            mock(move |request| match request["method"].as_str().unwrap() {
                "getProgramAccounts" if !*finds.lock().unwrap() => {
                    Some(json!({"error": {"code": 429, "message": "slow down"}}))
                }
                "getProgramAccounts" => Some(json!({"result": []})),
                "getBalance" => Some(json!({"result": {"value": 400_000_000u64}})),
                "getSignatureStatuses" => Some(json!({"result": {"value": [null]}})),
                _ => None,
            })
            .await;
        // The rollup: the sponsor holds enough, so nothing is topped up.
        let (rollup_url, rollup_sent, rollup_task) = mock(|request| {
            (request["method"] == "getBalance")
                .then(|| json!({"result": {"value": 100_000_000u64}}))
        })
        .await;
        let (l1, rollup) = senders(&l1_url, &rollup_url).unwrap();
        let mut runner = Runner::new(
            l1,
            rollup,
            service(),
            chit,
            vec![],
            None,
            vec![],
            Arc::new(Mutex::new(SchedulerStatus::default())),
            TopUpPolicy::default(),
            host(true),
        );
        // Circles could not be looked for: "none known" is not "none
        // there", and no table is made.
        runner.pass().await;
        assert_eq!(wires(&sent).len(), 0);
        assert_eq!(runner.status.lock().unwrap().errors, 1);
        // Looked, and there is none: the first table.
        *found.lock().unwrap() = true;
        runner.pass().await;
        assert_eq!(wires(&sent).len(), 1);
        // In flight at the next pass: still one. Nobody sits anywhere, so
        // passes are 10 s apart.
        runner.pass().await;
        assert_eq!(wires(&sent).len(), 1);
        assert_eq!(runner.cadence(), Duration::from_secs(10));
        let status = runner.status.lock().unwrap().clone();
        assert_eq!((status.passes, status.errors), (3, 1));
        assert_eq!(status.sent["create"], 1);
        // Nothing of this went to the rollup.
        assert_eq!(wires(&rollup_sent).len(), 0);
        l1_task.abort();
        rollup_task.abort();
    }

    #[tokio::test]
    async fn the_host_closes_a_finished_table_and_remembers_it() {
        let chit = Chit::new([1; 32]);
        let me = service().pubkey();
        let address = chit.circle(&me, 1);
        let mut circle = table(me);
        sit(&mut circle, 0, PERSON);
        circle.status = STATUS_CLOSED;
        circle.rounds = 3;
        circle.seal_nonce = [7; 8];
        let (url, sent, task) = mock(move |request| {
            match request["method"].as_str().unwrap() {
                "getAccountInfo" => Some(account(&chit, &circle)),
                "getProgramAccounts" => Some(json!({"result": []})),
                // The rent comes back: the key ends with more than before.
                "getTransaction" => Some(json!({"result": {"meta": {
                    "fee": 5_000,
                    "preBalances": [100_000_000u64],
                    "postBalances": [185_000_000u64],
                }}})),
                _ => landed(request, 0),
            }
        })
        .await;
        // Hosting is off: tables there are still closed for their rent.
        let mut runner = runner(&url, chit, vec![], host(false));
        // Just seen closed: it stays readable for ten minutes.
        runner.circle(address).await.unwrap();
        runner.host(true).await.unwrap();
        assert_eq!(wires(&sent).len(), 0);
        // Ten minutes on.
        runner.closed_seen.insert(address, now_s() as i64 - 600);
        runner.tables.clear();
        runner.circle(address).await.unwrap();
        runner.host(true).await.unwrap();
        let expected = sign_transaction(
            &service(),
            &[chit.close_circle(&me, &address, &MINT, None, &[7; 8])],
            &BLOCKHASH,
        )
        .unwrap()
        .0;
        assert_eq!(wires(&sent), [expected]);
        runner.settle().await.unwrap();
        // The fee is spent; what came back is not income.
        assert_eq!(runner.host.ledger.spent(), FEE);
        let recent = runner.host.ledger.recent();
        assert_eq!(recent.len(), 1);
        assert_eq!(
            (recent[0].circle.clone(), recent[0].rounds),
            (b58(&address), 3)
        );
        let signature = bs58::decode(&recent[0].close_signature).into_vec().unwrap();
        assert_eq!(signature.len(), 64);
        task.abort();
    }
}
