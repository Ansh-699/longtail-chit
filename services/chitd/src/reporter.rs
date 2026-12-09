//! Reference values from CoinGecko. Pure functions turn responses into
//! [`Reading`]s; one feed-kit `Reporter` per `Ref` slot posts them, inside
//! the program's move cap, and stops when its source goes stale.
//!
//! | Slot | Unit | Source |
//! | --- | --- | --- |
//! | 0 | US dollar | `simple/price` usd-coin in usd |
//! | 1 | Indian rupee | usd-coin in inr |
//! | 2 | Nigerian naira | usd-coin in ngn |
//! | 3 | gram of gold | pax-gold in usd (one token is one troy ounce) |
//! | 4 | bitcoin | bitcoin in usd |
//! | 14 | the other token | `onchain/.../pools/multi`: what a 100 dollar sale gets |
//!
//! Every value is USDC per unit. Nothing here is written to disk: a
//! response lives in memory until the next poll replaces it.

use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Result};
use chit::state::{REF_REFUSE, UNIT_SLOTS};
use feed_kit::{client::Pool, reference::Reading};
use serde_json::Value;

pub const IDS: &str = "usd-coin,bitcoin,pax-gold";
pub const VS: &str = "usd,inr,ngn";
const GRAMS_PER_TROY_OUNCE: f64 = 31.103_476_8;
/// The sale the other token is priced for.
pub const SALE_USD: f64 = 100.0;
/// A pool with less than this on its quote side is too thin to accept.
pub const MIN_QUOTE_LIQUIDITY_USD: f64 = 10_000.0;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Unit {
    Usd,
    Inr,
    Ngn,
    GoldGram,
    Btc,
}

impl Unit {
    pub const ALL: [Unit; 5] = [Unit::Usd, Unit::Inr, Unit::Ngn, Unit::GoldGram, Unit::Btc];
    /// The `Ref` slot, which is also `Circle.unit`.
    pub fn slot(self) -> u8 {
        self as u8
    }
}

/// One `simple/price` response.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct UnitPrices {
    /// USDC in dollars, rupees and naira.
    pub usdc: [f64; 3],
    pub btc_usd: f64,
    pub paxg_usd: f64,
    /// The oldest `last_updated_at` among the inputs.
    pub as_of: u64,
}

/// Parses `simple/price?ids=IDS&vs_currencies=VS&include_last_updated_at=true`.
/// Any missing or non-positive number refuses the whole response.
pub fn parse_units(raw: &Value) -> Result<UnitPrices> {
    let number = |id: &str, field: &str| -> Result<f64> {
        raw[id][field]
            .as_f64()
            .filter(|n| n.is_finite() && *n > 0.0)
            .ok_or_else(|| anyhow!("simple/price has no {id}.{field}"))
    };
    let mut as_of = u64::MAX;
    for id in IDS.split(',') {
        as_of = as_of.min(number(id, "last_updated_at")? as u64);
    }
    Ok(UnitPrices {
        usdc: [
            number("usd-coin", "usd")?,
            number("usd-coin", "inr")?,
            number("usd-coin", "ngn")?,
        ],
        btc_usd: number("bitcoin", "usd")?,
        paxg_usd: number("pax-gold", "usd")?,
        as_of,
    })
}

/// USDC per one `unit`.
pub fn unit_value(prices: &UnitPrices, unit: Unit) -> f64 {
    let [usd, inr, ngn] = prices.usdc;
    match unit {
        Unit::Usd => 1.0 / usd,
        Unit::Inr => 1.0 / inr,
        Unit::Ngn => 1.0 / ngn,
        Unit::GoldGram => prices.paxg_usd / GRAMS_PER_TROY_OUNCE / usd,
        Unit::Btc => prices.btc_usd / usd,
    }
}

/// Dollars per token a sale of `sale_usd` gets from a constant-product
/// pool, before its fee: `price * quote / (base + sale)`, both sides in
/// dollars. `None` without the pool's composition. A concentrated pool pays
/// more than this near its price, so the value errs low.
pub fn sale_price_usd(pool: &Pool, sale_usd: f64) -> Option<f64> {
    let price = pool.base_price_usd.filter(|p| *p > 0.0)?;
    let base = pool.base_liquidity_usd.filter(|b| *b > 0.0)?;
    let quote = pool.quote_liquidity_usd.filter(|q| *q > 0.0)?;
    Some(price * quote / (base + sale_usd))
}

/// True when the token must not be accepted: its mint can freeze accounts
/// (or the answer is missing), or the pool is too thin.
pub fn refused(token_info: &Value, pool: &Pool) -> bool {
    let frozen = token_info["data"]["attributes"]["freeze_authority"].as_str() != Some("no");
    let thin = pool.quote_liquidity_usd.unwrap_or(0.0) < MIN_QUOTE_LIQUIDITY_USD;
    frozen || thin
}

/// Atoms of token 0 (6 decimals) per atom of the other token, as the
/// program's alt slot holds it before scaling.
pub fn alt_value(sale_price_usd: f64, usdc_usd: f64, alt_decimals: u32) -> f64 {
    sale_price_usd / usdc_usd * 10f64.powi(6 - alt_decimals as i32)
}

/// What the pollers last learned. A slot with no entry reads as degraded,
/// so its reporter does not post.
#[derive(Default)]
pub struct Feed {
    pub units: Option<UnitPrices>,
    /// The other token: its value, when it was fetched, and its flags.
    pub alt: Option<(f64, u64, u8)>,
}

pub type SharedFeed = Arc<Mutex<Feed>>;

fn missing(what: &str) -> Reading {
    Reading {
        degraded: true,
        reasons: vec![format!("no {what} yet")],
        ..Reading::default()
    }
}

/// The reading the reporter of `slot` posts from.
pub fn reading(feed: &Feed, slot: u8) -> Reading {
    if slot as usize >= UNIT_SLOTS {
        return match feed.alt {
            Some((value, as_of, _)) => Reading {
                value: Some(value),
                as_of: Some(as_of),
                ..Reading::default()
            },
            None => missing("pool data"),
        };
    }
    let (Some(prices), Some(unit)) = (
        feed.units,
        Unit::ALL.into_iter().find(|unit| unit.slot() == slot),
    ) else {
        return missing("unit prices");
    };
    Reading {
        value: Some(unit_value(&prices, unit)),
        as_of: Some(prices.as_of),
        ..Reading::default()
    }
}

/// The flags byte a post of `slot` carries.
pub fn flags(feed: &Feed, slot: u8) -> u8 {
    match feed.alt {
        Some((_, _, flags)) if slot as usize >= UNIT_SLOTS => flags,
        _ => 0,
    }
}

pub fn alt_flags(refuse: bool) -> u8 {
    if refuse {
        REF_REFUSE
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chit::{reference::PRICE_SCALE, round::due_amount};

    fn recorded() -> UnitPrices {
        // Recorded from the keyless public API on 9 Dec 2026.
        parse_units(
            &serde_json::from_str(include_str!("../fixtures/simple_price_units.json")).unwrap(),
        )
        .unwrap()
    }

    fn pool() -> Pool {
        let raw: Value =
            serde_json::from_str(include_str!("../fixtures/onchain_pool.sample.json")).unwrap();
        let a = &raw["data"][0]["attributes"];
        let number = |name: &str| a[name].as_str().and_then(|text| text.parse().ok());
        Pool {
            address: a["address"].as_str().unwrap().to_string(),
            name: None,
            dex: None,
            base_token: None,
            quote_token: None,
            created_at: None,
            base_price_usd: number("base_token_price_usd"),
            quote_price_usd: number("quote_token_price_usd"),
            reserve_usd: number("reserve_in_usd"),
            base_liquidity_usd: number("base_token_liquidity_usd"),
            quote_liquidity_usd: number("quote_token_liquidity_usd"),
            fdv_usd: None,
            market_cap_usd: None,
            volume_usd_h24: None,
            attributes: a.clone(),
        }
    }

    #[test]
    fn a_recorded_response_gives_every_unit_in_usdc() {
        let prices = recorded();
        assert_eq!(prices.usdc, [0.999882, 92.6, 1364.96]);
        assert_eq!(prices.as_of, 1_796_830_736);
        let close = |a: f64, b: f64| (a - b).abs() < b * 1e-9;
        assert!(close(unit_value(&prices, Unit::Usd), 1.0 / 0.999882));
        assert!(close(unit_value(&prices, Unit::Inr), 1.0 / 92.6));
        assert!(close(unit_value(&prices, Unit::Ngn), 1.0 / 1364.96));
        assert!(close(unit_value(&prices, Unit::Btc), 50_757.0 / 0.999882));
        assert!(close(
            unit_value(&prices, Unit::GoldGram),
            3_769.53 / 31.1034768 / 0.999882
        ));
        // 5,000 rupees a round is about 54 USDC at the program's scale.
        let value = (unit_value(&prices, Unit::Inr) * PRICE_SCALE as f64) as i64;
        assert_eq!(due_amount(5_000_000_000, value), Ok(53_995_680));
    }

    #[test]
    fn a_response_missing_a_number_is_refused_whole() {
        let mut raw: Value =
            serde_json::from_str(include_str!("../fixtures/simple_price_units.json")).unwrap();
        raw["usd-coin"]["ngn"] = Value::Null;
        assert!(parse_units(&raw)
            .unwrap_err()
            .to_string()
            .contains("usd-coin.ngn"));
        raw["usd-coin"]["ngn"] = serde_json::json!(0);
        assert!(parse_units(&raw).is_err());
        assert!(parse_units(&serde_json::json!({})).is_err());
    }

    #[test]
    fn the_unit_slots_are_the_enum_order() {
        assert_eq!(Unit::ALL.map(Unit::slot), [0, 1, 2, 3, 4]);
        assert!(Unit::ALL
            .iter()
            .all(|unit| (unit.slot() as usize) < UNIT_SLOTS));
    }

    #[test]
    fn the_other_token_is_priced_for_a_sale_not_at_the_mid() {
        let pool = pool();
        let price = sale_price_usd(&pool, SALE_USD).unwrap();
        // 0.02104 * 420600.25 / (421400.25 + 100)
        assert!((price - 0.020_995_074).abs() < 1e-9, "{price}");
        assert!(price < pool.base_price_usd.unwrap());
        // A larger sale gets less per token.
        assert!(sale_price_usd(&pool, 10_000.0).unwrap() < price);
        // Without the composition there is no price.
        let bare = Pool {
            base_liquidity_usd: None,
            ..pool.clone()
        };
        assert_eq!(sale_price_usd(&bare, SALE_USD), None);
        // Six decimals against six: USDC atoms per atom is the price.
        assert!((alt_value(price, 1.0, 6) - price).abs() < 1e-12);
        assert!((alt_value(price, 1.0, 9) - price / 1_000.0).abs() < 1e-12);
    }

    #[test]
    fn a_freezable_or_thin_token_is_refused() {
        let info: Value =
            serde_json::from_str(include_str!("../fixtures/onchain_token_info.sample.json"))
                .unwrap();
        let pool = pool();
        assert!(!refused(&info, &pool));
        let mut frozen = info.clone();
        frozen["data"]["attributes"]["freeze_authority"] = serde_json::json!("yes");
        assert!(refused(&frozen, &pool));
        // No answer is not a "no".
        assert!(refused(&serde_json::json!({}), &pool));
        let thin = Pool {
            quote_liquidity_usd: Some(9_999.0),
            ..pool
        };
        assert!(refused(&info, &thin));
        assert_eq!((alt_flags(true), alt_flags(false)), (REF_REFUSE, 0));
    }

    #[test]
    fn a_slot_without_data_reads_as_degraded() {
        let mut feed = Feed::default();
        assert!(reading(&feed, 1).degraded);
        assert!(reading(&feed, UNIT_SLOTS as u8).degraded);
        feed.units = Some(recorded());
        let inr = reading(&feed, 1);
        assert_eq!((inr.degraded, inr.as_of), (false, Some(1_796_830_736)));
        assert!((inr.value.unwrap() - 1.0 / 92.6).abs() < 1e-12);
        // A unit slot nobody feeds, and the other token before its pool.
        assert!(reading(&feed, 9).degraded);
        assert!(reading(&feed, UNIT_SLOTS as u8).degraded);
        feed.alt = Some((0.021, 1_796_830_800, REF_REFUSE));
        let alt = reading(&feed, UNIT_SLOTS as u8);
        assert_eq!((alt.value, alt.as_of), (Some(0.021), Some(1_796_830_800)));
        assert_eq!(
            (flags(&feed, UNIT_SLOTS as u8), flags(&feed, 0)),
            (REF_REFUSE, 0)
        );
    }
}
