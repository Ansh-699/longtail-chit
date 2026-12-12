//! Configuration from the environment. Names only: values never reach a
//! log, an error or the status endpoint.

use std::net::SocketAddr;

use anyhow::{anyhow, bail, Context, Result};
use feed_kit::solana::{pubkey, Pubkey};

use crate::scheduler::TopUpPolicy;

/// The other token a circle may accept, and the pool it is priced from.
#[derive(Clone, Debug, PartialEq)]
pub struct Alt {
    /// `Config.alt_mints` index (0 or 1).
    pub index: u8,
    /// The pool address on CoinGecko's onchain API.
    pub pool: String,
    pub mint: String,
    pub decimals: u32,
}

pub struct Config {
    pub l1_rpc_url: String,
    /// The rollup endpoint. Live prices must never fall back to L1.
    pub tee_rpc_url: String,
    /// Log in to the private rollup for a token before using it.
    pub tee_login: bool,
    /// The nonzero validator named by the program's config.
    pub validator: Pubkey,
    pub reporter_keypair_json: String,
    pub bot_keypairs_json: Vec<String>,
    pub report_only: bool,
    /// The Worker that sends push messages: its URL and the service token.
    pub worker: Option<(String, String)>,
    pub alt: Option<Alt>,
    pub status_addr: SocketAddr,
    /// Seconds between CoinGecko polls; the plan's default when unset.
    pub poll_seconds: Option<u64>,
    /// Addresses of circles to watch besides the ones discovered.
    pub circles: Vec<Pubkey>,
    /// When delegated fee payers (circles, the sponsor) get lamports in the
    /// rollup: `TOPUP_BELOW_SOL` and `TOPUP_SOL`.
    pub top_up: TopUpPolicy,
}

impl Config {
    pub fn from_env() -> Result<Self> {
        Self::from(|name| std::env::var(name).ok())
    }

    /// `get` looks a variable up; empty counts as unset.
    pub fn from(get: impl Fn(&str) -> Option<String>) -> Result<Self> {
        let get = |name: &str| {
            get(name)
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        };
        let need = |name: &str| get(name).ok_or_else(|| anyhow!("{name} is not set"));
        let validator = pubkey(&need("VALIDATOR")?).context("VALIDATOR")?;
        if validator == [0; 32] {
            bail!("VALIDATOR must be nonzero to post live reference values");
        }
        let l1_rpc_url = need("L1_RPC_URL")?;
        let tee_rpc_url = need("TEE_RPC_URL")?;
        if tee_rpc_url.trim_end_matches('/') == l1_rpc_url.trim_end_matches('/') {
            bail!("TEE_RPC_URL must be separate from L1_RPC_URL");
        }
        let flag = |name: &str, default: bool| -> Result<bool> {
            match get(name).as_deref() {
                None => Ok(default),
                Some("1") | Some("true") => Ok(true),
                Some("0") | Some("false") => Ok(false),
                Some(_) => bail!("{name} must be 0 or 1"),
            }
        };
        let bot_keypairs_json = match get("BOT_KEYPAIRS_JSON") {
            None => vec![],
            // A JSON array of keypair arrays.
            Some(text) => serde_json::from_str::<Vec<Vec<u8>>>(&text)
                .map_err(|_| anyhow!("BOT_KEYPAIRS_JSON must be a JSON array of keypair arrays"))?
                .iter()
                .map(|key| serde_json::to_string(key).expect("numbers"))
                .collect(),
        };
        let worker = match (get("WORKER_URL"), get("WORKER_SERVICE_TOKEN")) {
            (Some(url), Some(token)) => Some((url, token)),
            (None, None) => None,
            _ => bail!("WORKER_URL and WORKER_SERVICE_TOKEN go together"),
        };
        let alt = match (get("ALT_POOL"), get("ALT_MINT")) {
            (Some(pool), Some(mint)) => {
                pubkey(&mint).context("ALT_MINT")?;
                let number = |name: &str, default: u32| -> Result<u32> {
                    get(name).map_or(Ok(default), |text| {
                        text.parse()
                            .map_err(|_| anyhow!("{name} must be a whole number"))
                    })
                };
                let index = number("ALT_INDEX", 0)?;
                if index > 1 {
                    bail!("ALT_INDEX must be 0 or 1");
                }
                Some(Alt {
                    index: index as u8,
                    pool,
                    mint,
                    decimals: number("ALT_DECIMALS", 6)?,
                })
            }
            (None, None) => None,
            _ => bail!("ALT_POOL and ALT_MINT go together"),
        };
        let circles = get("CIRCLES")
            .map(|list| {
                list.split(',')
                    .map(|text| pubkey(text.trim()).context("CIRCLES"))
                    .collect::<Result<Vec<_>>>()
            })
            .transpose()?
            .unwrap_or_default();
        let sol = |name: &str, default: u64| -> Result<u64> {
            get(name).map_or(Ok(default), |text| {
                text.parse::<f64>()
                    .ok()
                    .filter(|sol| sol.is_finite() && *sol >= 0.0 && *sol < 1_000.0)
                    .map(|sol| (sol * 1e9).round() as u64)
                    .ok_or_else(|| anyhow!("{name} must be a number of SOL under 1,000"))
            })
        };
        let default = TopUpPolicy::default();
        let top_up = TopUpPolicy {
            below: sol("TOPUP_BELOW_SOL", default.below)?,
            amount: sol("TOPUP_SOL", default.amount)?,
        };
        Ok(Self {
            l1_rpc_url,
            tee_rpc_url,
            tee_login: flag("TEE_LOGIN", true)?,
            validator,
            reporter_keypair_json: need("REPORTER_KEYPAIR_JSON")?,
            bot_keypairs_json,
            report_only: flag("CHIT_REPORT_ONLY", false)?,
            worker,
            alt,
            status_addr: get("STATUS_ADDR")
                .unwrap_or_else(|| "127.0.0.1:8790".to_string())
                .parse()
                .map_err(|_| anyhow!("STATUS_ADDR must be host:port"))?,
            poll_seconds: get("POLL_SECONDS")
                .map(|text| {
                    text.parse()
                        .map_err(|_| anyhow!("POLL_SECONDS must be a whole number"))
                })
                .transpose()?,
            circles,
            top_up,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    const VALIDATOR: &str = "MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57";

    fn parse(pairs: &[(&str, &str)]) -> Result<Config> {
        let vars: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        Config::from(|name| vars.get(name).cloned())
    }

    fn error(pairs: &[(&str, &str)]) -> String {
        match parse(pairs) {
            Ok(_) => panic!("accepted {pairs:?}"),
            Err(error) => format!("{error:#}"),
        }
    }

    const BASE: [(&str, &str); 4] = [
        ("L1_RPC_URL", "http://l1"),
        ("REPORTER_KEYPAIR_JSON", "[1]"),
        ("VALIDATOR", VALIDATOR),
        ("TEE_RPC_URL", "http://tee"),
    ];

    fn with<'a>(extra: &[(&'a str, &'a str)]) -> Vec<(&'a str, &'a str)> {
        [&BASE[..], extra].concat()
    }

    #[test]
    fn even_report_only_requires_a_nonzero_validator_and_a_separate_rollup() {
        assert!(error(&BASE[..2]).contains("VALIDATOR"));
        let report = ("CHIT_REPORT_ONLY", "1");
        let zero = ("VALIDATOR", "11111111111111111111111111111111");
        assert!(error(&with(&[zero, report])).contains("nonzero"));
        assert!(error(&with(&[("TEE_RPC_URL", "http://l1/"), report])).contains("separate"));
        let config = parse(&BASE).unwrap();
        assert!(!config.report_only);
        assert!(parse(&with(&[report])).unwrap().report_only);
        assert_eq!(config.status_addr.to_string(), "127.0.0.1:8790");
        assert!(config.worker.is_none() && config.alt.is_none() && config.circles.is_empty());
        assert!(error(&[BASE[0], BASE[2], BASE[3]]).contains("REPORTER_KEYPAIR_JSON is not set"));
        assert!(error(&BASE[1..]).contains("L1_RPC_URL is not set"));
        // Empty counts as unset.
        assert!(error(&with(&[("REPORTER_KEYPAIR_JSON", "  ")]))
            .contains("REPORTER_KEYPAIR_JSON is not set"));
    }

    #[test]
    fn rollup_mode_needs_the_rollup_endpoint_and_logs_in_by_default() {
        assert!(error(&BASE[..3]).contains("TEE_RPC_URL is not set"));
        let config = parse(&BASE).unwrap();
        assert!(config.tee_login && config.validator != [0; 32]);
        // An ordinary rollup (the commit and reveal fallback) needs no login.
        let plain = parse(&with(&[("TEE_RPC_URL", "http://er"), ("TEE_LOGIN", "0")])).unwrap();
        assert!(!plain.tee_login);
        assert!(error(&with(&[("TEE_LOGIN", "yes")])).contains("TEE_LOGIN"));
        assert!(error(&with(&[("VALIDATOR", "not base58!")])).contains("VALIDATOR"));
    }

    #[test]
    fn optional_parts_come_whole_or_not_at_all() {
        assert!(error(&with(&[("WORKER_URL", "http://w")])).contains("go together"));
        assert!(error(&with(&[("ALT_POOL", "pool")])).contains("go together"));
        let config = parse(&with(&[
            ("WORKER_URL", "http://w"),
            ("WORKER_SERVICE_TOKEN", "t"),
            ("ALT_POOL", "pool"),
            ("ALT_MINT", VALIDATOR),
            ("ALT_DECIMALS", "9"),
            ("POLL_SECONDS", "120"),
            ("CIRCLES", &format!("{VALIDATOR}, {VALIDATOR}")),
            ("BOT_KEYPAIRS_JSON", "[[1,2],[3]]"),
        ]))
        .unwrap();
        assert_eq!(config.worker, Some(("http://w".into(), "t".into())));
        assert_eq!(
            config.alt,
            Some(Alt {
                index: 0,
                pool: "pool".into(),
                mint: VALIDATOR.into(),
                decimals: 9
            })
        );
        assert_eq!((config.poll_seconds, config.circles.len()), (Some(120), 2));
        assert_eq!(config.bot_keypairs_json, ["[1,2]", "[3]"]);
        for bad in ["2", "256", "257"] {
            assert!(error(&with(&[
                ("ALT_POOL", "p"),
                ("ALT_MINT", VALIDATOR),
                ("ALT_INDEX", bad)
            ]))
            .contains("ALT_INDEX"));
        }
        assert!(error(&with(&[("BOT_KEYPAIRS_JSON", "{}")])).contains("BOT_KEYPAIRS_JSON"));
        assert!(error(&with(&[("STATUS_ADDR", "nowhere")])).contains("STATUS_ADDR"));
    }

    #[test]
    fn top_ups_default_or_come_in_sol() {
        assert_eq!(parse(&BASE).unwrap().top_up, TopUpPolicy::default());
        let config = parse(&with(&[("TOPUP_BELOW_SOL", "0.01"), ("TOPUP_SOL", "0.25")])).unwrap();
        assert_eq!(
            config.top_up,
            TopUpPolicy {
                below: 10_000_000,
                amount: 250_000_000
            }
        );
        for bad in ["-1", "lots", "NaN", "5000"] {
            assert!(error(&with(&[("TOPUP_SOL", bad)])).contains("TOPUP_SOL"));
        }
    }

    #[test]
    fn an_error_never_repeats_a_secret_value() {
        let secret = "[9,9,9,9]";
        let message = error(&with(&[
            ("REPORTER_KEYPAIR_JSON", secret),
            ("BOT_KEYPAIRS_JSON", "{\"k\": 12345}"),
        ]));
        assert!(
            !message.contains("9,9,9") && !message.contains("12345"),
            "{message}"
        );
    }
}
