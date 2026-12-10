//! Every CoinGecko call chitd makes, against the real API. Ignored by
//! default: they need `COINGECKO_API_KEY` (and `COINGECKO_PLAN=pro` for a
//! paid key) and spend four calls. Nothing is recorded, and nothing but
//! shapes and orders of magnitude is asserted.
//!
//! ```sh
//! cargo test -p chitd live -- --ignored
//! ```
//!
//! A decoder answers `None` for a field name it gets wrong, so each field
//! chitd reads is asserted present.

use std::sync::Arc;

use feed_kit::{budget::Budget, client::Client, now_s, plan::Plan};

use crate::reporter::{self, Unit};

/// Seeker's token (SKR), the other token the design names.
const SKR: &str = "SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3";

fn client() -> Client {
    let plan = Plan::from_env().expect("COINGECKO_API_KEY");
    let budget = Arc::new(Budget::from_env(plan.kind).expect("budget"));
    Client::new(plan, budget).expect("client")
}

#[tokio::test]
#[ignore = "needs COINGECKO_API_KEY; spends one live call"]
async fn every_unit_is_priced_from_one_simple_price_call() {
    let rows = client()
        .simple_prices(&reporter::IDS, &reporter::VS)
        .await
        .expect("simple/price");
    let prices = reporter::units(&rows).expect("every id in every currency, with its update time");
    let [usd, inr, ngn] = prices.usdc;
    assert!((0.9..1.1).contains(&usd), "USDC in dollars: {usd}");
    assert!(inr > 10.0 && ngn > inr, "USDC in rupees and naira");
    assert!(prices.btc_usd > 1_000.0 && prices.paxg_usd > 100.0);
    let age = now_s().saturating_sub(prices.as_of);
    assert!(age < 3_600, "the oldest input is {age} s old");
    for unit in Unit::ALL {
        let value = reporter::unit_value(&prices, unit);
        assert!(value.is_finite() && value > 0.0, "{unit:?}");
    }
}

#[tokio::test]
#[ignore = "needs COINGECKO_API_KEY; spends three live calls"]
async fn the_other_token_is_priced_from_its_pool_and_checked_by_its_info() {
    let client = client();
    let info = client
        .onchain_token_info("solana", SKR)
        .await
        .expect("token info (is the SKR address right?)");
    assert_eq!(info.address, SKR);
    assert_eq!(info.symbol.as_deref(), Some("SKR"));
    assert!(
        info.can_freeze().is_some(),
        "freeze_authority: {}",
        info.attributes
    );

    let pools = client
        .onchain_token_pools("solana", SKR, 1, &[])
        .await
        .expect("token pools");
    let top = pools.first().expect("SKR trades somewhere");
    let detailed = client
        .onchain_pools_multi(
            "solana",
            &[&top.address],
            &[("include_composition", "true")],
        )
        .await
        .expect("pools multi");
    let pool = detailed.first().expect("the pool");
    for (name, present) in [
        ("base_token", pool.base_token.is_some()),
        ("quote_token", pool.quote_token.is_some()),
        ("base_price_usd", pool.base_price_usd.is_some()),
        ("quote_price_usd", pool.quote_price_usd.is_some()),
        ("base_liquidity_usd", pool.base_liquidity_usd.is_some()),
        ("quote_liquidity_usd", pool.quote_liquidity_usd.is_some()),
    ] {
        assert!(
            present,
            "pools/multi: {name} missing in {}",
            pool.attributes
        );
    }
    let price = reporter::sale_price_usd(pool, SKR, reporter::SALE_USD)
        .expect("SKR is on one side of its own top pool");
    let mid = if pool.base_token.as_deref() == Some(SKR) {
        pool.base_price_usd
    } else {
        pool.quote_price_usd
    }
    .unwrap();
    assert!(
        price > 0.0 && price <= mid,
        "a sale gets {price}, the mid is {mid}"
    );
    // The verdict is the market's business; that it can be reached is ours.
    let _ = reporter::refused(Some(&info), pool, SKR);
}
