//! Reference values from CoinGecko. Pure functions turn responses into
//! [`Reading`]s; one feed-kit `Reporters` loop posts every `Ref` slot, inside
//! the program's move cap, and stops a slot when its source goes stale.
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

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use anyhow::{anyhow, Result};
use chit::state::{REF_REFUSE, UNIT_SLOTS};
use feed_kit::{
    client::{Pool, SimplePrices, TokenInfo},
    reference::Reading,
};

pub const IDS: [&str; 3] = ["usd-coin", "bitcoin", "pax-gold"];
pub const VS: [&str; 3] = ["usd", "inr", "ngn"];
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

/// The unit prices in one `simple/price` response for [`IDS`] in [`VS`],
/// as feed-kit's `simple_prices` decodes it. Any missing price or update
/// time refuses the whole response.
pub fn units(rows: &HashMap<String, SimplePrices>) -> Result<UnitPrices> {
    let row = |id: &str| {
        rows.get(id)
            .ok_or_else(|| anyhow!("simple/price has no {id}"))
    };
    let price = |id: &str, vs: &str| -> Result<f64> {
        row(id)?
            .prices
            .get(vs)
            .copied()
            .ok_or_else(|| anyhow!("simple/price has no {id}.{vs}"))
    };
    let mut as_of = u64::MAX;
    for id in IDS {
        let at = row(id)?
            .last_updated_at
            .ok_or_else(|| anyhow!("simple/price has no {id}.last_updated_at"))?;
        as_of = as_of.min(at);
    }
    Ok(UnitPrices {
        usdc: [
            price("usd-coin", "usd")?,
            price("usd-coin", "inr")?,
            price("usd-coin", "ngn")?,
        ],
        btc_usd: price("bitcoin", "usd")?,
        paxg_usd: price("pax-gold", "usd")?,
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

/// `mint`'s side of `pool`: its price in dollars, the dollars on its own
/// side and on the other side (with `include_composition=true`). `None`
/// when the pool does not hold the token.
fn sides(pool: &Pool, mint: &str) -> Option<(Option<f64>, Option<f64>, Option<f64>)> {
    if pool.base_token.as_deref() == Some(mint) {
        Some((
            pool.base_price_usd,
            pool.base_liquidity_usd,
            pool.quote_liquidity_usd,
        ))
    } else if pool.quote_token.as_deref() == Some(mint) {
        Some((
            pool.quote_price_usd,
            pool.quote_liquidity_usd,
            pool.base_liquidity_usd,
        ))
    } else {
        None
    }
}

/// Dollars per token a sale of `sale_usd` of `mint` gets from a
/// constant-product pool, before its fee: `price * other / (own + sale)`,
/// both sides in dollars, on whichever side of the pool the token sits.
/// `None` without the pool's composition or when the pool does not hold
/// the token. A concentrated pool pays more than this near its price, so
/// the value errs low.
pub fn sale_price_usd(pool: &Pool, mint: &str, sale_usd: f64) -> Option<f64> {
    let (price, own, other) = sides(pool, mint)?;
    let price = price.filter(|p| *p > 0.0)?;
    let own = own.filter(|b| *b > 0.0)?;
    let other = other.filter(|q| *q > 0.0)?;
    Some(price * other / (own + sale_usd))
}

/// True when what a sale of `mint` is paid from, the other side of the
/// pool, is too thin (or the pool does not hold the token).
pub fn thin(pool: &Pool, mint: &str) -> bool {
    sides(pool, mint)
        .and_then(|(_, _, other)| other)
        .is_none_or(|other| other < MIN_QUOTE_LIQUIDITY_USD)
}

/// True when the token must not be accepted: its mint can freeze accounts,
/// nobody said whether it can (no answer yet, or no field), or the pool is
/// too thin.
pub fn refused(info: Option<&TokenInfo>, pool: &Pool, mint: &str) -> bool {
    info.and_then(TokenInfo::can_freeze) != Some(false) || thin(pool, mint)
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
    /// The other token, its oldest price input and its flags.
    pub alt: Option<(f64, u64, u8)>,
}

impl Feed {
    /// A new pool snapshot does not refresh the USDC conversion rate.
    pub fn update_alt(&mut self, price: f64, fetched_at: u64, decimals: u32, flags: u8) {
        self.alt = self.units.map(|units| {
            (
                alt_value(price, units.usdc[0], decimals),
                fetched_at.min(units.as_of),
                flags,
            )
        });
    }

    pub fn expire(&mut self, now: u64, max_age: u64) {
        let fresh = |at: u64| at <= now && now - at <= max_age;
        self.units = self.units.filter(|p| fresh(p.as_of));
        self.alt = self.alt.filter(|p| fresh(p.1));
    }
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
    use feed_kit::client::parse_simple_prices;
    use serde_json::Value;

    /// Invented values in the shape `simple/price` returns.
    fn sample() -> Value {
        serde_json::from_str(include_str!("../fixtures/simple_price_units.sample.json")).unwrap()
    }

    fn prices_of(raw: &Value) -> Result<UnitPrices> {
        units(&parse_simple_prices(raw, &VS)?)
    }

    fn pool() -> Pool {
        let raw: Value =
            serde_json::from_str(include_str!("../fixtures/onchain_pool.sample.json")).unwrap();
        Pool::list_from_json(&raw).unwrap().remove(0)
    }

    fn info() -> TokenInfo {
        let raw: Value =
            serde_json::from_str(include_str!("../fixtures/onchain_token_info.sample.json"))
                .unwrap();
        TokenInfo::from_json(&raw).unwrap()
    }

    #[test]
    fn a_response_gives_every_unit_in_usdc() {
        let prices = prices_of(&sample()).unwrap();
        assert_eq!(prices.usdc, [1.0002, 84.0, 1500.0]);
        assert_eq!((prices.btc_usd, prices.paxg_usd), (60_000.0, 3_110.347_68));
        // The oldest of the three update times.
        assert_eq!(prices.as_of, 1_796_817_590);
        let close = |a: f64, b: f64| (a - b).abs() < b * 1e-9;
        assert!(close(unit_value(&prices, Unit::Usd), 1.0 / 1.0002));
        assert!(close(unit_value(&prices, Unit::Inr), 1.0 / 84.0));
        assert!(close(unit_value(&prices, Unit::Ngn), 1.0 / 1_500.0));
        assert!(close(unit_value(&prices, Unit::Btc), 60_000.0 / 1.0002));
        // 3,110.34768 dollars an ounce is 100 dollars a gram.
        assert!(close(unit_value(&prices, Unit::GoldGram), 100.0 / 1.0002));
        // 5,000 rupees a round at 84 rupees a USDC, at the program's scale.
        let value = (unit_value(&prices, Unit::Inr) * PRICE_SCALE as f64) as i64;
        assert_eq!(due_amount(5_000_000_000, value), Ok(59_523_809));
    }

    #[test]
    fn a_response_missing_a_number_is_refused_whole() {
        let mut raw = sample();
        raw["usd-coin"]["ngn"] = Value::Null;
        assert!(prices_of(&raw)
            .unwrap_err()
            .to_string()
            .contains("usd-coin.ngn"));
        raw["usd-coin"]["ngn"] = serde_json::json!(0);
        assert!(prices_of(&raw).is_err());
        let mut raw = sample();
        raw["pax-gold"]["last_updated_at"] = Value::Null;
        assert!(prices_of(&raw)
            .unwrap_err()
            .to_string()
            .contains("pax-gold.last_updated_at"));
        let mut raw = sample();
        raw.as_object_mut().unwrap().remove("bitcoin");
        assert!(prices_of(&raw).is_err());
        assert!(prices_of(&serde_json::json!({})).is_err());
    }

    #[test]
    fn the_unit_slots_are_the_enum_order() {
        assert_eq!(Unit::ALL.map(Unit::slot), [0, 1, 2, 3, 4]);
        assert!(Unit::ALL
            .iter()
            .all(|unit| (unit.slot() as usize) < UNIT_SLOTS));
    }

    /// The sample pool's base token.
    const SKR: &str = "SKRbvo6Gf7GondiT3BbTfuRDPqLWei4j2Qy2NPGZhW3";
    const USDC: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

    #[test]
    fn the_other_token_is_priced_for_a_sale_not_at_the_mid() {
        let pool = pool();
        assert_eq!(
            (pool.base_token.as_deref(), pool.quote_token.as_deref()),
            (Some(SKR), Some(USDC))
        );
        let price = sale_price_usd(&pool, SKR, SALE_USD).unwrap();
        // 0.02104 * 420600.25 / (421400.25 + 100)
        assert!((price - 0.020_995_074).abs() < 1e-9, "{price}");
        assert!(price < pool.base_price_usd.unwrap());
        // A larger sale gets less per token.
        assert!(sale_price_usd(&pool, SKR, 10_000.0).unwrap() < price);
        // The token on the quote side is priced from that side:
        // 0.9999 * 421400.25 / (420600.25 + 100).
        let other_way = sale_price_usd(&pool, USDC, SALE_USD).unwrap();
        assert!((other_way - 1.001_563_726).abs() < 1e-8, "{other_way}");
        // A pool that does not hold the token prices nothing.
        assert_eq!(sale_price_usd(&pool, "Unrelated1111", SALE_USD), None);
        // Without the composition there is no price.
        let bare = Pool {
            base_liquidity_usd: None,
            ..pool.clone()
        };
        assert_eq!(sale_price_usd(&bare, SKR, SALE_USD), None);
        // Six decimals against six: USDC atoms per atom is the price.
        assert!((alt_value(price, 1.0, 6) - price).abs() < 1e-12);
        assert!((alt_value(price, 1.0, 9) - price / 1_000.0).abs() < 1e-12);
    }

    #[test]
    fn a_freezable_or_thin_token_is_refused() {
        let (info, pool) = (info(), pool());
        assert_eq!(info.can_freeze(), Some(false));
        assert!(!refused(Some(&info), &pool, SKR));
        let frozen = TokenInfo {
            freeze_authority: Some("yes".into()),
            ..info.clone()
        };
        assert!(refused(Some(&frozen), &pool, SKR));
        // No answer, or an answer without the field, is not a "no".
        assert!(refused(None, &pool, SKR));
        let silent = TokenInfo {
            freeze_authority: None,
            ..info.clone()
        };
        assert!(refused(Some(&silent), &pool, SKR));
        // What a sale is paid from is the other side: thin USDC refuses SKR.
        let thin = Pool {
            quote_liquidity_usd: Some(9_999.0),
            ..pool.clone()
        };
        assert!(refused(Some(&info), &thin, SKR));
        assert!(!refused(Some(&info), &thin, USDC));
        // A pool that does not hold the token is refused.
        assert!(refused(Some(&info), &pool, "Unrelated1111"));
        assert_eq!((alt_flags(true), alt_flags(false)), (REF_REFUSE, 0));
    }

    #[test]
    fn a_pool_update_never_refreshes_the_conversion_or_retains_expired_prices() {
        let mut feed = Feed::default();
        let prices = prices_of(&sample()).unwrap();
        let now = prices.as_of;
        feed.units = Some(prices);
        feed.update_alt(0.021, now + 850, 6, 0);
        assert_eq!(reading(&feed, UNIT_SLOTS as u8).as_of, Some(now));
        feed.expire(now + 901, 900);
        assert!(feed.units.is_none() && feed.alt.is_none());
        feed.update_alt(0.030, now + 902, 6, 0);
        assert!(reading(&feed, UNIT_SLOTS as u8).degraded);
    }

    #[test]
    fn a_slot_without_data_reads_as_degraded() {
        let mut feed = Feed::default();
        assert!(reading(&feed, 1).degraded);
        assert!(reading(&feed, UNIT_SLOTS as u8).degraded);
        feed.units = Some(prices_of(&sample()).unwrap());
        let inr = reading(&feed, 1);
        assert_eq!((inr.degraded, inr.as_of), (false, Some(1_796_817_590)));
        assert!((inr.value.unwrap() - 1.0 / 84.0).abs() < 1e-12);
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
