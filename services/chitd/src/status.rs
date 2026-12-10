//! `/status`: what the service is doing, with no secret in it. `/healthz`
//! comes from feed-kit and fails after 30 s without a landed post.

use std::sync::{Arc, Mutex};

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
    pub sent: std::collections::BTreeMap<String, u64>,
    pub errors: u64,
    pub last_error: Option<String>,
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
        "data": "Powered by CoinGecko",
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
        let scheduler = Mutex::new(SchedulerStatus {
            passes: 3,
            ..SchedulerStatus::default()
        });
        let body = body("rollup", &reporters, &Budget::new(30, 10_000), &scheduler);
        assert_eq!(body["slots"].as_array().unwrap().len(), 3);
        assert_eq!(body["slots"][2]["slot"], 14);
        assert_eq!(body["scheduler"]["passes"], 3);
        assert_eq!(body["coingeckoBudget"]["monthly"], 10_000);
        assert_eq!(body["data"], "Powered by CoinGecko");
    }
}
