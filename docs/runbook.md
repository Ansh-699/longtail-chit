# Runbook

Chit is deployed on Solana devnet and nowhere else. In this file "mainnet" means Solana, the base layer, as opposed to the rollup.

## The devnet deployment (14 Dec 2026)

| Piece | Where | What it is |
| --- | --- | --- |
| Program | `88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx` on Solana devnet | Config `CQqPdEBaSz4Ap85MjcqYBdyL8hRVCk3vKdmhZYX46mJE`, test-token mint `5sYiBVVjatb6gm8MukVScD91yQPWVRwo4Tjp2rSJCWwa` |
| Rollup | `https://devnet-as.magicblock.app`, validator `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57` | An ordinary MagicBlock devnet rollup: circles seal bids by commit and reveal. No login |
| `chitd` | systemd unit `longtail-chitd` on the VM, `127.0.0.1:8805`, published by Caddy as `https://api.ansht.in/chit/` | Posts reference values, runs the scheduler, hosts one open three-seat table at a time, runs the two bots. See [Install chitd on the VM](#install-chitd-on-the-vm) |
| Service key | `Gch4is93GQ1RDPSFdRuVPPbXHjYcjXEipVdJd98Ch7by`, file `/etc/longtail/chit/reporter.json` | The reporter and the organiser of every hosted table. Pays for everything `chitd` sends on Solana, inside a daily budget |
| Bots | Read them from `GET /status` (`bots`), files `/etc/longtail/chit/bot1.json` and `bot2.json` | Take the other two seats once a person holds one. Each pays its own fees |
| Site Worker | `longtail-chit` on Cloudflare, `https://chit.ansht.in` | The read-only website, `GET /v1/units` and the faucet at `/v1/faucet`. See [deploy/cloudflare/README.md](../deploy/cloudflare/README.md) |
| Faucet key | `7gRWhPhHRPSJkThVGtxGcvgvV4UQ9aWVuy6GMPgYL7zU`, the Worker secret `FAUCET_KEYPAIR_JSON` | Signs and pays for each drip. Its counters are in the Durable Object `FaucetLedger`. See [The faucet](#the-faucet) |

There is no separate `chit-api` Worker. `worker/` is a library of routes that the site Worker imports.

A quick look at the whole deployment, with nothing signed:

```sh
curl -fsS https://api.ansht.in/chit/healthz                     # 200 while reference values are landing
curl -fsS https://api.ansht.in/chit/status | jq '.host, .bots'  # the open table, today's spending, the bots
curl -fsS https://chit.ansht.in/v1/faucet                       # the faucet's address, balances and today's count
curl -fsS https://chit.ansht.in/v1/units                        # the five rates the planner shows
```

The rest of this file is the steps the code is written for, in the order they were taken, and what to look at when something stops. The section "Before devnet: a local rollup" is the rehearsal that can be run on one machine.

## Before devnet: a local rollup

`scripts/local-e2e.mjs` runs a whole circle against MagicBlock's own validators on this machine: fresh wallets, the VRF draw, delegation, a sealed book read through the query filtering service, three rounds, a withdrawal and its post-commit action, the finish, payouts, records and close. Each command ends with what it last passed (numbers in [cost.md](cost.md), "On a local rollup"); the 11 Dec runs include a pay action that fails and its retry, and since round 5 a stranger who funds on Solana, before each create, the old fixed addresses and the address at a nonce it saw (refused with `AddressTaken`, then made at a fresh nonce). A run longer than 2 minutes sets `LOCAL_ROLLUP_MINUTES` to its length (a run here takes 4 to 6 minutes), so the launcher's free-space guard counts the Solana validator's ledger growth. The launcher's own exit codes are not failed checks: 73 not enough disk to start, 74 the disk watchdog stopped the run, 75 it gave up waiting for the lock, 70 a validator or helper did not come up:

```sh
export CARGO_TARGET_DIR=<a target directory> CARGO_INCREMENTAL=0
mkdir -p target/e2e && solana-keygen new --no-bip39-passphrase --silent -o target/e2e/chit-keypair.json   # throwaway, gitignored
ID=$(solana-keygen pubkey target/e2e/chit-keypair.json)
solana-keygen new --no-bip39-passphrase --silent -o target/e2e/authority.json      # the upgrade authority, also throwaway
AUTHORITY=target/e2e/authority.json
CHIT_PROGRAM_ID=$ID cargo build-sbf --manifest-path programs/chit/Cargo.toml --features bpf-entrypoint,local-vrf --sbf-out-dir target/e2e
export LOCAL_ROLLUP_DIR=<a directory outside the repository, on a disk with 10 GB free> LOCAL_ROLLUP_MINUTES=10
LOCAL_ROLLUP_PRIVATE=1 LOCAL_ROLLUP_VRF=base ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/chit.so@$AUTHORITY" -- \
  node scripts/local-e2e.mjs --program "$ID" --authority "$AUTHORITY" --send                            # 48 of 48 (11 Dec, round 5)
LOCAL_ROLLUP_PRIVATE=1 LOCAL_ROLLUP_VRF=base LOCAL_ROLLUP_CRANKER=1 ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/chit.so@$AUTHORITY" -- \
  node scripts/local-e2e.mjs --program "$ID" --authority "$AUTHORITY" --send --sealing commit-reveal --crank hydra   # 50 of 50 (11 Dec, round 5)
LOCAL_ROLLUP_PRIVATE=1 LOCAL_ROLLUP_VRF=base ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/chit.so@$AUTHORITY" -- \
  node scripts/local-e2e.mjs --program "$ID" --authority "$AUTHORITY" --send --sealing commit-reveal    # 44 of 44 (11 Dec, round 5)
LOCAL_ROLLUP_PRIVATE=1 LOCAL_ROLLUP_VRF=base LOCAL_ROLLUP_CRANKER=1 ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/chit.so@$AUTHORITY" -- \
  node scripts/local-e2e.mjs --program "$ID" --authority "$AUTHORITY" --send --crank hydra              # 54 of 54 (11 Dec, round 5)
```

`local-rollup.sh` starts the base validator, the rollup, the query filtering service on 6699 (`LOCAL_ROLLUP_PRIVATE=1`), the VRF oracle on Solana (`LOCAL_ROLLUP_VRF=base`) and Hydra's crank runner (`LOCAL_ROLLUP_CRANKER=1`), runs the script and removes the ledgers. The rollup preallocates 8.1 GB. The VRF oracle is required (only the VRF program signs the draw); `--crank manual`, the default, sends `tick` itself instead of the crank. `--out <file>` writes every check, the fee payers' balances at each step and the latencies. Every helper logs at `RUST_LOG` (default info) into `LOCAL_ROLLUP_DIR`. Exit code 1 means a check failed; each prints PASS or FAIL with what it saw.

**Never deploy a `local-vrf` build.** A deployed Chit asks only MagicBlock's default VRF queue (`Cuj97gg…`), which no local oracle serves: the local `vrf-oracle` runs as `paywJi…` and answers only its own queues, `GKE6d7iv…` and `Sc9MJ…`. `local-vrf` makes `start` ask `GKE6d7iv…` instead, and that oracle's key ships inside the `vrf-oracle` binary, so on a cluster anyone could run that oracle, know the randomness first and pick the draw.

## Signed rehearsal with live prices

Use the throwaway `$ID`, `$AUTHORITY`, SBF build and working directory from the previous section. Complete the workspace installation first. Set `COINGECKO_PLAN` and, for a keyed plan, `COINGECKO_API_KEY` in the shell. This contacts CoinGecko. All signatures, fees, tokens and program accounts stay on the local validators. The service listens on loopback port 28133. This rehearsal sets the reporter post interval to ten seconds. CoinGecko polling stays within the configured plan.

```sh
CHIT_PROGRAM_ID="$ID" cargo build --locked -p chitd --features chit/local-vrf --target-dir target
export LOCAL_ROLLUP_MINUTES=8 LOCAL_ROLLUP_VRF=base LOCAL_ROLLUP_CRANKER=1
../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/chit.so@$AUTHORITY" -- \
  node scripts/local-e2e.mjs --program "$ID" --authority "$AUTHORITY" --send \
  --sealing commit-reveal --crank hydra --chitd --out target/e2e/service.json
../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/chit.so@$AUTHORITY" -- \
  node scripts/local-e2e.mjs --program "$ID" --authority "$AUTHORITY" --send \
  --sealing commit-reveal --crank hydra --chitd --practice-bots --out target/e2e/practice.json
```

The first run exercises an expired invitation, a changed seat, a guarantee, refunds and a three-member auction. The app's transaction builders and sign-and-send adapter use disposable software wallets. The local Worker rejects a wallet without a Seeker token, accepts a signed device registration and rejects that session after revocation. Registration uses an isolated KV store and sends no notifications. The test authority supplies synthetic mint IDs for the local admission records.

The Rust service must post five fresh rates, discover the delegated circle and credit the deposits. The client stops it before the last settlement to isolate a failed payment to a frozen token account. A manual retry after thaw must pay exactly once. The service then restarts and must discover, finish, pay and record the circle. The script checks final balances, vault closure and receipt cleanup.

The second run creates a separate practice mint. On 13 Dec 2026 one wallet created a five-seat circle with the app’s practice terms, four funded bots joined and bid through `chitd`, and the script observed each settlement, conservation of the practice supply and the absence of repayment records (18 checks). The table's terms have since become three seats with two bots (`TABLE` in `mobile/core/chain.ts`), and `scripts/local-e2e.mjs --practice-bots` still waits for five seats. Read from the script, not run: this second command cannot pass again until the script follows. The devnet journey (step 12 of the next section) now covers the same path.

The local runs use MagicBlock’s test VRF queue. Rebuild both binaries without `local-vrf` before any public release. A local run leaves the physical wallet, Privy login, Firebase delivery and hardware-backed TEE to be tested separately.

## First deployment (devnet)

`chitd` checks the program's config on `L1_RPC_URL` and calls `getIdentity` on the separate `TEE_RPC_URL` after any required login. Both must name the same nonzero `VALIDATOR` before the service polls CoinGecko or starts scheduling, even with `CHIT_REPORT_ONLY=1`. A zero validator makes `Ref` persistent. Reserve that mode for synthetic values in single-ledger tests.

For an alternate token, set `ALT_INDEX` to 0 or 1, `ALT_MINT` to the registered mint for that slot, `ALT_DECIMALS` to its SPL precision and `ALT_POOL` to the pool that prices it. The service checks the mint in the program config and the decimals from `getTokenSupply` at startup. An assigned slot cannot be reused for another mint. Use the refuse flag to suspend a token.

1. **Keys.** Generate a program keypair, a reporter keypair (it also pays for the scheduler's transactions) and an attester keypair. Fund the reporter and the attester. Back them up; none goes in a repository.
2. Use distinct six-decimal devnet USDC and practice mints. The rehearsal payer needs devnet SOL, mint authority and freeze authority on the practice mint only. Use a dedicated test wallet. The rehearsal mints practice tokens, pays rent and fees, and briefly freezes a fresh test account to test failed payment recovery.
3. Run `node scripts/deploy.mjs` to print the build steps. Build the program and `chitd` with the same `CHIT_PROGRAM_ID`. Set that public key in the app as well. Deploy the program before initialization.
4. Set `L1_RPC_URL`, `VALIDATOR`, `USDC_MINT`, `PRACTICE_MINT` and `CHIT_PROGRAM_ID`. Use `ER_RPC_URL=https://devnet-as.magicblock.app`, the same value for the service's `TEE_RPC_URL`, and `TEE_LOGIN=0` for commit and reveal. Always supply the validator for this rehearsal. Omitting it during initialization permanently selects local mode.
5. Preview the following commands without `--send`. For a funded rehearsal, the first command needs the upgrade authority while upgrades are enabled. It sets the roles and tops up the delegated sponsor by 0.01 devnet SOL. The second command only initializes the reference account and is needed if the reporter is a different key.

   ```sh
   node scripts/deploy.mjs --keypair "$AUTHORITY_FILE" --reporter "$REPORTER" --attester "$ATTESTER" --send
   node scripts/deploy.mjs --keypair "$REPORTER_FILE" --ref-only --send
   ```

6. Install `chitd` as a systemd unit ([Install chitd on the VM](#install-chitd-on-the-vm)) and supply its environment outside the checkout. For this test add `CHIT_REPORT_ONLY=1` to that environment so that only the reporter and status server run. Verify that the USD slot's `lastLandedAt` advances on `GET /status`. Leave other schedulers off for this test so they cannot mask a failed action or compete with Hydra.
7. Run `node scripts/devnet-e2e.mjs --journey rehearsal --keypair "$PRACTICE_AUTHORITY_FILE" --send` (the default journey is the hosted table of step 12). The script checks devnet genesis, program configuration and authorities, funds three seats by default, waits for the VRF and delegation, tops up the circle if needed and drives a Hydra auction. It checks the winning seat and discount, looks for a failed payment against a frozen test wallet, thaws it in a cleanup block, sends two retries and checks the payment lands once. It verifies the vault and aggregate wallet balances and recovers receipt and fresh token account rents on success. Each run uses throwaway member keys. An interrupted run can strand test tokens or rent. Keep the printed circle address for recovery.
8. For private mode use a separate deployment and validator. Set `TEE_LOGIN=1` and `TEE_RPC_URL=https://devnet-tee.magicblock.app`. Repeat the rehearsal with `--journey rehearsal --sealing tee`. The first round checks a bidder and a fresh outsider through separate authenticated sessions. Both must read the public circle and receive a missing account for the sealed book. An RPC error fails the check. A standalone `scripts/spike-sealed.mjs --circle <address> --seat <index> --keypair <member-file> --send` submits a 7% bid in an open TEE practice circle. Keep commit and reveal as the default until the private deployment passes.
9. For ordinary operation unset `CHIT_REPORT_ONLY`, set `HOST_TABLES=1` and `BOT_KEYPAIR_FILES` to the two bots' key files, and restart the service. Fund the service key, the two bots and the faucet with `scripts/devnet-fund.mjs` ([below](#fund-the-service-key-bots-and-faucet)). The service key then creates one three-seat test-token table with 120-second rounds and keeps one open. The bots join a table only after a person holds a seat. The scheduler looks every 10 s, and every 2 s while someone sits at a table.
10. Publish the site Worker `longtail-chit` as [deploy/cloudflare/README.md](../deploy/cloudflare/README.md) describes: the `FaucetLedger` Durable Object and its migration are in `wrangler.json`, the secrets are set with `wrangler secret put`. Check `GET /v1/units` and `GET /v1/faucet`. `worker/wrangler.jsonc` is for local runs only and is not deployed.
11. `mobile/app.json` `extra` holds the public identifiers of this deployment: program, validator, both mints, the endpoints, the service key (`hostAddress`) and the faucet's address. `rollupLogin` is `false` for the ordinary rollup. Both Privy ids are empty, so connecting the wallet is the whole sign-in. `features.seekerCircles` and `features.push` are `false`. Push needs a Firebase project and the EAS file variable `GOOGLE_SERVICES_JSON`; neither exists yet. See [mobile build notes](../mobile/README.md) before creating an APK.
12. Run the journey a person takes, with a generated keypair in place of the phone wallet and the app's own transaction code:

    ```sh
    CHIT_PROGRAM_ID=88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx node scripts/devnet-e2e.mjs --send \
      --l1 https://rpc.magicblock.app/devnet --service https://api.ansht.in/chit --worker https://chit.ansht.in --out journey.json
    ```

    Without `--send` it prints the plan and touches no network. With it, a new wallet takes the faucet's test funds, joins the open table, bids in rounds 1 and 2 with a session key, is paid and returns its funds. It takes about seven minutes after the join and exits 1 if a check fails. It passed 31 of 31 checks on 14 Dec 2026 (the README has the transactions). Each run uses one faucet drip and one hosted table of the day's budget ([The host's daily budget](#the-hosts-daily-budget)). `--service-token-file <path>` counts the drip against the faucet's CI allowance instead of the member limits.

## Install chitd on the VM

The VM is x86_64, Ubuntu 24.04 (glibc 2.39) and also hosts unrelated production sites: these steps add one binary, one env file, three key files, one state directory, one systemd unit and one Caddy route, and change nothing else. Nothing is compiled there. The CI job `chitd-release` (`.github/workflows/ci.yml`) builds the binary on `ubuntu-24.04` with `CHIT_PROGRAM_ID` set to the devnet deployment and without `local-vrf`, and uploads the artifact `chitd-linux-x86_64`: `chitd`, `chitd.sha256` and the three files of `services/chitd/deploy`.

On the operator machine:

```sh
gh run download <run-id> -R <owner>/chit -n chitd-linux-x86_64 -D chitd-linux-x86_64
(cd chitd-linux-x86_64 && sha256sum -c chitd.sha256)
scp -r chitd-linux-x86_64 <vm>:
```

On the VM, as root, from that directory. The steps assume the `longtail` user and group exist (`id longtail`) and that nothing listens on 8805 (`ss -ltn | grep 8805` prints nothing); they do not create the account. `mkdir -p` leaves a directory that is already there as it is.

```sh
mkdir -p /opt/longtail /etc/longtail /var/lib/longtail
install -d -o root -g longtail -m 0750 /opt/longtail/chit /etc/longtail/chit
install -d -o longtail -g longtail -m 0750 /var/lib/longtail/chit
install -o root -g longtail -m 0750 chitd /opt/longtail/chit/chitd
install -o root -g longtail -m 0640 chit.env.example /etc/longtail/chit.env      # first install only: it overwrites
install -o longtail -g longtail -m 0600 <reporter.json> /etc/longtail/chit/reporter.json
install -o longtail -g longtail -m 0600 <bot1.json> /etc/longtail/chit/bot1.json
install -o longtail -g longtail -m 0600 <bot2.json> /etc/longtail/chit/bot2.json
install -o root -g root -m 0644 longtail-chitd.service /etc/systemd/system/longtail-chitd.service
systemctl daemon-reload && systemctl enable --now longtail-chitd
```

* The artifact does not keep the executable bit; `install -m 0750` sets it.
* `/etc/longtail/chit.env`: fill in `COINGECKO_API_KEY` before the unit starts (on a demo key also set `COINGECKO_PLAN=demo` and `POLL_SECONDS=270`); every other line of `chit.env.example` has a working devnet value. `WORKER_URL` and `WORKER_SERVICE_TOKEN` stay unset until push exists.
* The key files are the service key (`reporter.json`: it posts reference values, hosts the tables and pays for everything `chitd` sends on Solana) and the two practice bots, which pay their own fees. Each must be mode 0600: a key file that group or others can read is refused. The unit mounts `/etc/longtail/chit` read-only for the service.
* The unit runs `chitd` (no arguments) as `longtail` with `ProtectSystem=strict`, `ProtectHome=true`, `PrivateTmp=true`, `NoNewPrivileges=true`, `MemoryMax=512M` and `CPUQuota=50%` (half a core), and restarts it after 3 s. It is one process: there is no separate bot runner. The only place it may write is `STATE_DIR`, `/var/lib/longtail/chit`; both that directory and `/etc/longtail/chit` must exist before the unit starts. Its log is `journalctl -u longtail-chitd`.
* Check: `systemctl status longtail-chitd`, then `curl -fsS http://127.0.0.1:8805/status`. `/healthz` answers 503 once no reference post has landed for 240 s (twice `POST_WHEN_AGE_S`), counted from the service's start until the first one lands.
* Caddy: paste `Caddyfile.snippet` (`handle_path /chit/* { header Access-Control-Allow-Origin "*"; reverse_proxy 127.0.0.1:8805 }`) inside the existing `api.ansht.in` site block and change nothing else in the Caddyfile. Then `caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy` and `curl -fsS https://api.ansht.in/chit/status`.
* Upgrade: install the new binary over the old one and `systemctl restart longtail-chitd`; leave `/etc/longtail/chit.env` as it is. Remove: `systemctl disable --now longtail-chitd`, take the route out of the Caddyfile and reload Caddy.

### The host's daily budget

`HOST_DAILY_LAMPORTS` (60,000,000, which is 0.06 SOL) is what the service key may spend on Solana in one UTC day, on every transaction it pays for. `chitd` keeps the day's total, the tables created and the last finished tables in `STATE_DIR/host.json`, so a restart cannot spend the budget twice. A state file that is missing or unreadable counts as a budget already spent until the next UTC day. `GET /status` shows it under `host`: `spentToday`, `dailyBudget`, `createdToday`, `paused`, `table` (the open one) and `recent`.

A table is created only while all of these hold (`services/chitd/src/host.rs`, `host_moves`):

* no hosted table is open, and at most `HOST_MAX_RUNNING` (2) exist;
* fewer than `HOST_DAILY_CIRCLES` (20) were created today;
* `spentToday` plus 11,548,720 lamports (`TABLE_COST`, the room one table is given) is within the budget;
* the service key holds at least 0.12 SOL.

What one played table took on 14 Dec 2026 (`Ab8S1i9WWBYvVAZthjRd75YPyGnPMZ4QN5p8UKh5JHMX`, read back with `getTransaction`):

| Transaction of the service key | Lamports it took | Charged to the budget |
| --- | ---: | ---: |
| `create_circle`: rent 20,983,675, prefund 30,000,000, fee 5,000 | 50,988,675 | 895,880 |
| `start`: 500,000 to the VRF queue and the fee | 505,000 | 505,000 |
| `activate`: the fee and 3,222,480 left in two delegation accounts | 3,227,480 | 3,227,480 |
| one top-up of the circle in the rollup: 20,000,000 reached the circle, 3,000,000 stayed in accounts the transfer made, fee 5,000 | 23,005,000 | 23,005,000 |
| `pay`, three times | 15,000 | 15,000 |
| `close_circle`: returned 70,596,987, fee 5,000 | -70,591,987 | 5,000 |
| **One table** | **7,149,168** | **27,653,360** |

So at the default budget two tables can be played in one UTC day. After the second, `spentToday` is 55,306,720, a third table would need 11,548,720 of room, and `host.paused` turns true until 00:00 UTC. A paused host creates no table. What it sends for the tables that exist (`start`, `activate`, `pay`, `close_circle`) still goes out while it fits in what is left of the day's budget; a send that does not fit waits for the next UTC day.

The top-up is most of the charge and the table did not need it: it spent 57,088 lamports in the rollup, of a 30,000,000 prefund. `chitd` tops a running circle up when it holds less than `TOPUP_BELOW_SOL` (0.005 SOL) above its rent, and it works that rent out at 6,960 lamports a byte (`services/chitd/src/scheduler.rs:74`). Devnet answered 2,575 a byte on 14 Dec 2026, so a new table (45,779,600 lamports) looks 3,128,720 above its rent to the service when it is 30,000,000 above. The 20,000,000 comes back to the service key at `close_circle`, but the day's budget keeps the charge.

To host more tables in a day before that is fixed in the code, raise `HOST_DAILY_LAMPORTS` in `/etc/longtail/chit.env` and `systemctl restart longtail-chitd`. Each table then needs about 27.7 million lamports of budget and costs the key about 7.15 million.

## Fund the service key, bots and faucet

`scripts/devnet-fund.mjs` tops accounts up from the admin wallet, which must be the practice mint's authority. It brings each account up to its target and never past it, so it can be run again whenever a balance is low: one transaction an account, and none for an account already at its target.

| Account | SOL | Practice tokens |
| --- | --- | --- |
| service key (`--service`, `--service-sol`) | 0.45 | none |
| each bot (`--bots a,b`, `--bot-sol`) | 0.02 | 2,000 |
| faucet (`--faucet`, `--faucet-sol`) | 0.20 | 1,000,000 |

```sh
export L1_RPC_URL=https://rpc.magicblock.app/devnet PRACTICE_MINT=<practice mint>
node scripts/devnet-fund.mjs --service <pubkey> --bots <bot1>,<bot2> --faucet <pubkey>            # dry run: reads nothing
node scripts/devnet-fund.mjs --service <pubkey> --bots <bot1>,<bot2> --faucet <pubkey> --read     # the plan for the balances as they are
node scripts/devnet-fund.mjs --keypair "$ADMIN_FILE" --service <pubkey> --bots <bot1>,<bot2> --faucet <pubkey> --send
```

* The dry run reads nothing and takes every account as empty, so its total is the most a run can send: 0.69 SOL of transfers, three token accounts' rent and four fees. `--read` reads the balances and prints the plan for them; it signs and sends nothing and reads no key file.
* `--send` refuses before sending anything unless the cluster's genesis is devnet's, the mint is a six-decimal SPL Token mint whose mint authority is `--keypair`, every recipient is a different account, and the admin wallet holds what the whole run needs. A SOL target above 1 is refused.
* It prints the balances, then each transaction's signature, waits until every account is at its target and prints the total SOL spent: transfers, the rent of the token accounts it created and fees. A token account that is missing is created in the same transaction that mints into it.
* When to run it: the service key is under 0.2 SOL or a bot is under 0.005 SOL. The host creates no table while the service key holds under 0.12 SOL, and `chitd` sends no top-up that would leave it under 0.1 SOL. An open table holds 50,988,675 lamports of the key's until it closes (devnet rent on 14 Dec 2026).
* The dry run counts a token account's rent at 2,039,280 lamports. Devnet charged 754,475 on 14 Dec 2026; `--read` and `--send` ask the cluster.

## The faucet

`POST https://chit.ansht.in/v1/faucet` with `{ "wallet": "<address>" }` brings a wallet up to 0.005 devnet SOL (when it holds under 0.0034) and to 100 test tokens (when it holds under 60), in one transaction the faucet key signs and pays for. The code is `worker/src/faucet.ts`; the site Worker serves it.

The limits are counted in one SQLite-backed Durable Object, `FaucetLedger` (`worker/src/ledger.ts`, a single instance named `chit`). A drip is reserved there, in one transaction that checks every rule, before anything is sent. All counts are per UTC day:

| Rule | Limit |
| --- | --- |
| One wallet | 3 drips, and one request at a time |
| One client: an IPv4 address, or the /64 of an IPv6 address | 6 drips |
| Drips that take SOL from the faucet, all members together | `FAUCET_DAILY_MEMBERS`, 10 |
| Drips asked for with `Authorization: Bearer <SERVICE_TOKEN>` | `FAUCET_DAILY_CI`, 20. These skip the per-client rule |
| Requests from one client, before any of the above | 5 a minute (the rate-limit binding `FAUCET_LIMIT`) |

* A reservation is released only when the cluster refused the transaction. One whose fate is unknown stays counted and keeps its wallet waiting for 120 s.
* The faucet answers 503 "The faucet is empty." while its key holds under 0.01 SOL or under 100 test tokens, and 503 "The faucet is not open yet." until `FAUCET_KEYPAIR_JSON`, `HELIUS_RPC_URL` and the `FAUCET_LEDGER` binding all exist.
* It sends through `HELIUS_RPC_URL` and, when that node turns a request away or cannot be reached, through `https://rpc.magicblock.app/devnet`. Either must report devnet's genesis hash first.
* A new wallet costs the faucet 5,759,475 lamports: 5,000,000 sent, 754,475 for the wallet's token account and the 5,000 fee (14 Dec 2026). A member who presses **Return test funds** sends back all but the fees: the faucet was 15,000 lamports down after the journey of 14 Dec.
* Check it with `curl https://chit.ansht.in/v1/faucet`: `address`, `lamports`, `tokens`, `dripsToday` and `dailyCap`. The answer is cached for 15 s.
* Refill it with `scripts/devnet-fund.mjs --faucet <address>` (above). Change a cap in `deploy/cloudflare/wrangler.json` (`vars`) and publish the Worker again. Keep the `v1` migration: the counters live in the class it creates.

## Wallet recovery

1. Reconnect the original wallet. Select **Find circles on Solana** on the Circles tab. This looks up the wallet’s receipts and checks their owner and derived addresses. The RPC must support filtered `getProgramAccounts`. Remembered circles survive a failed lookup.
2. In **Settings**, refresh one-tap keys. Revoke unused keys and recover rent from expired ones. Signing out removes the device key locally. An on-chain grant stays active until revoked or expired.
3. Open the circle and select **Reconnect to rollup** if it shows only the last checkpoint. For commit and reveal, use the device that placed the bid. The app retains its reveal salt through a stale checkpoint read. A receipt lookup cannot recover a salt after device loss.
4. For a missed payment action, **Collect** pays only the amount already committed to Solana. A withdrawal still awaiting a commit is shown separately. Once the circle has closed and the wallet has collected all funds, use **Reclaim receipt rent**. The organiser can reclaim circle rent after payouts and required records have settled. This removes the circle history. If the organiser already closed the circle, other wallets can still recover outstanding receipt rent from the Circles tab.

## What to watch

| Signal | Where | Meaning |
| --- | --- | --- |
| `/healthz` is 503 | chitd | no reference post has landed for twice `POST_WHEN_AGE_S` (240 s by default): a price that holds still is posted every `POST_WHEN_AGE_S` |
| a slot's `stopped` is set | chitd `/status` | its source is stale, degraded or unreachable; the reason is the text |
| `coingeckoBudget.refused` rises | chitd `/status` | the month's call budget is spent |
| `scheduler.sent.tick` rises | chitd `/status` | the crank is late and the service is ticking for it |
| `scheduler.sent.pay` rises | chitd `/status` | post-commit actions are being dropped |
| `scheduler.lastError` | chitd `/status` | the last failed pass, without secrets |
| `scheduler.feePayers.<address>` | chitd `/status` | each delegated fee payer's rollup balance, what it can spend above its rent, its top-ups and the last one's time |
| `scheduler.sent.topUp` rises | chitd `/status` | circles or the sponsor ran under `TOPUP_BELOW_SOL` and were topped up from the reporter key |
| `lastError` says "fund it" | chitd `/status` | a payer needs a top-up and the reporter key would fall under its 0.1 SOL reserve: send SOL to the reporter |
| `host.table` is null | chitd `/status` | no table is open: the day's budget, the daily count, the balance floor or `HOST_MAX_RUNNING` is holding the host back ([The host's daily budget](#the-hosts-daily-budget)) |
| `host.paused` is true | chitd `/status` | no new table for now: the day's budget has no room for one, 20 tables were created today, the service key is under 0.12 SOL, or the state file could not be read. The journal's line "host: no new table for now" says which. The budget and the count clear at 00:00 UTC |
| `host.spentToday` against `host.dailyBudget` | chitd `/status` | lamports the service key spent on Solana today; about 27.7 million a played table |
| `lamports` under 10,000,000 or `tokens` under 100,000,000 | `GET https://chit.ansht.in/v1/faucet` | the faucet is empty and answers 503: refill it |
| `dripsToday` equals `dailyCap` | `GET https://chit.ansht.in/v1/faucet` | no more new wallets get SOL today; a wallet that already holds SOL can still be topped up with test tokens |

## When something stops

**The app or the website shows no open table.** Read `host` in `/status`. `paused: true` is the day's budget ([above](#the-hosts-daily-budget)), the day's count or a service key under 0.12 SOL; `journalctl -u longtail-chitd` has a line "host: no new table for now" that says which. For the budget, wait for 00:00 UTC or raise `HOST_DAILY_LAMPORTS`. For the balance, fund the key. When more than `HOST_MAX_RUNNING` (2) hosted tables exist, the next one is created after one closes: `chitd` closes a table `HOST_CLOSE_AFTER_S` (600 s) after it finished and every receipt was paid.

**The faucet refuses a wallet.** The sentence in its answer names the rule: the wallet's 3 a day, the network's 6 a day, the day's SOL, an empty faucet. See [The faucet](#the-faucet).

**Rounds do not open.** `tick` refuses with `StaleRef` when the unit's value is older than 300 s. Look at the slot in `/status`. If CoinGecko is down, nothing is lost: circles wait, and the round opens with the next fresh value. The crank's own `tick` (its quiet form, a second data byte of 1) does not refuse but does nothing, because Hydra parks a crank whose run fails 10 times in a row: it opens the round at its first run with a fresh value.

**A round does not settle.** `tick` is permissionless: send it yourself (`chit.tick` in the client). If it fails with a commit error (`InsufficientFundsForRent`), the circle is out of lamports in the rollup: chitd tops it up on its next pass when the reporter key has SOL; by hand, send `topUp(payer, circle, lamports)` from rollup-kit-web on mainnet. The crank's own `tick` does not settle while the circle holds less than its rent and `COMMIT_RESERVE` (0.001 SOL): it waits, changing nothing, and settles at its first run after the top-up (a failing run would get the crank parked for good).

**A circle that can never go on.** Once its next step is a whole period late, and at least a day, anyone's `finish` unwinds it (chitd sends it every pass, after `seal` when the rollup lost the circle's book, which `finish` needs): what winners still hold back, the pot and its remainder go to the seats that have not won, in proportion to what each paid in, everything else back to whoever put it in, and the circle returns to mainnet, where `pay` pays each receipt and `record` counts the rounds but no finished circle. See "A circle that can never go on" in [architecture.md](architecture.md).

**`AddressTaken` (0x6B0A).** Someone funded on Solana the address an account was to be made at, at that nonce (seen in a failed transaction, say). Nothing was made; send again with a fresh nonce: the scripts do (`withFreshNonce`), chitd does on its next pass, the app on the next press.

**A withdrawal was requested and nothing arrived.** Usually its action could not run. On a local rollup (11 Dec 2026) an action that failed, the member's token account being frozen, did not hold up the commit: MagicBlock's committor sent the commit again without the action ("Patched intent ... User supplied actions are ill-formed" in the rollup's log), the withdrawal was on mainnet 0.6 s after the request, nothing was paid, and nothing retried the action. The amount stays owed. `pay` is idempotent and anyone can send it; chitd sends it on its next pass, and the same one again at most every 10 minutes, since a failing pay still costs its sender the 5,000 lamport fee. If the commit itself has not landed, mainnet does not know the withdrawal yet and `pay` sends nothing: wait for the commit.

**`pay` keeps failing for one member.** It pays only into the wallet's own associated token account, which existed when the member joined. If the member closed it since, they open it again (any wallet does this when it receives the token) and `pay` goes through. If the token's issuer froze it (USDC's issuer can), every `pay` is refused with the token program's AccountFrozen until it is thawed; then one `pay` sends everything owed (seen on a local rollup).

**The rollup restarted.** If it kept no ephemeral accounts (not yet observed either way), `Ref`, `Live`, the book of bids, its permission and any crank are gone, and until `seal` runs again every bid and `tick` is refused. chitd looks every 30 s and, when the sponsor names no `Ref` the rollup holds, sends `init_ref` itself at a fresh nonce (the old one is public, and the sponsor keeps the new one); it also sends `seal` (which makes `Live`, an empty book for the open round and, in a `Tee` circle, the permission again, all at a fresh nonce, and forgets the old crank) and `schedule`. A round that was open opens again and its window restarts; seats that had paid stay paid. Bids placed before the restart are lost, never published anywhere, and must be placed again. If the rollup also lost the circle's state since its last commit, the circle is back at that commit.

**The reporter key is compromised.** `set_config` with a new reporter. A reporter can only post reference values inside the move cap (10% at most per post), so the damage in one round is a contribution that is off by that much.

**The attester key is compromised.** `set_config` with a new attester. A false attestation lets a wallet without a Genesis Token join; it cannot move funds.

**Stop everything.** `set_config` with pause bits: 1 stops new circles and joins, 2 deposits and guarantees, 4 payouts. Rounds already running in the rollup are not paused: members' money in a running circle is only reachable through the circle's own rules.

## A circle from the outside

`pnpm e2e:dry` prints the transactions of a whole circle. The same client calls work from a script against a live circle: `readCircle` in `mobile/core/chain.ts` returns both the rollup's and mainnet's copy, and `ledger` in `programs/chit/src/round.rs` is the identity to check them with.

## Checks before a release

| What | Command |
| --- | --- |
| No private material in the tree | `bash scripts/secret-scan.sh` |
| No key in the app's bundles | `(cd mobile && pnpm export:android)` then `bash scripts/bundle-scan.sh mobile/dist/android`; for the website, the export in [deploy/cloudflare/README.md](../deploy/cloudflare/README.md), which scans it |
| The devnet journey still passes | the `devnet-e2e.mjs --send` command of step 12 above, then `node scripts/verify-journey.mjs` on the emulator's `journey.json` |
| CoinGecko still answers in the shapes the code reads | `set -a; . <env file with the key>; set +a; cargo test -p chitd live -- --ignored` and `CG_LIVE=1 pnpm --filter chit-worker test live` |
| The real delegation program is exercised | `REQUIRE_REAL_DLP=1 cargo test -p chit --features runtime-tests` |
