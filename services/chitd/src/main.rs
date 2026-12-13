//! chitd: Chit's off-chain service.
//!
//! * reporter: CoinGecko prices into the rollup-only `Ref` account, every
//!   slot in one feed-kit `Reporters` loop. A slot stops posting when its
//!   source is stale; the program then opens no round.
//! * scheduler: every 30 s (2 s with practice bots), for every circle: credits, a tick when the
//!   crank is late, payouts a post-commit action dropped, records.
//! * bots: practice-circle members.
//! * push: events for the Worker to deliver.
//! * status: `/status` and `/healthz`.
//!
//! Configuration is by environment (`.env.example` lists the names).

mod bots;
mod config;
mod ix;
#[cfg(test)]
mod live;
mod push;
mod reporter;
mod runner;
mod scheduler;
mod status;
mod tee;

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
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
    solana::{Keypair, Pubkey},
};

use crate::{
    config::{Alt, Config},
    ix::Chit,
    reporter::{Feed, SharedFeed, Unit},
    runner::Runner,
    status::{SchedulerStatus, Slots},
};

const SCHEDULER_EVERY: Duration = Duration::from_secs(30);
const TOKEN_INFO_EVERY: Duration = Duration::from_secs(3_600);
/// A private rollup token is replaced this long before it ends.
const TOKEN_MARGIN_S: u64 = 600;

fn env_number(name: &str, default: u64) -> Result<u64> {
    match std::env::var(name) {
        Ok(text) => text
            .trim()
            .parse()
            .with_context(|| format!("{name} must be a whole number")),
        Err(_) => Ok(default),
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
    let l1 = Rpc::new(&config.l1_rpc_url)?;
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
    let key = Keypair::from_json(&config.reporter_keypair_json).context("REPORTER_KEYPAIR_JSON")?;

    // The rollup endpoint, with a token when it is the private rollup.
    let (rollup_url, login) = if config.tee_login {
        let token = tee::login(&reqwest::Client::new(), &config.tee_rpc_url, &key).await?;
        (tee::rpc_url(&config.tee_rpc_url, &token.token), Some(token))
    } else {
        (config.tee_rpc_url, None)
    };
    let er = Rpc::new(&rollup_url)?;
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

    // `Ref` is at the nonce the sponsor keeps, read once here.
    // ponytail: a Ref made again (the rollup lost it) is at a new nonce, which
    // chitd takes at its next start (it restarts for every private rollup
    // token); read it every pass if that wait matters.
    let ref_nonce = er
        .account(&chit.sponsor())
        .await?
        .and_then(|data| scheduler::read::<Sponsor>(&data))
        .map(|sponsor| sponsor.ref_nonce)
        .filter(|nonce| *nonce != [0; 8])
        .context("the sponsor names no Ref yet: send init_ref first (scripts/deploy.mjs)")?;
    let chit = chit.with_ref_nonce(ref_nonce);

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

    // Every slot in one loop. The program refuses a value older than 300 s,
    // so a slot is posted again well before that.
    let reporter_config = ReporterConfig {
        post_when_age_s: env_number("POST_WHEN_AGE_S", 120)?,
        post_when_moved_bps: env_number("POST_WHEN_MOVED_BPS", 10)?,
        source_max_age_s: env_number("SOURCE_MAX_AGE_S", 900)?.min(86_399),
        scale: 1e12,
        caps: REF_CAPS,
    };
    // Give the feed one attempt before the reporters inspect it. Starting
    // them against an empty feed triggered a minute of error backoff even
    // when the first CoinGecko response arrived in under a second.
    let (first_poll, ready) = tokio::sync::oneshot::channel();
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
    let accounts: Vec<(Pubkey, usize)> = slots
        .iter()
        .map(|&slot| (chit.reference(), slot_offset(slot)))
        .collect();
    let reporters = Arc::new(Reporters::new(
        &rollup_url,
        &rollup_url,
        &key,
        &accounts,
        reporter_config,
    )?);
    let statuses: Slots = slots.iter().copied().zip(reporters.statuses()).collect();
    let (reader, flags, me) = (feed.clone(), feed.clone(), key.pubkey());
    let (read_slots, post_slots) = (slots.clone(), slots);
    let report = reporters.run(
        move |index| {
            let reading = reporter::reading(&reader.lock().expect("feed lock"), read_slots[index]);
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
    );
    tokio::spawn(async move {
        if ready.await.is_ok() {
            report.await;
        }
    });

    let scheduler_status = Arc::new(Mutex::new(SchedulerStatus::default()));
    let bots = config
        .bot_keypairs_json
        .iter()
        .map(|text| Keypair::from_json(text).context("BOT_KEYPAIRS_JSON"))
        .collect::<Result<Vec<_>>>()?;
    // A practice reveal window lasts only ten seconds.
    let cadence = if bots.is_empty() {
        SCHEDULER_EVERY
    } else {
        Duration::from_secs(2)
    };
    let mut runner = Runner::new(
        l1,
        er,
        key,
        chit,
        bots,
        config.worker.clone(),
        config.circles.clone(),
        scheduler_status.clone(),
        config.top_up,
    );
    if !config.report_only {
        tokio::spawn(async move {
            loop {
                runner.pass().await;
                tokio::time::sleep(cadence).await;
            }
        });
    }
    let mode = "rollup";
    let landed = statuses.clone();
    let router = feed_kit::status::router(
        move || status::body(mode, &statuses, &budget, &scheduler_status),
        move || status::last_landed(&landed),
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
