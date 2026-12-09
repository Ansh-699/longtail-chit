//! chitd: Chit's off-chain service.
//!
//! * reporter: CoinGecko prices into the rollup-only `Ref` account, one
//!   feed-kit reporter per slot. It stops posting when its source is stale;
//!   the program then opens no round.
//! * scheduler: every 30 s, for every circle: credits, a tick when the
//!   crank is late, payouts a post-commit action dropped, records.
//! * bots: practice-circle members.
//! * push: events for the Worker to deliver.
//! * status: `/status` and `/healthz`.
//!
//! Configuration is by environment (`.env.example` lists the names).

mod bots;
mod config;
mod ix;
mod push;
mod reporter;
mod runner;
mod scheduler;
mod status;
mod tee;

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context, Result};
use chit::{
    reference::REF_CAPS,
    state::{Ref, RefSlot, UNIT_SLOTS},
};
use feed_kit::{
    budget::{Budget, Poll},
    client::Client,
    now_s,
    plan::Plan,
    reporter::{Reporter, ReporterConfig},
    rpc::Rpc,
    solana::Keypair,
};
use serde_json::Value;

use crate::{
    config::{Alt, Config},
    ix::Chit,
    reporter::{Feed, SharedFeed, Unit},
    runner::Runner,
    status::{Reporters, SchedulerStatus},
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
async fn poll(client: Client, feed: SharedFeed, alt: Option<Alt>, every: Duration) {
    let mut refuse = true;
    let mut info_at: Option<std::time::Instant> = None;
    loop {
        let query = [
            ("ids", reporter::IDS),
            ("vs_currencies", reporter::VS),
            ("include_last_updated_at", "true"),
        ];
        match client
            .get::<Value>("simple/price", &query)
            .await
            .and_then(|raw| reporter::parse_units(&raw))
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
                    let path = format!("onchain/networks/solana/tokens/{}/info", alt.mint);
                    // No answer keeps the last verdict; the first one is "refuse".
                    if let Ok(info) = client.get::<Value>(&path, &[]).await {
                        refuse = reporter::refused(&info, &pool);
                        info_at = Some(std::time::Instant::now());
                    }
                }
                let thin = reporter::refused(
                    &serde_json::json!({"data": {"attributes": {"freeze_authority": "no"}}}),
                    &pool,
                );
                let usdc_usd = feed
                    .lock()
                    .expect("feed lock")
                    .units
                    .map(|prices| prices.usdc[0]);
                if let (Some(price), Some(usdc_usd)) = (
                    reporter::sale_price_usd(&pool, reporter::SALE_USD),
                    usdc_usd,
                ) {
                    let value = reporter::alt_value(price, usdc_usd, alt.decimals);
                    feed.lock().expect("feed lock").alt =
                        Some((value, now_s(), reporter::alt_flags(refuse || thin)));
                }
            } else {
                tracing::warn!("alt pool: no data");
            }
        }
        tokio::time::sleep(every).await;
    }
}

async fn run(config: Config) -> Result<()> {
    let chit = Chit::new(config.validator);
    let rollup_mode = config.validator != [0; 32];
    let key = || Keypair::from_json(&config.reporter_keypair_json).context("REPORTER_KEYPAIR_JSON");

    // The rollup endpoint, with a token when it is the private rollup.
    let rollup_url = if config.tee_login {
        let signing = tee::signing_key(&config.reporter_keypair_json)?;
        let token = tee::login(&reqwest::Client::new(), &config.tee_rpc_url, &signing).await?;
        // ponytail: the token is fixed in the RPC clients, so the process
        // exits before it ends and systemd starts it again with a new one.
        // Rebuild the clients in place if restarts ever get in the way.
        if let Some(expires_at) = token.expires_at {
            tokio::spawn(async move {
                while !tee::expiring(
                    &tee::Token {
                        token: String::new(),
                        expires_at: Some(expires_at),
                    },
                    now_s(),
                    TOKEN_MARGIN_S,
                ) {
                    tokio::time::sleep(Duration::from_secs(30)).await;
                }
                tracing::info!("the private rollup token is ending: restarting for a new one");
                std::process::exit(0);
            });
        }
        tee::rpc_url(&config.tee_rpc_url, &token.token)
    } else {
        config.tee_rpc_url.clone()
    };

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
    tokio::spawn(poll(client, feed.clone(), config.alt.clone(), every));

    // One reporter per slot. The program refuses a value older than 300 s,
    // so a slot is posted again well before that.
    let reporter_config = ReporterConfig {
        post_when_age_s: env_number("POST_WHEN_AGE_S", 120)?,
        post_when_moved_bps: env_number("POST_WHEN_MOVED_BPS", 10)?,
        source_max_age_s: env_number("SOURCE_MAX_AGE_S", 900)?,
        scale: 1e12,
        caps: REF_CAPS,
    };
    let mut slots: Vec<u8> = Unit::ALL.iter().map(|unit| unit.slot()).collect();
    slots.extend(config.alt.iter().map(|alt| UNIT_SLOTS as u8 + alt.index));
    let mut reporters: Reporters = vec![];
    for slot in slots {
        let reporter = Arc::new(Reporter::new(
            &rollup_url,
            &rollup_url,
            key()?,
            chit.reference(),
            slot_offset(slot),
            reporter_config.clone(),
        )?);
        reporters.push((slot, reporter.status()));
        let (reader, flags, me) = (feed.clone(), feed.clone(), key()?.pubkey());
        tokio::spawn(reporter.run(
            move || {
                let reading = reporter::reading(&reader.lock().expect("feed lock"), slot);
                async move { Ok(reading) }
            },
            move |post| {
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
    }

    let scheduler_status = Arc::new(Mutex::new(SchedulerStatus::default()));
    let bots = config
        .bot_keypairs_json
        .iter()
        .map(|text| Keypair::from_json(text).context("BOT_KEYPAIRS_JSON"))
        .collect::<Result<Vec<_>>>()?;
    let mut runner = Runner::new(
        Rpc::new(&config.l1_rpc_url)?,
        Rpc::new(&rollup_url)?,
        key()?,
        chit,
        bots,
        config.worker.clone(),
        config.circles.clone(),
        scheduler_status.clone(),
    );
    tokio::spawn(async move {
        loop {
            runner.pass().await;
            tokio::time::sleep(SCHEDULER_EVERY).await;
        }
    });

    let mode = if rollup_mode { "rollup" } else { "local" };
    let landed = reporters.clone();
    let router = feed_kit::status::router(
        move || status::body(mode, &reporters, &budget, &scheduler_status),
        move || status::last_landed(&landed),
    );
    tracing::info!("chitd: {mode} mode, status on {}", config.status_addr);
    feed_kit::status::serve(config.status_addr, router).await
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
    fn a_slot_offset_points_at_its_value() {
        // 16 bytes of header, then 64 bytes a slot with the value first.
        assert_eq!(
            (slot_offset(0), slot_offset(1), slot_offset(14)),
            (16, 80, 912)
        );
        assert_eq!(slot_offset(15) + size_of::<RefSlot>(), size_of::<Ref>());
    }
}
