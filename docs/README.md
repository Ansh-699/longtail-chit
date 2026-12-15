# Chit docs

Chit is a savings circle on a phone. Members pay in each round. The round's pot goes to the member who bids the largest discount, and the other members share that discount. Bids are sealed by commit and reveal inside a MagicBlock ephemeral rollup, and each seat wins once. The contribution is set in a unit such as US dollars or rupees, and a CoinGecko price turns it into tokens when a round opens.

Everything runs on Solana devnet with test tokens that have no value. Nothing is deployed to Solana mainnet. In these docs "Solana" means the base layer, as opposed to the rollup.

| What | Where |
| --- | --- |
| Website, read-only, no wallet | [chit.ansht.in](https://chit.ansht.in) |
| These docs on the website | `/docs`, built from this file by `scripts/docs-site.py` |
| Android app, devnet build | [`chit-devnet-arm64.apk`](https://github.com/Ansh-699/longtail-chit/releases), package `in.ansht.chit.devnet` |
| Source | [github.com/Ansh-699/longtail-chit](https://github.com/Ansh-699/longtail-chit) |
| Program on Solana devnet | [`88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx`](https://explorer.solana.com/address/88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx?cluster=devnet) |
| Service status | [`api.ansht.in/chit/status`](https://api.ansht.in/chit/status) and [`/healthz`](https://api.ansht.in/chit/healthz) |
| Unit prices the planner shows | [`chit.ansht.in/v1/units`](https://chit.ansht.in/v1/units) |
| Devnet faucet | `POST https://chit.ansht.in/v1/faucet`, balances at [`GET /v1/faucet`](https://chit.ansht.in/v1/faucet) |

What is deployed now, with checksums and dates, is kept in one place: the [Deployed state](../README.md#deployed-state) block of the README.

## Contents

* [System overview](#system-overview)
* [The end-to-end flow](#the-end-to-end-flow)
* [On chain](#on-chain)
* [CoinGecko usage](#coingecko-usage)
* [Off-chain services](#off-chain-services)
* [Guards and failure modes](#guards-and-failure-modes)
* [Deployment topology](#deployment-topology)
* [Configuration](#configuration)
* [Run it locally, tests and CI](#run-it-locally-tests-and-ci)
* [Limits](#limits)
* [Deeper docs](#deeper-docs)

## System overview

A person uses the Android app. The phone wallet signs on Solana through Mobile Wallet Adapter; a session key kept on the phone signs every rollup transaction. The website is the same app built for the browser, read-only. One Cloudflare Worker serves the website, the unit prices and the faucet. One service, `chitd`, runs on a VM: it posts CoinGecko values into the rollup, runs the scheduler, hosts one open table at a time and plays the two bots.

```mermaid
flowchart TB
  subgraph people["People"]
    app["Chit app on Android"]
    wallet["Phone wallet, signs on Solana"]
    key["Session key, signs in the rollup"]
    browser["Browser, read-only website"]
  end
  subgraph offchain["Off chain"]
    worker["Cloudflare Worker: pages, /v1/units, /v1/faucet"]
    chitd["chitd on a VM: reporter, scheduler, host, bots"]
  end
  cg["CoinGecko API, /simple/price"]
  subgraph er["MagicBlock rollup, with VRF, Hydra crank, committor"]
    circle["Circle, delegated"]
    eph["Book of bids, Ref, Live"]
  end
  sol["Solana devnet: Chit program, vaults, Config, Receipt, Record, Session"]
  app -->|"prices, faucet, open table"| offchain
  browser -->|"pages, status"| offchain
  worker -->|"on a cache miss"| cg
  chitd -->|"every 60 s"| cg
  key -->|"pay, bid, reveal, withdraw"| circle
  wallet -->|"join, return test funds"| sol
  worker -->|"faucet transfer"| sol
  chitd -->|"post_ref, seal, credit, finish"| eph
  chitd -->|"create, start, activate, pay, close"| sol
  circle <-->|"delegate, commit"| sol
```

| Layer | What lives there | Why |
| --- | --- | --- |
| Solana devnet | the tokens (one vault per circle and mint), `Config`, `Record`, `Receipt`, `Session` | custody and anything permanent |
| Rollup, delegated | `Circle` | a round is many small writes: pay, bid, tick. They cost nothing there and need no wallet prompt |
| Rollup, ephemeral | the book of bids, `Ref`, `Live` | bids and CoinGecko reference values, which must never be committed: the Magic program refuses to commit an ephemeral account |

The rollup holds a ledger, never tokens. Solana pays only what a commit says, so a rollup that lost state can at worst delay a payment, not double it ([architecture.md](architecture.md#layers)).

## The end-to-end flow

### The main user journey

One person and two bots sit at a hosted table: three seats, three rounds of 120 seconds, bids sealed by commit and reveal. It takes about seven minutes from the join to the last payout. On 14 Dec 2026 this ran end to end on devnet from a script that uses the app's own transaction code (31 of 31 checks), and the Android build ran it on an emulator with Solana Mobile's Fake Wallet (48 of 48 checks). The README's [journey table](../README.md#the-journey-on-devnet-14-dec-2026) links every transaction.

```mermaid
sequenceDiagram
  autonumber
  actor M as Member
  participant A as Chit app
  participant W as Phone wallet
  participant F as Worker faucet
  participant S as chitd
  participant L as Solana devnet
  participant R as MagicBlock rollup
  M->>A: Connect wallet
  A->>W: authorize, Mobile Wallet Adapter
  M->>A: Get devnet test funds
  A->>F: POST /v1/faucet
  F->>L: 0.005 SOL, top-up to 100 test tokens
  A->>S: GET /status for the open table
  M->>A: Join the open table
  A->>W: signAndSendTransactions
  W->>L: join, deposit, open_session
  S->>L: bots join, start asks the VRF
  S->>L: activate delegates the circle
  S->>R: seal, credit, schedule
  loop Each of three rounds
    R->>R: tick opens and prices the round
    A->>R: place_bid, a hash, session key
    A->>R: reveal_bid, last quarter
    R->>L: tick settles, commits the circle
  end
  S->>R: finish, commit and undelegate
  S->>L: pay each seat from the vault
  M->>A: Return test funds
  A->>W: signAndSendTransactions
  W->>L: close accounts, send all to the faucet
```

A seat that has won does not bid again. The bid stays a hash until the last 30 seconds of the two-minute round, when the app reveals it while the circle's screen is open. Rollup transactions signed by the session key had a fee of 0 on devnet.

### The price path

A circle's contribution is fixed in a unit, not in tokens. CoinGecko says what that unit is worth in USDC, the service posts it into the rollup, and the program uses it when a round opens. The planner reads the same five values from the Worker.

```mermaid
sequenceDiagram
  autonumber
  participant CG as CoinGecko API
  participant S as chitd on the VM
  participant R as Rollup, Ref and Live
  participant P as Chit program
  participant L as Solana devnet
  participant W as Worker /v1/units
  participant A as App planner
  loop Every 60 seconds
    S->>CG: GET /simple/price, 3 ids in usd, inr, ngn
    CG-->>S: prices, last_updated_at
    S->>S: five values in USDC per unit
    S->>R: post_ref on a 0.1% move or at 120 s
  end
  Note over R,P: the program refuses a post past the move cap
  R->>P: tick at the round's opening
  alt Ref no older than 300 s
    P->>R: due from the value, kept in Live
  else older than 300 s
    P-->>R: StaleRef, the circle waits
  end
  P->>L: commit token amounts, never a price
  A->>W: GET /v1/units every 120 s
  alt copy under 120 s old
    W-->>A: five units, attribution
  else no fresh copy
    W->>CG: GET /simple/price
    W-->>A: five units, or 503 when 300 s old
  end
```

## On chain

### Program and addresses

| What | Address |
| --- | --- |
| Program (Pinocchio, `no_std`, on rollup-kit) | `88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx` |
| `Config` | `CQqPdEBaSz4Ap85MjcqYBdyL8hRVCk3vKdmhZYX46mJE` |
| Test-token mint | `5sYiBVVjatb6gm8MukVScD91yQPWVRwo4Tjp2rSJCWwa` |
| Devnet USDC mint the app knows | `6oa9oD8TrwzgnP5aHBphvMMUhpEYN3DRLkkbZNsdRQPW` |
| Rollup | `https://devnet-as.magicblock.app`, validator `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57` |
| Service key: reporter and organiser of every hosted table | `Gch4is93GQ1RDPSFdRuVPPbXHjYcjXEipVdJd98Ch7by` |
| Faucet key | `7gRWhPhHRPSJkThVGtxGcvgvV4UQ9aWVuy6GMPgYL7zU` |
| VRF queue `start` accepts | MagicBlock's default queue only, `Cuj97gg…` |

The app reads these from `mobile/app.json` (`extra`), and the runbook lists them in [The devnet deployment](runbook.md#the-devnet-deployment-14-dec-2026).

### Accounts

| Account | Seeds | Bytes | Layer |
| --- | --- | ---: | --- |
| `Config` | `"config"` | 272 | Solana |
| `Sponsor` | `"sponsor"` | 24 | delegated at `init_config`; pays the rent of `Ref` and keeps `ref_nonce` |
| `Record` | `"record", wallet` | 96 | Solana |
| `Receipt` | `"receipt", circle, wallet` | 112 | Solana |
| `Session` (rollup-kit) | `"session", owner, key` | 104 | Solana |
| vault | `"vault", circle, mint` | 165 | Solana, an SPL token account that is its own authority |
| `Circle` | `"circle", organiser, id u64 LE` | 6,000 | delegated at `activate` |
| `Book` | `"book", circle` | 1,600 | Solana, never delegated: the bids in local mode |
| `Book` (the bids) | `"bids", circle, seal_nonce` | 1,600 | ephemeral, made by `seal` |
| `Ref` | `"ref", ref_nonce` | 1,040 | ephemeral, made by `init_ref` |
| `Live` | `"live", circle, seal_nonce` | 64 | ephemeral, made by `seal` |
| the crank (Hydra's) | `"crank", circle, CRANK_SEED` ending with `crank_nonce` | 422 | ephemeral, made by `schedule` |

`Ref` has 16 slots; five are in use (USDC per US dollar, rupee, naira, gram of gold and bitcoin), at 12 decimals. Accounts the rollup makes sit at a nonce their sender picks at random, so nobody can block one by funding its address first ([architecture.md](architecture.md#addresses-nobody-can-block)).

### Instructions

One program, 29 instructions. Errors are `0x7000..0x7018`.

| Op | Name | Layer | Signer | What it does |
| ---: | --- | --- | --- | --- |
| 0, 1 | `init_config`, `set_config` | Solana | admin | roles, mints, pause bits |
| 2 | `attest` | Solana | attester | writes a wallet's Genesis Token into its `Record` |
| 3 | `create_circle` | Solana | organiser | `Circle`, `Book`, vaults; terms validated |
| 4 | `join` | Solana | wallet | first free seat, stake into the vault, `Receipt` |
| 5 | `guarantee` | Solana | guarantor | stands behind one seat while the circle forms |
| 6 | `leave` | Solana | wallet | while forming: refund everything, free the seat |
| 7 | `start` | Solana | anyone | asks the VRF for the draw, default queue only |
| 8 | `on_draw` | Solana | VRF identity | shuffles the occupied seats |
| 9 | `activate` | Solana | anyone | round 1 may open; delegates `Circle` |
| 10 | `deposit` | Solana | wallet | tokens into the vault |
| 11, 12 | `open_session`, `close_session` | Solana | wallet | session key with the bits pay, bid, withdraw |
| 13, 14 | `init_ref`, `post_ref` | rollup | reporter | create `Ref`, then write it under the move cap |
| 15 | `seal` | rollup | anyone | creates `Live` and the book of bids at a nonce |
| 16 | `credit` | rollup | anyone | credits deposits to a seat's balance |
| 17 | `pay_due` | rollup | member or session | pays this round by hand |
| 18 | `place_bid` | rollup | member or session | a discount or its commitment |
| 19 | `reveal_bid` | rollup | member or session | commit and reveal: last quarter of the window |
| 20 | `tick` | rollup | none | opens the round when due, settles it, commits after settling |
| 21 | `request_withdrawal` | rollup | member or session | balance into `withdrawn`; the commit's action calls `pay` |
| 22 | `finish` | rollup | anyone | after the last round, or a stalled circle: commit and undelegate |
| 23 | `pay` | Solana | anyone | pays what the committed circle owes a receipt, to the wallet's own token account |
| 24 | `record` | Solana | anyone | folds a closed circle's seat into its wallet's `Record` |
| 25, 26 | `close_circle`, `cancel` | Solana | organiser, anyone | return rent; a circle that never filled refunds every receipt |
| 27 | `schedule` | rollup | anyone | the Hydra crank that calls `tick` |
| 28 | `close_receipt` | Solana | wallet | returns a receipt's rent once nothing can be owed on it |

The full table, with every check, is in [architecture.md](architecture.md#instructions).

### A circle's states

`Circle.status` is one of forming, drawn, active, closed and cancelled. While a circle is active its `phase` moves between settled, open and done.

```mermaid
stateDiagram-v2
  [*] --> Forming: create_circle
  Forming --> Forming: join, leave, guarantee, deposit
  Forming --> Cancelled: cancel, never filled
  Forming --> Drawn: start, then on_draw from the VRF
  Drawn --> Active: activate delegates the circle
  state Active {
    [*] --> Settled
    Settled --> Open: tick, Ref no older than 300 s
    Open --> Settled: tick settles and commits
    Settled --> Done: last round settled
  }
  Active --> Closed: finish commits and undelegates
  Active --> Closed: finish unwinds a stalled circle
  Closed --> [*]: pay, record, close_circle
  Cancelled --> [*]: close_circle
```

**The money invariant.** Per token, after every instruction: balances + held payouts + stakes + guarantees + pot + remainder = credited deposits - withdrawals. `tests/runtime_property.rs` walks random histories and checks it after every step.

## CoinGecko usage

| Caller | Endpoint | Cadence | What it decides |
| --- | --- | --- | --- |
| `chitd` on the VM, through rollup-kit's feed-kit | `GET https://pro-api.coingecko.com/api/v3/simple/price?ids=usd-coin,bitcoin,pax-gold&vs_currencies=usd,inr,ngn&include_24hr_vol=true&include_last_updated_at=true` | every 60 s (`POLL_SECONDS`), 43,200 calls a month | five reference values posted into `Ref`; the program prices each round's contribution from them and the join's deposit is worked out from the same value |
| Site Worker, `GET /v1/units` | `GET https://pro-api.coingecko.com/api/v3/simple/price?ids=usd-coin,bitcoin,pax-gold&vs_currencies=usd,inr,ngn&include_last_updated_at=true` | when the Cloudflare location holds no fresh copy; a copy lives at most 120 s | the planner's and the tutorial's live rates and the planner's budget check; the join screen's estimate when it cannot read the rollup |
| `chitd`, only with `ALT_MINT` and `ALT_POOL` set | `onchain/networks/solana/pools/multi/{pool}?include_composition=true` and `onchain/networks/solana/tokens/{mint}/info` | the poll, and hourly for token info | the price of a second token and its refusal. Not set on the VM: no `/onchain` call is made today |

* **Five values.** USDC per US dollar, per rupee, per naira, per gram of gold (PAX Gold divided by 31.1034768 grams a troy ounce) and per bitcoin (`services/chitd/src/reporter.rs`).
* **What moves on devnet today.** The one hosted table is in US dollars and pays in test tokens, so the price changed its contribution by about 0.02% on 14 Dec 2026. The rupee, naira, gold and bitcoin values are kept fresh in the rollup but no hosted table uses them; in the app they appear in the planner and the tutorial.
* **Attribution.** "Data by CoinGecko API", linked to https://www.coingecko.com/en/api, on every app screen that shows a price or an amount worked out from one. "On-chain data provided by GeckoTerminal", linked to https://www.geckoterminal.com, wherever `/onchain` data would be shown. The Worker's responses and `/status` carry the credits as `{ text, url }`, and `mobile/core/test/attribution.test.ts` fails when a screen shows a price without the credit.
* **Cache terms.** CoinGecko's terms allow a cache of at most 24 hours. No price is kept past that anywhere:

| Where | How long |
| --- | --- |
| `chitd`'s memory | until the next poll, 60 s later. A source older than 900 s is dropped |
| `Ref` in the rollup | until the next post overwrites it, at most 120 s while the source is fresh. It can never reach Solana |
| `Live` in the rollup | until the round settles: 120 s at a hosted table |
| Cloudflare's cache in front of `/v1/units` | at most 120 s, and never past 300 s after the source's time |
| The app's memory | asks again every 120 s, hides the conversions once a quote is 300 s old; no price is written to the phone's storage |
| Solana | no price, but for good the token amounts each round moved, which were worked out from one |

On devnet those amounts are test tokens. With real money the same thing needs a second source for the unit prices or an agreement with CoinGecko; that is not solved here ([README](../README.md#how-coingecko-api-is-used)).

## Off-chain services

| Service | Where it runs | What it does | Status routes |
| --- | --- | --- | --- |
| `chitd` (Rust, `services/chitd`) | systemd unit `longtail-chitd` on the VM, `127.0.0.1:8805`, published by Caddy as `https://api.ansht.in/chit/` | the reporter posts CoinGecko values; the scheduler sends `start`, `activate`, `seal`, `credit`, `schedule`, a late `tick`, `finish`, `pay`, top-ups; the host keeps one three-seat test-token table open; two bots take the other seats; a daily lamport budget | `GET /status` (slots, scheduler, `host`, `bots`, call budget, attribution) and `GET /healthz` (503 once no post has landed for 240 s) |
| Site Worker `longtail-chit` | Cloudflare, `https://chit.ansht.in` | the read-only website (`/`, `/circle/<address>`, `/record`, `/tutorial`, `/docs`); `GET /v1/units`; the faucet with its `FaucetLedger` Durable Object | `GET /v1/units`, `GET /v1/faucet` (address, balances, `dripsToday`, `dailyCap`) |
| Worker route library (`worker/`) | not deployed on its own | the routes the site Worker imports. Attestation, push and token routes stay under test and are not served | none |
| MagicBlock | MagicBlock's devnet | the rollup, the VRF oracle (`on_draw` on Solana), the Hydra crank (`tick` in the rollup), the committor | none |

`chitd` decides in pure functions (`scheduler.rs` `decide`, `host.rs` `host_moves`) and the loops around them only read and send. It looks every 10 s, and every 2 s while someone sits at a table. It pays for what it sends on Solana inside `HOST_DAILY_LAMPORTS`, kept in `STATE_DIR/host.json` so a restart cannot spend the budget twice.

The website reads `chitd`'s `/status`, `https://rpc.magicblock.app/devnet` (and `https://api.devnet.solana.com` when that cannot answer) and the rollup directly from the browser. Its Content-Security-Policy allows those four origins and nothing else, and it offers no wallet.

## Guards and failure modes

```mermaid
flowchart TD
  cg{"CoinGecko answers?"}
  cg -->|yes| post["chitd posts to Ref on a 0.1 percent move or every 120 s"]
  cg -->|no| stop["the slot stops, nothing is restamped"]
  post --> cap{"inside the move cap?"}
  cap -->|no| refuse["the program refuses the post"]
  cap -->|yes| fresh{"Ref no older than 300 s at the opening?"}
  stop --> fresh
  stop --> health["/healthz answers 503 after 240 s without a post"]
  fresh -->|no| wait["StaleRef: no round opens, the circle waits"]
  wait -->|"next fresh value"| fresh
  fresh -->|yes| open["tick opens the round and prices it"]
  open --> lamports{"circle holds its rent and the commit reserve?"}
  lamports -->|no| topup["the crank waits, chitd tops the circle up"]
  topup --> lamports
  lamports -->|yes| settle["tick settles and commits to Solana"]
  settle --> action{"pay action landed?"}
  action -->|no| retry["the amount stays owed: anyone can send pay, chitd retries every 10 min"]
  action -->|yes| paid["paid into the member's own token account"]
```

| What fails | What happens |
| --- | --- |
| CoinGecko is unreachable | the reporter stops the slot instead of restamping old data; `/status` shows the slot's `stopped` reason; rounds wait for a fresh value. Nothing is lost |
| A post jumps too far | the program refuses a post that moves more than 0.5% plus 0.1% a second, never more than 10%, is too uncertain or is not newer than the last |
| `Ref` is older than 300 s | `tick` refuses with `StaleRef`; the crank's own `tick` does nothing, so Hydra does not park it |
| `chitd` is down | no reference value is posted, so after 300 s rounds wait as above; no new table is created and no top-ups are sent; the website says the service is not responding |
| A circle runs out of lamports in the rollup | the crank's `tick` waits, changing nothing, until `chitd` tops it up |
| A `pay` action is dropped | the commit still lands and the amount stays owed; `pay` is idempotent and `chitd` sends it again at most every 10 minutes |
| A circle can never go on | once its next step is a whole period late, and at least a day, anyone's `finish` unwinds it and returns everything to whoever put it in |
| The day's lamport budget is spent | `host.paused` is true and no new table opens until 00:00 UTC; tables already running are still served while the budget allows |
| The Worker's source is missing, ahead or old | `/v1/units` answers 503; the planner hides the conversions and offers Retry rates |
| The faucet is empty or its secrets are unset | `/v1/faucet` answers 503 "The faucet is empty." or "The faucet is not open yet." |
| The rollup restarts and drops ephemeral accounts | `chitd` makes `Ref` again at a fresh nonce, `seal` makes `Live` and the book again; an open round's bids are lost, never published |

What to watch, signal by signal, is in [runbook.md](runbook.md#what-to-watch), and what to do in [When something stops](runbook.md#when-something-stops).

## Deployment topology

```mermaid
flowchart LR
  user["Browser or Android app"]
  subgraph cloudflare["Cloudflare, custom domain chit.ansht.in"]
    worker["Worker longtail-chit, worker.mjs and site.mjs"]
    assets["ASSETS: the web export and /docs"]
    units["/v1/units, cached up to 120 s"]
    faucet["/v1/faucet: FaucetLedger Durable Object, 5 requests a minute"]
  end
  subgraph vm["VM, Ubuntu 24.04"]
    caddy["Caddy: api.ansht.in, /chit/*"]
    unit["systemd longtail-chitd on 127.0.0.1:8805, state in host.json"]
  end
  ci["GitHub Actions ci.yml: chitd-release"]
  cg["CoinGecko Pro API"]
  rpc["Devnet RPC: HELIUS_RPC_URL, then rpc.magicblock.app/devnet"]
  user -->|"chit.ansht.in"| worker
  user -->|"api.ansht.in/chit"| caddy
  worker --> assets
  worker --> units
  worker --> faucet
  faucet --> rpc
  units -->|"simple/price"| cg
  caddy --> unit
  unit -->|"simple/price"| cg
  ci -->|"artifact chitd-linux-x86_64"| unit
```

* **Worker.** `deploy/cloudflare/wrangler.json`: the `ASSETS` binding with `run_worker_first`, the custom domain `chit.ansht.in`, the `FAUCET_LEDGER` Durable Object and its `v1` migration, the `FAUCET_LIMIT` rate limit and the vars `CHIT_PROGRAM_ID`, `PRACTICE_MINT`, `FAUCET_DAILY_MEMBERS`, `FAUCET_DAILY_CI`. Page rules and the Content-Security-Policy are in `deploy/cloudflare/site.mjs`.
* **VM.** One binary, one env file, three key files, one state directory, one systemd unit and one Caddy route ([Install chitd on the VM](runbook.md#install-chitd-on-the-vm)). The unit runs with `ProtectSystem=strict`, `MemoryMax=512M` and `CPUQuota=50%`. Nothing is compiled there: CI's `chitd-release` job builds the binary.

### Production build and publish

From `deploy/cloudflare`, as [deploy/cloudflare/README.md](../deploy/cloudflare/README.md) gives it. The export deletes `public` first, scans the app's bundles, then writes this page to `public/docs`:

```sh
set -e
out="$PWD/public"
(
  cd ../../mobile
  rm -rf "$out"
  env -i PATH="$PATH" HOME="$HOME" CHIT_WEB=1 EXPO_NO_DOTENV=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 CI=1 \
    node_modules/.bin/expo export --platform web --max-workers 2 --output-dir "$out"
  rm "$out/metadata.json"
  bash ../scripts/bundle-scan.sh "$out"
  python3 ../scripts/docs-site.py "$out"
)
```

```sh
../../worker/node_modules/.bin/wrangler deploy --config wrangler.json --dry-run
../../worker/node_modules/.bin/wrangler deploy --config wrangler.json
node verify.mjs https://chit.ansht.in
```

## Configuration

[.env.example](../.env.example) names every variable and secret, with no values; there are no values in this repository. Values live in the service's environment file (`/etc/longtail/chit.env`) and the Worker's secrets (`wrangler secret put`). The app's deployment (program, mints, endpoints, the service key, the faucet's address) is public and lives in `mobile/app.json` under `extra`, not in the environment.

| Variable | Read by | Purpose |
| --- | --- | --- |
| `CHIT_PROGRAM_ID` | the program build, `chitd`, the Worker | the deployed program's address; unset builds with a placeholder nobody holds a key for |
| `L1_RPC_URL`, `TEE_RPC_URL`, `TEE_LOGIN`, `VALIDATOR` | `chitd` | the Solana RPC, the rollup endpoint, whether to log in to a private rollup, and the validator `Config` names |
| `REPORTER_KEYPAIR_FILE` or `REPORTER_KEYPAIR_JSON` | `chitd` | the service key: posts reference values, pays for the scheduler and organises hosted tables |
| `BOT_KEYPAIR_FILES` or `BOT_KEYPAIRS_JSON` | `chitd` | the two table bots |
| `HOST_TABLES`, `HOST_MAX_RUNNING`, `HOST_DAILY_CIRCLES`, `HOST_DAILY_LAMPORTS`, `HOST_FILL_SECONDS`, `HOST_CLOSE_AFTER_S`, `STATE_DIR` | `chitd` | hosting test-token tables and the daily lamport budget, kept in `STATE_DIR` |
| `CHIT_REPORT_ONLY` | `chitd` | 1 disables the scheduler for a scripted rehearsal |
| `POLL_SECONDS`, `COINGECKO_PLAN`, `COINGECKO_API_KEY`, `CG_PER_MINUTE`, `CG_MONTHLY_BUDGET` | `chitd`; the key also the Worker | CoinGecko cadence, plan, key and call budget |
| `POST_WHEN_AGE_S`, `POST_WHEN_MOVED_BPS`, `SOURCE_MAX_AGE_S` | `chitd` | reporter thresholds, defaults 120, 10 and 900 |
| `TOPUP_BELOW_SOL`, `TOPUP_SOL` | `chitd` | delegated fee payer top-ups, defaults 0.005 and 0.02 |
| `ALT_MINT`, `ALT_POOL`, `ALT_DECIMALS`, `ALT_INDEX` | `chitd` | a second token and the pool it is priced from; unset on the VM |
| `CIRCLES`, `STATUS_ADDR` | `chitd` | extra circles to watch, and where `/status` listens |
| `WORKER_URL`, `WORKER_SERVICE_TOKEN` | `chitd` | push events; unset, nothing is delivered |
| `HELIUS_RPC_URL`, `FAUCET_KEYPAIR_JSON`, `SERVICE_TOKEN` | the Worker's faucet | the devnet RPC, the faucet key and the CI allowance token |
| `FAUCET_DAILY_MEMBERS`, `FAUCET_DAILY_CI` | the Worker, vars in `wrangler.json` | daily drip caps, defaults 10 and 20 |
| `CHIT_DEVNET_APK`, `CHIT_WEB` | the app build | the devnet Android package, or the read-only website |

The rest (test switches, unserved routes, scripts) is described where it is used, in `.env.example` itself.

## Run it locally, tests and CI

Copied from the README's [Setup](../README.md#setup). You need Node 24.10 or newer and pnpm 10; the browser test also needs Chrome. Nothing here needs a wallet, a key or an account.

```sh
git clone https://github.com/Ansh-699/longtail-rollup-kit.git rollup-kit
git clone https://github.com/Ansh-699/longtail-chit.git chit
git -C rollup-kit checkout "$(sed -n 's/^ *ref: //p' chit/.github/workflows/ci.yml | head -1)"
(cd rollup-kit && pnpm install --frozen-lockfile)
cd chit
pnpm install --frozen-lockfile
(cd mobile && pnpm install --frozen-lockfile)
```

The website in headless Chrome, 390 pixels wide, against canned devnet replies:

```sh
(cd mobile && pnpm export:web)
pnpm test:browser
```

The devnet journey as a dry run, which touches no network:

```sh
CHIT_PROGRAM_ID=88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx node scripts/devnet-e2e.mjs \
  --l1 https://rpc.magicblock.app/devnet --service https://api.ansht.in/chit --worker https://chit.ansht.in
```

The full program and service checks (Rust stable, the Solana CLI 4.x for `cargo-build-sbf`):

```sh
export CARGO_INCREMENTAL=0
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"
npm i -g @magicblock-labs/ephemeral-validator@2.0.3

(cd ../rollup-kit && pnpm install)

cargo test -p chit --lib
cargo build-sbf --manifest-path programs/chit/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/deploy
REQUIRE_REAL_DLP=1 cargo test -p chit --features runtime-tests

cargo test -p chitd

pnpm install
pnpm -r typecheck
pnpm -r test

pnpm --filter chit-worker dev

(cd mobile && pnpm install && pnpm typecheck && pnpm lint:check && pnpm format:check && pnpm export:android)
bash scripts/bundle-scan.sh mobile/dist/android
pnpm test:mobile:app

(cd mobile && pnpm export:web)
node mobile/web/serve.mjs 8799 mobile/dist/web

node scripts/local-e2e.mjs
node scripts/deploy.mjs
node scripts/devnet-e2e.mjs
node scripts/devnet-e2e.mjs --journey own
node scripts/devnet-e2e.mjs --journey rehearsal --sealing tee
node scripts/spike-sealed.mjs
bash scripts/secret-scan.sh
```

To rebuild these docs for the website: `python3 scripts/docs-site.py --render` writes each Mermaid block of this file to `docs/diagrams/` and renders it to SVG with mermaid-cli; `python3 scripts/docs-site.py <export directory>` writes `docs/index.html` and the SVGs into a website export, and refuses when a diagram changed here and was not rendered again.

**CI.** `.github/workflows/ci.yml` runs four jobs on each push: `rust` (secret scan, lint, the settlement maths, the SBF build, LiteSVM tests with MagicBlock's delegation program, the property test, the fixture check, the service tests), `chitd-release` (the release binary the VM runs), `typescript` (type checks, tests and the scripts' dry runs) and `app` (the template's lint and format checks, the bundle scan, the app's logic, the website export and the browser test). `.github/workflows/practice-apk.yml` builds the Android APK, plays the devnet journey on an emulator with Solana Mobile's Fake Wallet and reads its transactions back from public RPC.

## Limits

* **Devnet only, test tokens only.** Nothing is deployed to Solana mainnet, and the tokens have no value.
* **Emulator only.** The devnet Android app has run on an Android emulator with Solana Mobile's Fake Wallet. It has not run on a physical phone, a Seeker or a real wallet app.
* **Wallets show the app as unverified.** `chit.ansht.in` serves no app link file on purpose: the devnet APK is signed with the template test key, which is public.
* **Bids are hidden by commit and reveal, not by a TEE.** A bid is a hash until the last quarter of the round, then public, and a bidder can decline to reveal after seeing others. Who bid, and when, stays visible.
* **Seeker-verified circles, hosting your own table and push are switched off** in the devnet build (`features.seekerCircles`, `features.push`).
* **The price barely moves the hosted table.** Its unit is the US dollar; the other four units are posted but no hosted table uses them.
* **An early winner who stops paying** costs the others what the stake, the holdback and a guarantor do not cover.
* **Trust in the rollup.** While a circle is delegated, its ledger is whatever the rollup's commits say.

The full list is in the README's [Not verified](../README.md#not-verified).

## Deeper docs

* [architecture.md](architecture.md): layers, every account and instruction, a round's maths, sealed bids, who is trusted with what.
* [cost.md](cost.md): what a table costs on devnet, compute units, rent, CoinGecko calls.
* [runbook.md](runbook.md): the deployment, installing `chitd`, the daily budget, funding, the faucet, what to watch and what to do when something stops.
* [deploy/cloudflare/README.md](../deploy/cloudflare/README.md): the site Worker, its pages, prices, faucet, build and publish.
* [mobile/README.md](../mobile/README.md): the Android app, its template and its build.
* [README.md](../README.md): what a person does, the deployed state and the devnet journey.
