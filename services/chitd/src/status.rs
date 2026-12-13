//! `/status`: what the service is doing, with no secret in it. `/healthz`
//! comes from feed-kit and allows two post intervals between landed posts.

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use feed_kit::{budget::Budget, reporter::ReporterStatus};
use serde_json::{json, Value};

/// What the scheduler did in its last pass.
#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerStatus {
    pub passes: u64,
    pub circles: usize,
    pub last_pass_at: Option<u64>,
    /// Instructions sent, by name.
    pub sent: BTreeMap<String, u64>,
    pub errors: u64,
    pub last_error: Option<String>,
    /// Delegated fee payers (each running circle, the sponsor) by address.
    pub fee_payers: BTreeMap<String, FeePayer>,
}

/// A delegated fee payer as the last pass found it in the rollup.
#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FeePayer {
    pub rollup_lamports: u64,
    /// What it can spend: the part above its rent-exempt minimum.
    pub spendable_lamports: u64,
    pub top_ups: u64,
    pub last_top_up_at: Option<u64>,
}

/// Each `Ref` slot and its reporter's status.
pub type Slots = Vec<(u8, Arc<Mutex<ReporterStatus>>)>;

pub fn body(
    mode: &str,
    reporters: &Slots,
    budget: &Budget,
    scheduler: &Mutex<SchedulerStatus>,
) -> Value {
    let slots: Vec<Value> = reporters
        .iter()
        .map(|(slot, status)| json!({"slot": slot, "reporter": *status.lock().expect("status lock")}))
        .collect();
    json!({
        "service": "chitd",
        "mode": mode,
        "attribution": [
            {"text": "Data by CoinGecko API", "url": "https://www.coingecko.com/en/api"},
            {"text": "On-chain data provided by GeckoTerminal", "url": "https://www.geckoterminal.com"},
        ],
        "slots": slots,
        "coingeckoBudget": budget.status(),
        "scheduler": *scheduler.lock().expect("status lock"),
    })
}

/// The newest landed post of any slot.
pub fn last_landed(reporters: &Slots) -> Option<u64> {
    reporters
        .iter()
        .filter_map(|(_, status)| status.lock().expect("status lock").last_landed_at)
        .max()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_status_names_every_slot_and_the_newest_post() {
        let slot = |landed: Option<u64>| {
            Arc::new(Mutex::new(ReporterStatus {
                last_landed_at: landed,
                ..ReporterStatus::default()
            }))
        };
        let reporters: Slots = vec![(0, slot(Some(50))), (1, slot(None)), (14, slot(Some(70)))];
        assert_eq!(last_landed(&reporters), Some(70));
        assert_eq!(last_landed(&vec![(0, slot(None))]), None);
        let payer = FeePayer {
            rollup_lamports: 50_000_000,
            spendable_lamports: 7_349_120,
            top_ups: 1,
            last_top_up_at: Some(60),
        };
        let scheduler = Mutex::new(SchedulerStatus {
            passes: 3,
            fee_payers: BTreeMap::from([("Circle1".to_string(), payer)]),
            ..SchedulerStatus::default()
        });
        let body = body("rollup", &reporters, &Budget::new(30, 10_000), &scheduler);
        assert_eq!(body["slots"].as_array().unwrap().len(), 3);
        assert_eq!(body["slots"][2]["slot"], 14);
        assert_eq!(body["scheduler"]["passes"], 3);
        let payer = &body["scheduler"]["feePayers"]["Circle1"];
        assert_eq!(
            (&payer["rollupLamports"], &payer["spendableLamports"]),
            (
                &serde_json::json!(50_000_000),
                &serde_json::json!(7_349_120)
            )
        );
        assert_eq!(
            (&payer["topUps"], &payer["lastTopUpAt"]),
            (&serde_json::json!(1), &serde_json::json!(60))
        );
        assert_eq!(body["coingeckoBudget"]["monthly"], 10_000);
        assert_eq!(body["attribution"][0]["text"], "Data by CoinGecko API");
        assert_eq!(
            body["attribution"][0]["url"],
            "https://www.coingecko.com/en/api"
        );
        assert_eq!(
            body["attribution"][1]["text"],
            "On-chain data provided by GeckoTerminal"
        );
        assert_eq!(
            body["attribution"][1]["url"],
            "https://www.geckoterminal.com"
        );
    }
}
