//! chitd: Chit's off-chain service.
//!
//! * reporter: CoinGecko prices into the rollup-only `Ref` account, every
//!   slot in one feed-kit `Reporters` loop. A slot stops posting when its
//!   source is stale; the program then opens no round. A `Ref` the rollup
//!   lost is made again.
//! * scheduler: every 10 s (2 s while someone sits at a table), for every
//!   circle: credits, a tick when the crank is late, and on Solana, for
//!   the circles the service key organises, the start, the payouts a
//!   post-commit action dropped and the records.
//! * host: with `HOST_TABLES=1`, test-token tables a person can join,
//!   inside a daily budget of lamports.
//! * bots: the other members of a hosted table.
//! * push: events for the Worker to deliver.
//! * status: `/status` and `/healthz`.
//!
//! Configuration is by environment (`.env.example` lists the names).

mod bots;
mod config;
mod host;
mod ix;
#[cfg(test)]
mod live;
mod push;
mod reporter;
mod runner;
mod scheduler;
mod spend;
mod status;
mod tee;

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{bail, Context, Result};
use chit::{
    reference::REF_CAPS,
    state::{Ref, RefSlot, Sponsor, UNIT_SLOTS},
};
use feed_kit::{
    budget::{Budget, Poll},
    client::{Client, TokenInfo},
    now_s,
    plan::Plan,
    reporter::{ReporterConfig, Reporters},
    rpc::Rpc,
    solana::{b58, sign_transaction, Keypair, Pubkey},
};
use rollup_kit::magicblock::Nonce;
use tokio::sync::{oneshot, watch};

use crate::{
    config::{Alt, Config},
    ix::Chit,
    reporter::{Feed, SharedFeed, Unit},
    runner::{Host, Runner},
    spend::Ledger,
    status::{HostStatus, SchedulerStatus, Slots},
};

const TOKEN_INFO_EVERY: Duration = Duration::from_secs(3_600);
/// A private rollup token is replaced this long before it ends.
const TOKEN_MARGIN_S: u64 = 600;
/// How often the service looks whether the rollup still has `Ref`.
const REF_CHECK_EVERY: Duration = Duration::from_secs(30);

fn env_number(name: &str, default: u64) -> Result<u64> {
    match std::env::var(name) {
        Ok(text) => text
            .trim()
            .parse()
            .with_context(|| format!("{name} must be a whole number")),
        Err(_) => Ok(default),
    }
}

/// What to do about `Ref`.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RefMove {
    /// It is there, at this nonce.
    Keep(Nonce),
    /// `init_ref` at a fresh nonce. `current` is the nonce the sponsor
    /// still names, of a `Ref` the rollup lost.
    Create { current: Option<Nonce> },
}

/// `named` is the nonce the sponsor keeps (zeros: none); `exists` says
/// whether `Ref` is in the rollup at it. A rollup that was reset has
/// neither, or a sponsor that names a `Ref` that is gone.
fn ref_move(named: Nonce, exists: bool) -> RefMove {
    match (named != [0; 8], exists) {
        (true, true) => RefMove::Keep(named),
        (true, false) => RefMove::Create {
            current: Some(named),
        },
        (false, _) => RefMove::Create { current: None },
    }
}

/// The nonce the sponsor names in the rollup, and whether `Ref` is there.
async fn ref_state(er: &Rpc, chit: &Chit) -> Result<(Nonce, bool)> {
    let named = er
        .account(&chit.sponsor())
        .await?
        .and_then(|data| scheduler::read::<Sponsor>(&data))
        .context("the sponsor is not in the rollup: run scripts/deploy.mjs first")?
        .ref_nonce;
    let exists = named != [0; 8]
        && er
            .account(&chit.with_ref_nonce(named).reference())
            .await?
            .and_then(|data| scheduler::read::<Ref>(&data))
            .is_some();
    Ok((named, exists))
}

/// The nonce `Ref` is at, making `Ref` first when the rollup has none: a
/// rollup that is reset forgets it, and no round opens without it. The
/// rollup takes no fee, and the program refuses a second `Ref` while the
/// first is there.
async fn ensure_ref(er: &Rpc, chit: &Chit, key: &Keypair) -> Result<Nonce> {
    let (named, exists) = ref_state(er, chit).await?;
    let current = match ref_move(named, exists) {
        RefMove::Keep(nonce) => return Ok(nonce),
        RefMove::Create { current } => current,
    };
    tracing::warn!("the rollup has no Ref: making it");
    let nonce = runner::fresh_nonce();
    let init = chit.init_ref(&key.pubkey(), &nonce, current.as_ref());
    let blockhash = er.latest_blockhash().await?;
    let (wire, _) = sign_transaction(key, &[init], &blockhash)?;
    er.send_transaction(&wire).await.context("init_ref")?;
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if ref_state(er, chit)
            .await
            .is_ok_and(|state| state == (nonce, true))
        {
            return Ok(nonce);
        }
    }
    bail!("init_ref was sent but the rollup shows no Ref after 10 s")
}

/// Looks after `Ref` while the service runs, and tells the reporters and
/// the scheduler when it moved.
async fn keep_ref(er: Rpc, chit: Chit, key: Keypair, nonce: watch::Sender<Nonce>) {
    loop {
        tokio::time::sleep(REF_CHECK_EVERY).await;
        match ensure_ref(&er, &chit, &key).await {
            Ok(now) => {
                nonce.send_if_modified(|held| {
                    let moved = *held != now;
                    *held = now;
                    moved
                });
            }
            Err(error) => tracing::warn!("Ref: {error:#}"),
        }
    }
}

/// Posts every slot into `Ref`, and starts again at its new address each
/// time `Ref` is made again. The program refuses a value older than 300 s,
/// so a slot is posted again well before that.
#[allow(clippy::too_many_arguments)]
async fn report(
    rollup_url: String,
    key: Keypair,
    chit: Chit,
    slots: Vec<u8>,
    config: ReporterConfig,
    feed: SharedFeed,
    statuses: Arc<Mutex<Slots>>,
    mut ref_nonce: watch::Receiver<Nonce>,
    ready: oneshot::Receiver<()>,
) {
    let mut ready = Some(ready);
    loop {
        let chit = chit.with_ref_nonce(*ref_nonce.borrow_and_update());
        let accounts: Vec<(Pubkey, usize)> = slots
            .iter()
            .map(|&slot| (chit.reference(), slot_offset(slot)))
            .collect();
        let reporters =
            match Reporters::new(&rollup_url, &rollup_url, &key, &accounts, config.clone()) {
                Ok(reporters) => Arc::new(reporters),
                Err(error) => return tracing::error!("reporters: {error:#}"),
            };
        *statuses.lock().expect("status lock") =
            slots.iter().copied().zip(reporters.statuses()).collect();
        // Give the feed one attempt before the reporters inspect it. Starting
        // them against an empty feed triggered a minute of error backoff even
        // when the first CoinGecko response arrived in under a second.
        if let Some(ready) = ready.take() {
            if ready.await.is_err() {
                return;
            }
        }
        let (reader, flags, me) = (feed.clone(), feed.clone(), key.pubkey());
        let (read_slots, post_slots) = (slots.clone(), slots.clone());
        let posting = tokio::spawn(reporters.run(
            move |index| {
                let reading =
                    reporter::reading(&reader.lock().expect("feed lock"), read_slots[index]);
                async move { Ok(reading) }
            },
            move |index, post| {
                let slot = post_slots[index];
                let flags = reporter::flags(&flags.lock().expect("feed lock"), slot);
                chit.post_ref(
                    &me,
                    slot,
                    post.value,
                    post.confidence,
                    post.publish_time,
                    flags,
                )
            },
        ));
        if ref_nonce.changed().await.is_err() {
            // Nothing looks after `Ref` any more: keep posting where it is.
            let _ = posting.await;
            return;
        }
        posting.abort();
        tracing::info!("Ref was made again: posting to it");
    }
}

/// Byte offset of `slot`'s value in the `Ref` account.
fn slot_offset(slot: u8) -> usize {
    core::mem::offset_of!(Ref, slots) + slot as usize * size_of::<RefSlot>()
}

/// Polls CoinGecko into the shared feed. One `simple/price` call covers
/// every unit; the other token adds a pool call, and a token info call an
/// hour. A failed poll leaves the old data, which ages until its reporter
/// refuses it.
async fn poll(
    client: Client,
    feed: SharedFeed,
    alt: Option<Alt>,
    every: Duration,
    max_age: u64,
    first_poll: tokio::sync::oneshot::Sender<()>,
) {
    let mut started = Some(first_poll);
    // Until the first answer the other token is refused.
    let mut info: Option<TokenInfo> = None;
    let mut info_at: Option<Instant> = None;
    loop {
        match client
            .simple_prices(&reporter::IDS, &reporter::VS)
            .await
            .and_then(|rows| reporter::units(&rows))
        {
            Ok(prices) => feed.lock().expect("feed lock").units = Some(prices),
            Err(error) => tracing::warn!("units: {error:#}"),
        }
        if let Some(alt) = &alt {
            let pools = client
                .onchain_pools_multi("solana", &[&alt.pool], &[("include_composition", "true")])
                .await;
            if let Ok(Some(pool)) = pools.map(|mut pools| pools.pop()) {
                if info_at.is_none_or(|at| at.elapsed() >= TOKEN_INFO_EVERY) {
                    // A missed refresh means this token is refused until
                    // its next scheduled check. Keep to the hourly budget.
                    info = client.onchain_token_info("solana", &alt.mint).await.ok();
                    info_at = Some(Instant::now());
                }
                if let Some(price) = reporter::sale_price_usd(&pool, &alt.mint, reporter::SALE_USD)
                {
                    let flags =
                        reporter::alt_flags(reporter::refused(info.as_ref(), &pool, &alt.mint));
                    feed.lock()
                        .expect("feed lock")
                        .update_alt(price, now_s(), alt.decimals, flags);
                }
            } else {
                tracing::warn!("alt pool: no data");
            }
        }
        feed.lock().expect("feed lock").expire(now_s(), max_age);
        if info_at.is_some_and(|at| at.elapsed() >= TOKEN_INFO_EVERY) {
            info = None;
        }
        if let Some(first) = started.take() {
            let _ = first.send(());
        }
        tokio::time::sleep(every).await;
    }
}

// A zero validator creates Ref as an ordinary account on the base ledger.
fn check_feed_config(bytes: &[u8], validator: &Pubkey) -> Result<chit::state::Config> {
    let state = scheduler::read::<chit::state::Config>(bytes).context("invalid Chit config")?;
    anyhow::ensure!(
        state.rollup() && state.validator == *validator,
        "VALIDATOR must match Chit's nonzero on-chain validator"
    );
    Ok(state)
}

// The reference is a ratio of token atoms. A different mint or decimal
// count would silently change the amount a circle can accept.
fn check_alt(alt: &Alt, mints: &[Pubkey], decimals: Option<u64>) -> Result<()> {
    let mint = feed_kit::solana::pubkey(&alt.mint)?;
    anyhow::ensure!(
        mint != [0; 32] && mints.get(usize::from(alt.index)) == Some(&mint),
        "ALT_MINT must match the on-chain mint at ALT_INDEX"
    );
    anyhow::ensure!(
        decimals == Some(u64::from(alt.decimals)) && decimals.is_some_and(|n| n <= u8::MAX.into()),
        "ALT_DECIMALS must match the SPL mint"
    );
    Ok(())
}

async fn run(config: Config) -> Result<()> {
    let chit = Chit::new(config.validator);
    let key = config.reporter.clone();

    // The rollup endpoint, with a token when it is the private rollup.
    let (rollup_url, login) = if config.tee_login {
        let token = tee::login(&reqwest::Client::new(), &config.tee_rpc_url, &key).await?;
        (tee::rpc_url(&config.tee_rpc_url, &token.token), Some(token))
    } else {
        (config.tee_rpc_url.clone(), None)
    };
    // Solana simulates before it takes a transaction; the rollup does not.
    let (l1, er) = runner::senders(&config.l1_rpc_url, &rollup_url)?;
    let data = l1
        .account(&chit.config())
        .await?
        .context("missing Chit config")?;
    let state = check_feed_config(&data, &config.validator)?;
    if let Some(alt) = &config.alt {
        let supply = l1
            .call(
                "getTokenSupply",
                serde_json::json!([alt.mint, {"commitment": "confirmed"}]),
            )
            .await?;
        check_alt(alt, &state.alt_mints, supply["value"]["decimals"].as_u64())?;
    }
    if config.host.enabled && state.practice_mint == [0; 32] {
        bail!("HOST_TABLES needs the test mint in Chit's config");
    }
    er.require_rollup(&config.validator).await?;
    if let Some(token) = login.filter(|token| token.expires_at.is_some()) {
        // ponytail: the token is fixed in the RPC clients, so the process
        // exits before it ends and systemd starts it again with a new one.
        // Rebuild the clients in place if restarts ever get in the way.
        tokio::spawn(async move {
            while !tee::expiring(&token, now_s(), TOKEN_MARGIN_S) {
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
            tracing::info!("the private rollup token is ending: restarting for a new one");
            std::process::exit(0);
        });
    }

    // `Ref` is at the nonce the sponsor keeps. A rollup that was reset has
    // no `Ref`: the service makes it, now and whenever it goes missing.
    let ref_nonce = ensure_ref(&er, &chit, &key).await?;
    let (moved, ref_nonce) = watch::channel(ref_nonce);
    tokio::spawn(keep_ref(er.clone(), chit, key.clone(), moved));

    // CoinGecko, inside the plan's budget or not at all.
    let plan = Plan::from_env()?;
    let budget = Arc::new(Budget::from_env(plan.kind)?);
    let every = Duration::from_secs(config.poll_seconds.unwrap_or(plan.default_poll_seconds()));
    let mut polls = vec![Poll::new("unit prices", every, 1)];
    if config.alt.is_some() {
        polls.push(Poll::new("the other token's pool", every, 1));
        polls.push(Poll::new("the other token's info", TOKEN_INFO_EVERY, 1));
    }
    budget.plan(&polls)?;
    let client = Client::new(plan, budget.clone())?;
    let feed: SharedFeed = Arc::new(Mutex::new(Feed::default()));

    // Every slot in one loop.
    let reporter_config = ReporterConfig {
        post_when_age_s: env_number("POST_WHEN_AGE_S", 120)?,
        post_when_moved_bps: env_number("POST_WHEN_MOVED_BPS", 10)?,
        source_max_age_s: env_number("SOURCE_MAX_AGE_S", 900)?.min(86_399),
        scale: 1e12,
        caps: REF_CAPS,
    };
    let (first_poll, ready) = oneshot::channel();
    tokio::spawn(poll(
        client,
        feed.clone(),
        config.alt.clone(),
        every,
        reporter_config.source_max_age_s,
        first_poll,
    ));
    let max_silence_s = max_silence_s(reporter_config.post_when_age_s);
    let mut slots: Vec<u8> = Unit::ALL.iter().map(|unit| unit.slot()).collect();
    slots.extend(config.alt.iter().map(|alt| UNIT_SLOTS as u8 + alt.index));
    let statuses: Arc<Mutex<Slots>> = Arc::new(Mutex::new(vec![]));
    tokio::spawn(report(
        rollup_url,
        key.clone(),
        chit,
        slots,
        reporter_config,
        feed,
        statuses.clone(),
        ref_nonce.clone(),
        ready,
    ));

    let scheduler_status = Arc::new(Mutex::new(SchedulerStatus::default()));
    let host_status = Arc::new(Mutex::new(HostStatus::default()));
    let host = Host {
        policy: config.host,
        // Missing or unreadable, the day's budget counts as spent.
        ledger: Ledger::open(&config.state_dir, config.host.daily_lamports, now_s()),
        mint: state.practice_mint,
        status: host_status.clone(),
    };
    let bots: Vec<String> = config.bots.iter().map(|bot| b58(&bot.pubkey())).collect();
    let current = *ref_nonce.borrow();
    let mut runner = Runner::new(
        l1,
        er,
        key,
        chit.with_ref_nonce(current),
        config.bots,
        config.worker.clone(),
        config.circles.clone(),
        scheduler_status.clone(),
        config.top_up,
        host,
    )
    .following(ref_nonce);
    if !config.report_only {
        tokio::spawn(async move {
            loop {
                runner.pass().await;
                tokio::time::sleep(runner.cadence()).await;
            }
        });
    }
    let mode = "rollup";
    let landed = statuses.clone();
    let router = feed_kit::status::router(
        move || {
            let slots = statuses.lock().expect("status lock");
            status::body(
                mode,
                &slots,
                &budget,
                &scheduler_status,
                &bots,
                &host_status,
            )
        },
        move || status::last_landed(&landed.lock().expect("status lock")),
        max_silence_s,
    );
    tracing::info!("chitd: {mode} mode, status on {}", config.status_addr);
    feed_kit::status::serve(config.status_addr, router).await
}

/// How long `/healthz` waits for a landed post before it fails: a slot whose
/// price holds still is posted only every `POST_WHEN_AGE_S`, so twice that.
fn max_silence_s(post_when_age_s: u64) -> u64 {
    2 * post_when_age_s
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    run(Config::from_env()?).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_feed_requires_the_configured_rollup() {
        use crate::ix::tests::{fixture, key, unhex};
        let f = fixture();
        let mut bytes = unhex(f["samples"]["config"]["hex"].as_str().unwrap());
        let validator = key(&f["inputs"]["validator"]);
        assert!(check_feed_config(&bytes, &validator).is_ok());
        assert!(check_feed_config(&bytes, &[1; 32]).is_err());
        assert!(check_feed_config(&bytes[..8], &validator).is_err());
        let offset = core::mem::offset_of!(chit::state::Config, validator);
        bytes[offset..offset + 32].fill(0);
        assert!(check_feed_config(&bytes, &[0; 32]).is_err());
        assert!(check_feed_config(&bytes, &validator).is_err());
    }

    #[test]
    fn only_the_registered_token_and_scale_can_price_an_alt_slot() {
        let mints = [[0; 32], [7; 32]];
        let mut alt = Alt {
            index: 1,
            mint: feed_kit::solana::b58(&mints[1]),
            decimals: 9,
            pool: "sample".to_string(),
        };
        assert!(check_alt(&alt, &mints, Some(9)).is_ok());
        assert!(check_alt(&alt, &mints, Some(6)).is_err());
        assert!(check_alt(&alt, &mints, None).is_err());
        alt.index = 0;
        assert!(check_alt(&alt, &mints, Some(9)).is_err());
        alt.mint = feed_kit::solana::b58(&mints[0]);
        assert!(check_alt(&alt, &mints, Some(9)).is_err());
    }

    #[test]
    fn a_ref_the_rollup_lost_is_made_again() {
        let nonce = [7; 8];
        // There, where the sponsor says: kept.
        assert_eq!(ref_move(nonce, true), RefMove::Keep(nonce));
        // A rollup that was reset: the sponsor names none, or one that is
        // gone. Either way a new one, and the program is shown the old.
        assert_eq!(ref_move([0; 8], false), RefMove::Create { current: None });
        assert_eq!(
            ref_move(nonce, false),
            RefMove::Create {
                current: Some(nonce)
            }
        );
        // No account can be at "no nonce".
        assert_eq!(ref_move([0; 8], true), RefMove::Create { current: None });
    }

    #[test]
    fn a_slot_offset_points_at_its_value() {
        // 16 bytes of header, then 64 bytes a slot with the value first.
        assert_eq!(
            (slot_offset(0), slot_offset(1), slot_offset(14)),
            (16, 80, 912)
        );
        assert_eq!(slot_offset(15) + size_of::<RefSlot>(), size_of::<Ref>());
    }

    #[test]
    fn healthz_holds_while_a_still_price_waits_for_its_next_post() {
        // The default POST_WHEN_AGE_S: a post every 120 s when nothing moves,
        // and the next one a few seconds late.
        let (started, landed) = (0, Some(1_000));
        let healthy = |now, silence| feed_kit::status::healthy(now, started, landed, silence);
        assert!(healthy(1_000 + 125, max_silence_s(120)));
        assert!(!healthy(1_000 + 241, max_silence_s(120)));
        // The kit's old fixed 30 s failed it between two posts.
        assert!(!healthy(1_000 + 125, 30));
    }
}
