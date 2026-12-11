# Runbook

Nothing here has been done on devnet yet: there is no deployment. These are the steps the code is written for, in the order they would be taken, and what to look at when something stops. The section "Before devnet: a local rollup" is the rehearsal that can be run on one machine.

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

## First deployment (devnet)

1. **Keys.** Generate a program keypair, a reporter keypair (it also pays for the scheduler's transactions) and an attester keypair. Fund the reporter and the attester. Back them up; none goes in a repository.
2. **Mints.** Devnet USDC, and a practice mint you create (6 decimals). Bots and testers hold the practice mint.
3. **Build and deploy.** `node scripts/deploy.mjs` prints the commands. Build the program, `chitd` and the app with the same `CHIT_PROGRAM_ID`.
4. **Initialise.** `node scripts/deploy.mjs --send ...` sends `init_config`, signed with `--keypair` by the program's upgrade authority (the program refuses any other signer, and everyone once upgrades are disabled, so initialise before making the program immutable), the sponsor's first top-up in the rollup (`--sponsor-topup`, 0.01 SOL by default) and `init_ref`. `--validator` picks rollup mode; without it the program is in local mode for good, since the validator cannot be changed afterwards. A delegated account holding only its rent cannot pay for anything in the rollup (seen on a local rollup), so every delegated payer gets lamports there before it is used: the sponsor here, each circle from `chitd` once it is active.
5. **Spike.** Run `scripts/devnet-e2e.mjs --send` in commit and reveal mode against `devnet-as.magicblock.app` first. Then deploy a second copy against the private rollup and run `scripts/spike-sealed.mjs`. Only if its checks pass are `Tee` circles offered.
6. **chitd.** Install `services/chitd/deploy/chitd.service`, write `/etc/chit/chitd.env` with the names in `.env.example`, start it, and watch `GET /status`: each slot's `lastLandedAt` should move within `POST_WHEN_AGE_S`.
7. **Worker.** Create the KV namespace, put its id and the program id in `worker/wrangler.jsonc`, set the secrets with `wrangler secret put`, deploy. Check `GET /v1/units`.
8. **App.** Fill `extra` in `mobile/app.json` per EAS profile (program id, validator, endpoints, mints, Privy ids), add `google-services.json` as an EAS file secret, `eas build --profile preview --platform android`, install the APK on a Seeker.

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

## When something stops

**Rounds do not open.** `tick` refuses with `StaleRef` when the unit's value is older than 300 s. Look at the slot in `/status`. If CoinGecko is down, nothing is lost: circles wait, and the round opens with the next fresh value. The crank's own `tick` (its quiet form, a second data byte of 1) does not refuse but does nothing, because Hydra parks a crank whose run fails 10 times in a row: it opens the round at its first run with a fresh value.

**A round does not settle.** `tick` is permissionless: send it yourself (`chit.tick` in the client). If it fails with a commit error (`InsufficientFundsForRent`), the circle is out of lamports in the rollup: chitd tops it up on its next pass when the reporter key has SOL; by hand, send `topUp(payer, circle, lamports)` from rollup-kit-web on mainnet. The crank's own `tick` does not settle while the circle holds less than its rent and `COMMIT_RESERVE` (0.001 SOL): it waits, changing nothing, and settles at its first run after the top-up (a failing run would get the crank parked for good).

**A circle that can never go on.** Once its next step is a whole period late, and at least a day, anyone's `finish` unwinds it (chitd sends it every pass, after `seal` when the rollup lost the circle's book, which `finish` needs): what winners still hold back, the pot and its remainder go to the seats that have not won, in proportion to what each paid in, everything else back to whoever put it in, and the circle returns to mainnet, where `pay` pays each receipt and `record` counts the rounds but no finished circle. See "A circle that can never go on" in [architecture.md](architecture.md).

**`AddressTaken` (0x6B0A).** Someone funded on Solana the address an account was to be made at, at that nonce (seen in a failed transaction, say). Nothing was made; send again with a fresh nonce: the scripts do (`withFreshNonce`), chitd does on its next pass, the app on the next press.

**A withdrawal was requested and nothing arrived.** Usually its action could not run. On a local rollup (11 Dec 2026) an action that failed, the member's token account being frozen, did not hold up the commit: MagicBlock's committor sent the commit again without the action ("Patched intent ... User supplied actions are ill-formed" in the rollup's log), the withdrawal was on mainnet 0.6 s after the request, nothing was paid, and nothing retried the action. The amount stays owed. `pay` is idempotent and anyone can send it; chitd sends it on its next pass, and the same one again at most every 10 minutes, since a failing pay still costs its sender the 5,000 lamport fee. If the commit itself has not landed, mainnet does not know the withdrawal yet and `pay` sends nothing: wait for the commit.

**`pay` keeps failing for one member.** It pays only into the wallet's own associated token account, which existed when the member joined. If the member closed it since, they open it again (any wallet does this when it receives the token) and `pay` goes through. If the token's issuer froze it (USDC's issuer can), every `pay` is refused with the token program's AccountFrozen until it is thawed; then one `pay` sends everything owed (seen on a local rollup).

**The rollup restarted.** If it kept no ephemeral accounts (not yet observed either way), `Ref`, `Live`, the book of bids, its permission and any crank are gone, and until `seal` runs again every bid and `tick` is refused. Send `init_ref` (at a fresh nonce: the old one is public, and the sponsor keeps the new one; restart chitd so it reads it); chitd sends `seal` (which makes `Live`, an empty book for the open round and, in a `Tee` circle, the permission again, all at a fresh nonce, and forgets the old crank) and `schedule`. A round that was open opens again and its window restarts; seats that had paid stay paid. Bids placed before the restart are lost, never published anywhere, and must be placed again. If the rollup also lost the circle's state since its last commit, the circle is back at that commit.

**The reporter key is compromised.** `set_config` with a new reporter. A reporter can only post reference values inside the move cap (10% at most per post), so the damage in one round is a contribution that is off by that much.

**The attester key is compromised.** `set_config` with a new attester. A false attestation lets a wallet without a Genesis Token join; it cannot move funds.

**Stop everything.** `set_config` with pause bits: 1 stops new circles and joins, 2 deposits and guarantees, 4 payouts. Rounds already running in the rollup are not paused: members' money in a running circle is only reachable through the circle's own rules.

## A circle from the outside

`pnpm e2e:dry` prints the transactions of a whole circle. The same client calls work from a script against a live circle: `readCircle` in `mobile/core/chain.ts` returns both the rollup's and mainnet's copy, and `ledger` in `programs/chit/src/round.rs` is the identity to check them with.

## Checks before a release

| What | Command |
| --- | --- |
| No private material in the tree | `bash scripts/secret-scan.sh` |
| No key in the app's bundles | `(cd mobile && pnpm export:android)` then `bash scripts/bundle-scan.sh mobile/dist/android` |
| CoinGecko still answers in the shapes the code reads | `set -a; . <env file with the key>; set +a; cargo test -p chitd live -- --ignored` and `CG_LIVE=1 pnpm --filter chit-worker test live` |
| The real delegation program is exercised | `REQUIRE_REAL_DLP=1 cargo test -p chit --features runtime-tests` |
