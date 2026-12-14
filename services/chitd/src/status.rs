//! `/status`: what the service is doing, with no secret in it. `/healthz`
//! comes from feed-kit and allows two post intervals between landed posts.

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use feed_kit::{budget::Budget, reporter::ReporterStatus};
use serde_json::{json, Value};

use crate::spend::Finished;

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

/// The table host, as the last pass left it.
#[derive(Clone, Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostStatus {
    /// `HOST_TABLES`.
    pub enabled: bool,
    /// The service key: the organiser of every hosted table.
    pub key: String,
    /// The table a person can join now.
    pub table: Option<String>,
    /// Every table of the key's that is not closed yet.
    pub hosted: Vec<String>,
    pub created_today: u32,
    /// Lamports the service key's landed transactions took today (UTC).
    pub spent_today: u64,
    /// `HOST_DAILY_LAMPORTS`.
    pub daily_budget: u64,
    /// No new table now: the day's budget or count is used up, the key is
    /// below its floor, or the ledger could not be read or written.
    pub paused: bool,
    /// The last 20 tables that ran to their end, newest first.
    pub recent: Vec<Finished>,
    /// What a hosted table's `create_circle` carries (`host::TABLE`).
    pub terms: Value,
}

/// Each `Ref` slot and its reporter's status.
pub type Slots = Vec<(u8, Arc<Mutex<ReporterStatus>>)>;

pub fn body(
    mode: &str,
    reporters: &Slots,
    budget: &Budget,
    scheduler: &Mutex<SchedulerStatus>,
    bots: &[String],
    host: &Mutex<HostStatus>,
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
        "bots": bots,
        "host": *host.lock().expect("status lock"),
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
        let bots = ["Bot1".to_string(), "Bot2".to_string()];
        let host = Mutex::new(HostStatus {
            enabled: true,
            key: "Service".to_string(),
            table: Some("Table".to_string()),
            hosted: vec!["Table".to_string(), "Running".to_string()],
            created_today: 2,
            spent_today: 1_400_000,
            daily_budget: 60_000_000,
            paused: false,
            recent: vec![Finished {
                circle: "Done".to_string(),
                rounds: 3,
                closed_at: 90,
                close_signature: "Signature".to_string(),
            }],
            terms: crate::host::terms_json(2_592_000),
        });
        let body = body(
            "rollup",
            &reporters,
            &Budget::new(30, 10_000),
            &scheduler,
            &bots,
            &host,
        );
        assert_eq!(body["bots"], json!(["Bot1", "Bot2"]));
        assert_eq!(
            body["host"],
            json!({
                "enabled": true,
                "key": "Service",
                "table": "Table",
                "hosted": ["Table", "Running"],
                "createdToday": 2,
                "spentToday": 1_400_000,
                "dailyBudget": 60_000_000,
                "paused": false,
                "recent": [{"circle": "Done", "rounds": 3, "closedAt": 90, "closeSignature": "Signature"}],
                "terms": {
                    "unit": 0,
                    "seatsMax": 3,
                    "mode": 0,
                    "sealing": 1,
                    "altIndex": 255,
                    "contributionUnits": 10_000_000,
                    "stake": 5_000_000,
                    "period": 120,
                    "window": 120,
                    "onTime": 60,
                    "fillSeconds": 2_592_000,
                    "maxDiscountBps": 3_000,
                    "lateBps": 500,
                    "holdbackBps": 2_000,
                    "holdbackNewBps": 5_000,
                },
            })
        );
        // No table open: `table` is there, and null.
        let idle = Mutex::new(HostStatus::default());
        let none = super::body(
            "rollup",
            &reporters,
            &Budget::new(30, 10_000),
            &scheduler,
            &[],
            &idle,
        );
        assert_eq!(none["host"]["table"], Value::Null);
        assert_eq!(none["bots"], json!([]));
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
