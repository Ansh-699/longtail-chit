//! Configuration from the environment. Names only: values never reach a
//! log, an error or the status endpoint.

use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
};

use anyhow::{anyhow, bail, Context, Result};
use feed_kit::solana::{pubkey, Keypair, Pubkey};

use crate::{host::HostPolicy, scheduler::TopUpPolicy};

/// Where the host keeps its ledger unless `STATE_DIR` says otherwise.
const STATE_DIR: &str = "/var/lib/longtail/chit";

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
    /// The service key: posts reference values, pays for the scheduler's
    /// transactions and organises the hosted tables. From
    /// `REPORTER_KEYPAIR_FILE` (a key file only its owner can read) or
    /// `REPORTER_KEYPAIR_JSON`.
    pub reporter: Keypair,
    /// The table bots, from `BOT_KEYPAIR_FILES` (comma-separated key
    /// files) or `BOT_KEYPAIRS_JSON`.
    pub bots: Vec<Keypair>,
    /// The table host: `HOST_TABLES` and its limits.
    pub host: HostPolicy,
    /// `STATE_DIR`: where the host's ledger is kept.
    pub state_dir: PathBuf,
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
        let reporter = Keypair::for_role("REPORTER", get)?
            .ok_or_else(|| anyhow!("REPORTER_KEYPAIR_FILE or REPORTER_KEYPAIR_JSON is not set"))?;
        let bots = match (get("BOT_KEYPAIR_FILES"), get("BOT_KEYPAIRS_JSON")) {
            (Some(_), Some(_)) => bail!("set BOT_KEYPAIR_FILES or BOT_KEYPAIRS_JSON, not both"),
            (Some(paths), None) => paths
                .split(',')
                .map(str::trim)
                .filter(|path| !path.is_empty())
                .map(|path| Keypair::from_file(Path::new(path)).context("BOT_KEYPAIR_FILES"))
                .collect::<Result<Vec<_>>>()?,
            // A JSON array of keypair arrays.
            (None, Some(text)) => serde_json::from_str::<Vec<Vec<u8>>>(&text)
                .map_err(|_| anyhow!("BOT_KEYPAIRS_JSON must be a JSON array of keypair arrays"))?
                .iter()
                .map(|key| {
                    Keypair::from_json(&serde_json::to_string(key).expect("numbers"))
                        .context("BOT_KEYPAIRS_JSON")
                })
                .collect::<Result<Vec<_>>>()?,
            (None, None) => vec![],
        };
        // A bot is told from a person by its key, and the host takes no
        // seat at its own table.
        let mut seats = vec![reporter.pubkey()];
        for bot in &bots {
            if seats.contains(&bot.pubkey()) {
                bail!("every bot needs a key of its own, and not the reporter's");
            }
            seats.push(bot.pubkey());
        }
        let whole = |name: &str, default: u64| -> Result<u64> {
            get(name).map_or(Ok(default), |text| {
                text.parse()
                    .map_err(|_| anyhow!("{name} must be a whole number"))
            })
        };
        let seconds = |name: &str, default: i64| -> Result<i64> {
            let seconds = whole(name, default as u64)?;
            i64::try_from(seconds)
                .ok()
                .filter(|seconds| *seconds <= 366 * 86_400)
                .ok_or_else(|| anyhow!("{name} must be at most a year of seconds"))
        };
        let default = HostPolicy::default();
        let host = HostPolicy {
            enabled: flag("HOST_TABLES", false)?,
            max_running: whole("HOST_MAX_RUNNING", default.max_running as u64)?
                .min(u64::from(u32::MAX)) as usize,
            daily_circles: whole("HOST_DAILY_CIRCLES", default.daily_circles.into())?
                .min(u64::from(u32::MAX)) as u32,
            daily_lamports: whole("HOST_DAILY_LAMPORTS", default.daily_lamports)?,
            fill_seconds: seconds("HOST_FILL_SECONDS", default.fill_seconds)?,
            close_after_s: seconds("HOST_CLOSE_AFTER_S", default.close_after_s)?,
            balance_floor: default.balance_floor,
        };
        if host.fill_seconds < 60 {
            bail!("HOST_FILL_SECONDS must be at least 60");
        }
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
            reporter,
            bots,
            host,
            state_dir: get("STATE_DIR")
                .unwrap_or_else(|| STATE_DIR.to_string())
                .into(),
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

    /// What `solana-keygen` writes for the key of `seed`: the seed, then
    /// the public key.
    fn keypair_json(seed: u8) -> String {
        let mut bytes = vec![seed; 32];
        bytes.extend_from_slice(&Keypair::from_seed(&[seed; 32]).pubkey());
        serde_json::to_string(&bytes).unwrap()
    }

    /// Stands for the reporter's keypair JSON in a test's variables.
    const KEY: &str = "<the reporter's key>";

    fn parse(pairs: &[(&str, &str)]) -> Result<Config> {
        let vars: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| {
                let value = if *v == KEY {
                    keypair_json(1)
                } else {
                    v.to_string()
                };
                (k.to_string(), value)
            })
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
        ("REPORTER_KEYPAIR_JSON", KEY),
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
        let unset = "REPORTER_KEYPAIR_FILE or REPORTER_KEYPAIR_JSON is not set";
        assert!(error(&[BASE[0], BASE[2], BASE[3]]).contains(unset));
        assert!(error(&BASE[1..]).contains("L1_RPC_URL is not set"));
        // Empty counts as unset.
        assert!(error(&with(&[("REPORTER_KEYPAIR_JSON", "  ")])).contains(unset));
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
            (
                "BOT_KEYPAIRS_JSON",
                &format!("[{},{}]", keypair_json(2), keypair_json(3)),
            ),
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
        let bots: Vec<Pubkey> = config.bots.iter().map(Keypair::pubkey).collect();
        let key = |seed: u8| Keypair::from_seed(&[seed; 32]).pubkey();
        assert_eq!(bots, [key(2), key(3)]);
        assert_eq!(config.reporter.pubkey(), key(1));
        assert!(error(&with(&[("BOT_KEYPAIRS_JSON", "[[1,2],[3]]")])).contains("BOT_KEYPAIRS_JSON"));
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

    /// A key file of `seed`'s key with these permission bits.
    fn key_file(dir: &Path, name: &str, seed: u8, mode: u32) -> String {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, keypair_json(seed)).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).unwrap();
        path.to_str().unwrap().to_string()
    }

    #[test]
    fn keys_come_from_owner_only_files_or_from_the_environment() {
        let dir = crate::spend::tests::Dir::new("keys");
        let key = |seed: u8| Keypair::from_seed(&[seed; 32]).pubkey();
        let reporter = key_file(&dir.0, "reporter.json", 1, 0o600);
        let bots = format!(
            "{}, {}",
            key_file(&dir.0, "bot1.json", 2, 0o600),
            key_file(&dir.0, "bot2.json", 3, 0o400)
        );
        let files = [
            BASE[0],
            BASE[2],
            BASE[3],
            ("REPORTER_KEYPAIR_FILE", reporter.as_str()),
            ("BOT_KEYPAIR_FILES", bots.as_str()),
        ];
        let config = parse(&files).unwrap();
        assert_eq!(config.reporter.pubkey(), key(1));
        let wallets: Vec<Pubkey> = config.bots.iter().map(Keypair::pubkey).collect();
        assert_eq!(wallets, [key(2), key(3)]);

        // One or the other, never both.
        let both = [&files[..], &[("REPORTER_KEYPAIR_JSON", KEY)]].concat();
        assert!(error(&both).contains("not both"));
        let both = [&files[..], &[("BOT_KEYPAIRS_JSON", "[]")]].concat();
        assert!(error(&both).contains("BOT_KEYPAIR_FILES or BOT_KEYPAIRS_JSON, not both"));
        // A key the group or others can read is refused, and so is a
        // file that is not there.
        for mode in [0o640, 0o604] {
            let open = key_file(&dir.0, "open.json", 4, mode);
            let message = error(&with(&[("BOT_KEYPAIR_FILES", &open)]));
            assert!(message.contains("readable by group or others"), "{message}");
            let message = error(&[BASE[0], BASE[2], BASE[3], ("REPORTER_KEYPAIR_FILE", &open)]);
            assert!(message.contains("readable by group or others"), "{message}");
        }
        let nowhere = dir.0.join("nowhere.json");
        let message = error(&with(&[("BOT_KEYPAIR_FILES", nowhere.to_str().unwrap())]));
        assert!(message.contains("BOT_KEYPAIR_FILES"), "{message}");
        // A bot with the reporter's key, or two with one key.
        let same = key_file(&dir.0, "same.json", 1, 0o600);
        assert!(error(&with(&[("BOT_KEYPAIR_FILES", &same)])).contains("a key of its own"));
        let twin = key_file(&dir.0, "twin.json", 5, 0o600);
        let twice = format!("{twin},{twin}");
        assert!(error(&with(&[("BOT_KEYPAIR_FILES", &twice)])).contains("a key of its own"));
        assert_eq!(
            parse(&with(&[("BOT_KEYPAIR_FILES", &twin)]))
                .unwrap()
                .bots
                .len(),
            1
        );
    }

    #[test]
    fn the_host_is_off_until_asked_and_has_limits() {
        let config = parse(&BASE).unwrap();
        assert_eq!(config.host, HostPolicy::default());
        assert!(!config.host.enabled);
        assert_eq!(
            (
                config.host.max_running,
                config.host.daily_circles,
                config.host.daily_lamports,
                config.host.fill_seconds,
                config.host.close_after_s,
                config.host.balance_floor,
            ),
            (2, 20, 60_000_000, 30 * 86_400, 600, 120_000_000)
        );
        assert_eq!(config.state_dir, Path::new("/var/lib/longtail/chit"));
        let config = parse(&with(&[
            ("HOST_TABLES", "1"),
            ("HOST_MAX_RUNNING", "1"),
            ("HOST_DAILY_CIRCLES", "5"),
            ("HOST_DAILY_LAMPORTS", "20000000"),
            ("HOST_FILL_SECONDS", "3600"),
            ("HOST_CLOSE_AFTER_S", "0"),
            ("STATE_DIR", "/tmp/chit-state"),
        ]))
        .unwrap();
        assert_eq!(
            config.host,
            HostPolicy {
                enabled: true,
                max_running: 1,
                daily_circles: 5,
                daily_lamports: 20_000_000,
                fill_seconds: 3_600,
                close_after_s: 0,
                balance_floor: 120_000_000,
            }
        );
        assert_eq!(config.state_dir, Path::new("/tmp/chit-state"));
        for (name, bad) in [
            ("HOST_TABLES", "yes"),
            ("HOST_MAX_RUNNING", "two"),
            ("HOST_DAILY_CIRCLES", "-1"),
            ("HOST_DAILY_LAMPORTS", "0.06"),
            ("HOST_FILL_SECONDS", "59"),
            ("HOST_FILL_SECONDS", "99999999999"),
            ("HOST_CLOSE_AFTER_S", "soon"),
        ] {
            assert!(error(&with(&[(name, bad)])).contains(name), "{name}={bad}");
        }
    }

    #[test]
    fn an_error_never_repeats_a_secret_value() {
        let secret = "[9,9,9,9]";
        let message = error(&with(&[("REPORTER_KEYPAIR_JSON", secret)]));
        assert!(message.contains("REPORTER_KEYPAIR_JSON"), "{message}");
        assert!(!message.contains("9,9,9"), "{message}");
        for bots in ["{\"k\": 12345}", "[[12345, 12345]]"] {
            let message = error(&with(&[("BOT_KEYPAIRS_JSON", bots)]));
            assert!(message.contains("BOT_KEYPAIRS_JSON"), "{message}");
            assert!(!message.contains("12345"), "{message}");
        }
    }
}
