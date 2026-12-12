//! The loops: read both layers, ask `scheduler::decide`, `bots::bot_move`
//! and `push::events` what to do, and send it. Everything decided is in
//! those pure functions; this file is the RPC around them and has only
//! been compiled, not run against a cluster.

use std::{
    collections::{BTreeSet, HashMap},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{anyhow, bail, Context, Result};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chit::state::*;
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
    bots::{bot_move, draw, practice_terms, BotMove, DEPOSIT},
    ix::Chit,
    push,
    scheduler::{
        affordable, decide, fee_payer, read, rent_exempt, top_up, Action, TopUpPolicy, View,
    },
    status::SchedulerStatus,
};

/// A VRF request is not repeated within this long.
const START_AGAIN_AFTER: Duration = Duration::from_secs(120);
/// Nor a top-up of the same account: it reached a local rollup in about
/// half a second, and a pass must not stack them while one is on its way.
const TOP_UP_AGAIN_AFTER: Duration = Duration::from_secs(120);
/// Nor a `pay` of the same receipt and token. A pay that cannot land (the
/// member's token account frozen or closed; on a local rollup the token
/// program refused it, AccountFrozen, and its sender still paid the 5,000
/// lamport fee) would otherwise go out every pass, and nothing here waits
/// to see it fail. The first pay of what a commit left owed goes out at once.
// ponytail: keyed by receipt and token, not by amount, so a second payment
// owed within this time of the last pay waits for it when its action was
// dropped too; key by the amount owed if that delay matters.
const PAY_AGAIN_AFTER: Duration = Duration::from_secs(600);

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
    /// Each circle as it ran at the last pass, for push events.
    seen: HashMap<Pubkey, Box<Circle>>,
    started: HashMap<Pubkey, Instant>,
    topped: HashMap<Pubkey, Instant>,
    paid: HashMap<(Pubkey, Pubkey, u8), Instant>,
    /// Tee books are unreadable, including to bidders.
    sealed_bids: HashMap<(Pubkey, Pubkey), (Nonce, u8)>,
}

/// A creator's nonce for `seal` or `schedule`: random, never all zeros.
/// A pass whose create is refused (`AddressTaken`) sends another next pass.
fn fresh_nonce() -> Nonce {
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
    ) -> Self {
        Self {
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
            seen: HashMap::new(),
            started: HashMap::new(),
            topped: HashMap::new(),
            paid: HashMap::new(),
            sealed_bids: HashMap::new(),
        }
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
        if self
            .topped
            .get(account)
            .is_some_and(|at| at.elapsed() < TOP_UP_AGAIN_AFTER)
        {
            return Ok(());
        }
        let keeper = self.key.pubkey();
        let available = balance(&self.l1, &keeper).await?;
        if !affordable(available, amount) {
            bail!(
                "{} needs a top-up but the reporter {} holds only {available} lamports: fund it",
                b58(account),
                b58(&keeper)
            );
        }
        let instruction = delegated_lamports_transfer(&keeper, account, amount, &rand::random())?;
        self.send(&self.l1, &self.key, &[instruction])
            .await
            .with_context(|| format!("top-up of {}", b58(account)))?;
        self.topped.insert(*account, Instant::now());
        self.count("topUp");
        let mut status = self.status.lock().expect("status lock");
        let payer = status.fee_payers.entry(b58(account)).or_default();
        payer.top_ups += 1;
        payer.last_top_up_at = Some(now_s());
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

    /// `nonces` are the running circle's `seal_nonce` and `crank_nonce`.
    async fn act(
        &mut self,
        circle: &Pubkey,
        mint: [Pubkey; TOKENS],
        (sealed, crank): (Nonce, Nonce),
        action: Action,
    ) -> Result<()> {
        let (chit, me) = (self.chit, self.key.pubkey());
        let (name, instructions) = match action {
            Action::TopUp { amount } => return self.send_top_up(circle, amount).await,
            Action::Start => {
                if self
                    .started
                    .get(circle)
                    .is_some_and(|at| at.elapsed() < START_AGAIN_AFTER)
                {
                    return Ok(());
                }
                self.started.insert(*circle, Instant::now());
                // The seed salts the request; the draw is the VRF's.
                let mut seed = [0u8; 32];
                seed[..8].copy_from_slice(&now_s().to_le_bytes());
                ("start", vec![chit.start(&me, circle, &seed)])
            }
            Action::Activate => (
                "activate",
                vec![set_compute_unit_limit(400_000), chit.activate(&me, circle)],
            ),
            Action::Cancel => (
                "cancel",
                vec![Instruction {
                    program_id: chit.program,
                    accounts: vec![feed_kit::solana::AccountMeta {
                        pubkey: *circle,
                        is_signer: false,
                        is_writable: true,
                    }],
                    data: vec![chit::opcode::CANCEL],
                }],
            ),
            Action::Pay { wallet, k } => {
                let key = (*circle, wallet, k);
                if self
                    .paid
                    .get(&key)
                    .is_some_and(|at| at.elapsed() < PAY_AGAIN_AFTER)
                {
                    return Ok(());
                }
                self.paid.insert(key, Instant::now());
                ("pay", vec![chit.pay(circle, &wallet, &mint[k as usize], k)])
            }
            Action::Record { seat, member } => {
                ("record", vec![chit.record_seat(circle, seat, &member)])
            }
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
        let rpc = if action.in_rollup() {
            &self.rollup
        } else {
            &self.l1
        };
        self.send(rpc, &self.key, &instructions)
            .await
            .with_context(|| format!("{name} for {}", b58(circle)))?;
        self.count(name);
        Ok(())
    }

    async fn bots(
        &mut self,
        address: &Pubkey,
        circle: &Circle,
        receipts: &[Receipt],
    ) -> Result<()> {
        if self.bots.is_empty() || !practice_terms(circle) || circle.status > STATUS_ACTIVE {
            return Ok(());
        }
        let nonce = circle.seal_nonce;
        let book: Option<Book> = if circle.status == STATUS_ACTIVE
            && circle.phase == PHASE_OPEN
            && circle.sealing == SEALING_COMMIT_REVEAL
        {
            self.rollup
                .account(&self.chit.bids(address, &nonce))
                .await?
                .and_then(|data| read::<Book>(&data))
                .filter(|book| book.round == circle.round && book.circle == *address)
        } else {
            None
        };
        let mut vacancies = circle.seats_max.saturating_sub(circle.seats);
        let now = now_s() as i64;
        for index in 0..self.bots.len() {
            let wallet = self.bots[index].pubkey();
            let deposited = receipts
                .iter()
                .find(|receipt| receipt.wallet == wallet && receipt.kind == RECEIPT_MEMBER)
                .map_or(0, |receipt| receipt.deposited[0]);
            let entry = circle
                .seat_of(&wallet)
                .and_then(|seat| book.as_ref().map(|book| book.entries[seat]));
            let slot = (*address, wallet);
            let Some(step) = bot_move(
                circle,
                entry.as_ref(),
                &wallet,
                deposited,
                now,
                draw(&self.bots[index], address, circle),
            ) else {
                continue;
            };
            let chit = self.chit;
            let (rpc, instruction) = match step {
                BotMove::Join => {
                    if vacancies == 0 {
                        continue;
                    }
                    // Fund atomically, before anyone can start the full circle.
                    self.send(
                        &self.l1,
                        &self.bots[index],
                        &[
                            chit.join(&wallet, address, &circle.mint),
                            chit.deposit(&wallet, address, &circle.mint, 0, DEPOSIT),
                        ],
                    )
                    .await?;
                    vacancies -= 1;
                    self.count("bot");
                    continue;
                }
                BotMove::Deposit { amount } => (
                    &self.l1,
                    chit.deposit(&wallet, address, &circle.mint, 0, amount),
                ),
                BotMove::Bid { seat, discount_bps } => (
                    &self.rollup,
                    chit.place_bid_plain(&wallet, None, (address, &nonce), seat, discount_bps),
                ),
                BotMove::Commit {
                    seat,
                    discount_bps,
                    salt,
                } => {
                    let commit = chit::sealed::commitment(discount_bps, &salt, seat);
                    (
                        &self.rollup,
                        chit.place_bid(&wallet, None, (address, &nonce), seat, &commit),
                    )
                }
                BotMove::Reveal {
                    seat,
                    discount_bps,
                    salt,
                } => (
                    &self.rollup,
                    chit.reveal_bid(&wallet, None, (address, &nonce), seat, discount_bps, &salt),
                ),
            };
            let sealed = matches!(step, BotMove::Bid { .. });
            if sealed && self.sealed_bids.get(&slot) == Some(&(nonce, circle.round)) {
                continue;
            }
            self.send(rpc, &self.bots[index], &[instruction]).await?;
            if sealed {
                self.sealed_bids.insert(slot, (nonce, circle.round));
            }
            self.count("bot");
        }
        Ok(())
    }

    async fn circle(&mut self, address: Pubkey) -> Result<()> {
        let info = self
            .l1
            .call(
                "getAccountInfo",
                json!([b58(&address), {"encoding": "base64", "commitment": "confirmed"}]),
            )
            .await?;
        let Some(l1) = account_data(&info["value"]).and_then(|data| read::<Circle>(&data)) else {
            // Closed and gone.
            self.known.remove(&address);
            self.seen.remove(&address);
            return Ok(());
        };
        let delegated =
            info["value"]["owner"].as_str() == Some(&b58(&DELEGATION_PROGRAM_ID.to_bytes()));
        if (!delegated && info["value"]["owner"].as_str() != Some(&b58(&self.chit.program)))
            || self.chit.circle(&l1.organiser, l1.id) != address
        {
            self.known.remove(&address);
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

        let view = View {
            now: now_s() as i64,
            rollup_mode,
            l1: &l1,
            delegated,
            rollup: rollup.as_ref(),
            live: live.as_ref(),
            crank_exists,
            receipts: &receipts,
        };
        // A running circle pays for everything it does in the rollup: its
        // top-up goes first.
        let lamports = match (rollup_mode && delegated, rollup.as_ref()) {
            (true, Some(_)) => Some(self.rollup_balance(&address, Circle::LEN).await?),
            _ => None,
        };
        let mut actions: Vec<Action> = fee_payer(&view, lamports, &self.top_up)
            .into_iter()
            .collect();
        actions.extend(decide(&view));
        let mint = [l1.mint, l1.alt_mint];
        for action in actions {
            self.act(&address, mint, nonces, action).await?;
        }
        if let Some(now) = running {
            if let (Some(before), Some((url, token))) = (self.seen.get(&address), &self.worker) {
                let due = live.as_ref().map_or(0, |live| live.due);
                let events = push::events(before, now, due);
                push::send(&self.http, url, token, &address, &events).await;
            }
            self.bots(&address, now, &receipts).await?;
            self.seen.insert(address, Box::new(*now));
        }
        Ok(())
    }

    /// One pass over every known circle. An error in one circle is counted
    /// and does not stop the others.
    pub async fn pass(&mut self) {
        if let Err(error) = self.discover().await {
            self.fail(&error);
        }
        if self.rollup_mode() {
            if let Err(error) = self.sponsor().await {
                self.fail(&error);
            }
        }
        let circles: Vec<Pubkey> = self.known.iter().copied().collect();
        for address in &circles {
            if let Err(error) = self.circle(*address).await {
                self.fail(&error);
            }
        }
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
    use axum::{routing::post, Json, Router};

    #[tokio::test]
    async fn four_bots_join_and_fund_on_base_before_delegation() {
        let chit = Chit::new([1; 32]);
        let address = chit.circle(&[2; 32], 1);
        // SAFETY: Circle is a Layout of plain integers with no implicit padding.
        let mut circle: Circle = unsafe { core::mem::zeroed() };
        circle.disc = Circle::DISC;
        circle.version = Circle::VERSION;
        circle.organiser = [2; 32];
        circle.id = 1;
        circle.flags = CIRCLE_PRACTICE;
        circle.alt_index = NO_ALT;
        circle.seats = 1;
        circle.seats_max = 5;
        circle.stake = 5_000_000;
        circle.contribution_units = 10_000_000;
        circle.window = 40;
        circle.period = 60;
        circle.fill_deadline = now_s() as i64 + 600;
        circle.mint = [9; 32];
        // SAFETY: the initialized Layout above is read only for this encode.
        let data = B64.encode(unsafe {
            core::slice::from_raw_parts((&circle as *const Circle).cast::<u8>(), Circle::LEN)
        });
        let account = json!({"value": {"owner": b58(&chit.program), "data": [data, "base64"]}});
        let sent = Arc::new(Mutex::new(Vec::new()));
        let log = sent.clone();
        let app = Router::new().route(
            "/",
            post(move |Json(req): Json<Value>| {
                let account = account.clone();
                let log = log.clone();
                async move {
                    let result = match req["method"].as_str().unwrap() {
                        "getAccountInfo" => account,
                        "getProgramAccounts" => json!([]),
                        "getLatestBlockhash" => json!({"value": {"blockhash": b58(&[3; 32])}}),
                        "sendTransaction" => {
                            log.lock()
                                .unwrap()
                                .push(B64.decode(req["params"][0].as_str().unwrap()).unwrap());
                            json!("sent")
                        }
                        _ => panic!("unexpected call"),
                    };
                    Json(json!({"result": result}))
                }
            }),
        );
        let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let l1 = Rpc::new(&format!("http://{}", server.local_addr().unwrap())).unwrap();
        let task = tokio::spawn(async move { axum::serve(server, app).await.unwrap() });
        let bots: Vec<_> = (10..15).map(|i| Keypair::from_seed(&[i; 32])).collect();
        let expected: Vec<_> = bots
            .iter()
            .take(4)
            .map(|bot| {
                let wallet = bot.pubkey();
                sign_transaction(
                    bot,
                    &[
                        chit.join(&wallet, &address, &circle.mint),
                        chit.deposit(&wallet, &address, &circle.mint, 0, DEPOSIT),
                    ],
                    &[3; 32],
                )
                .unwrap()
                .0
            })
            .collect();
        let mut runner = Runner::new(
            l1,
            Rpc::new("http://127.0.0.1:0").unwrap(),
            Keypair::from_seed(&[5; 32]),
            chit,
            bots,
            None,
            vec![address],
            Arc::new(Mutex::new(SchedulerStatus::default())),
            TopUpPolicy::default(),
        );
        runner.circle(address).await.unwrap();
        assert_eq!(*sent.lock().unwrap(), expected);
        task.abort();
    }
}
