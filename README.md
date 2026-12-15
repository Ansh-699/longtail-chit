<p align="center">
  <img src="docs/media/banner.jpg" alt="Chit: a savings circle on your phone" width="860">
</p>

<h1 align="center">Chit</h1>

<p align="center">
  <b>CoinGecko Long Tail · Seeker Mobile Apps track</b><br>
  A savings circle on an Android phone: members pay in every round, and the biggest discount bid takes the pot.<br>
  Sealed bids on Solana devnet and a MagicBlock rollup, priced by the CoinGecko API. Test tokens with no value.
</p>

<p align="center">
  <a href="https://github.com/Ansh-699/longtail-chit/releases"><b>Android APK</b> ↗</a> ·
  <a href="https://youtu.be/65pcaZvFXNU"><b>Demo video</b> ↗</a> ·
  <a href="https://chit.ansht.in"><b>Live tables</b> ↗</a> ·
  <a href="docs/README.md"><b>Docs</b></a> ·
  <a href="https://chit.ansht.in/docs">Docs on the site ↗</a> ·
  <a href="#how-it-works-in-short">How it works</a> ·
  <a href="#deployed-state">Deployed state</a> ·
  <a href="#setup">Setup</a> ·
  <a href="#how-coingecko-api-is-used">CoinGecko</a> ·
  <a href="#how-solana-mobile-is-used">Solana Mobile</a>
</p>

Docs: [Chit docs](docs/README.md), the end-to-end guide with diagrams of the app, the service, CoinGecko prices, the rollup and the program.

Two Android builds exist, and they are different apps. `chit-devnet-arm64.apk` (package `in.ansht.chit.devnet`) is the app this README describes: it joins a table on Solana devnet with test tokens that have no value. `chit-practice-arm64.apk` (prerelease `practice-1ee22abb`, package `in.ansht.chit.practice`) is an earlier simulation on the phone: it sends nothing to Solana. Both are on the [releases page](https://github.com/Ansh-699/longtail-chit/releases): install `chit-devnet-arm64.apk`. [Deployed state](#deployed-state) has its checksum and says how far it has been run.

**Chit is a savings circle on a phone.** Members pay in each round. The round's pot goes to the member who bids the largest discount, and the other members share that discount. Bids are sealed by commit and reveal inside a MagicBlock ephemeral rollup. Each seat wins once. The contribution is set in a unit such as US dollars or rupees, and a CoinGecko price turns it into tokens when a round opens.

[What a person does](#what-a-person-does) · [Deployed state](#deployed-state) · [The journey on devnet](#the-journey-on-devnet-14-dec-2026) · [Setup](#setup) · [Architecture](docs/architecture.md) · [Costs](docs/cost.md) · [Runbook](docs/runbook.md)

In this README "Solana" means the base layer, as opposed to the rollup. The older dated rows near the end say "mainnet" for the same thing: a local validator or devnet. Nothing has been deployed to Solana mainnet.

## How it works, in short

1. **Connect.** The app connects a phone wallet through Mobile Wallet Adapter. The faucet sends devnet SOL for fees and 100 test tokens.
2. **Join.** One `signAndSendTransactions` approval takes a seat, pays the stake and all three rounds into a vault on Solana devnet, and authorises a session key for 24 hours.
3. **Price.** Every 60 seconds the service reads `/simple/price` from CoinGecko and posts five reference values to the rollup. Each round's contribution, 10 US dollars in test tokens, comes from the posted value, and no round opens on a value over 300 seconds old.
4. **Bid.** The session key signs each bid in the MagicBlock rollup with no wallet prompt. A bid is a hash until the reveal, and the biggest discount takes the pot.
5. **Payout.** After round three the service pays every seat on Solana devnet, and Return test funds sends everything back to the faucet.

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

More diagrams, covering the user journey, the data path, the program and the deployment, are in [the docs hub](docs/README.md) and on the site at https://chit.ansht.in/docs.

## What a person does

In the devnet app, starting with a wallet that holds no SOL:

1. **Connect a wallet and take test funds.** One Mobile Wallet Adapter approval connects the wallet. **Get devnet test funds** asks the faucet, which sends 0.005 devnet SOL for fees and tops the wallet up to 100 test tokens. Neither has any value.
2. **Join the open table.** The service keeps one three-seat table open. One wallet approval takes a seat, pays the stake and all three rounds up front, and authorises a session key for 24 hours. Two bots, labelled as bots, take the other seats.
3. **Bid in each round.** A round lasts two minutes. The member picks a discount of up to 30% and places the bid. The session key signs it in the rollup: no wallet prompt, no fee. The bid is a hash until the last 30 seconds, when the app reveals it while the circle's screen is open. The largest revealed discount takes the pot. A seat that has won does not bid again.
4. **Get paid and hand the funds back.** After round three the service pays every seat on Solana devnet. **Return test funds** closes the member's accounts and sends the test tokens and the SOL back to the faucet.

These four steps ran end to end on Solana devnet on 14 Dec 2026, from a script that uses the app's own transaction code with a generated keypair in place of the phone wallet: 31 of 31 checks, with the [transactions below](#the-journey-on-devnet-14-dec-2026). How far the Android build itself has been run is in [Deployed state](#deployed-state).

The app has two more screens that send nothing to Solana:

* **Plan a weekly circle** (`/plan`). Choose terms in USDC, compare the weekly payment with your budget in your own currency at CoinGecko's rate, and sign the terms as a message with the wallet for others to verify. The screen says: "Signs a message with your wallet. Nothing is sent to Solana." A plan is a proposal only: this devnet build opens no USDC circle.
* **How a circle works (simulated tutorial)** (`/tutorial`). The earlier simulation with bots and credits, under a banner that says "Tutorial · simulated on this device · nothing is sent to Solana".

## Deployed state

Two things to know before following the links. A link to a rollup transaction opens Solana Explorer with MagicBlock's rollup as a custom cluster. Explorer first asks "Connect to an unknown RPC server?", because the transaction is not on Solana itself and can only be read from the rollup's own RPC, `devnet-as.magicblock.app`. Press Connect: Reject shows nothing. And a commit hash in this README is one of the working repository. The public repository is a snapshot with its own history, so it cannot be looked up there.

<!-- deployed-state:start. This block is the only place that says what is deployed. Replace it whole after the APK build, the emulator journey and each deployment. -->
As of 14 Dec 2026, 18:51 UTC for the app's emulator run and 18:09 UTC for the website. The service and the faucet were read at 22:27 UTC. Everything is on Solana devnet, with test tokens that have no value.

| Piece | State |
| --- | --- |
| Program | [`88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx`](https://explorer.solana.com/address/88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx?cluster=devnet) on Solana devnet. Rollup: MagicBlock's `devnet-as.magicblock.app`. |
| Service `chitd` | Running on a VM behind `https://api.ansht.in/chit` ([`/status`](https://api.ansht.in/chit/status)). It posts five reference values, hosts one open three-seat table at a time with two labelled bots, runs the scheduler and keeps to a daily budget, raised from 0.06 to 0.3 SOL a UTC day at 11:50 UTC on 14 Dec 2026. At what a table is charged today that covers about ten played tables a day ([runbook](docs/runbook.md#the-hosts-daily-budget)). At 22:27 UTC `/healthz` answered 200, and `/status` showed five reference slots landing with no error, one open table ([`HCMAk1xs…`](https://explorer.solana.com/address/HCMAk1xs1wXX8crGUVyttWmX2W79GJ1QwdgBNthoCSXP?cluster=devnet)), six tables created and 139,162,680 of 300,000,000 lamports spent that UTC day. The other five of the six ran their three rounds and were closed: `host.recent` lists them. The last of them, `Aq8cK6Bv…`, is the table of the emulator run in the Android app row below. The service [closed it](https://explorer.solana.com/tx/2ysMBsNYhSDrn2jNBNBVJXkdYeZcXfAtvEhh2uRPAUJhVKBWjxTmLcquvQ6gi4Fn99yzWnfMN8D3frXUgUDiLGtM?cluster=devnet) at 18:58 UTC, so its address holds no account now. |
| Faucet | `POST https://chit.ansht.in/v1/faucet`: up to 0.005 devnet SOL and a top-up to 100 test tokens. Per UTC day: 3 drips a wallet, 6 a network address, 10 drips that carry SOL in all ([`GET`](https://chit.ansht.in/v1/faucet) shows its balances). At 22:27 UTC it held 0.099925 SOL and 1,000,005.664021 test tokens and had sent 4 of the day's 10. |
| Website | `https://chit.ansht.in` serves the read-only view of devnet circles. It was deployed again at 18:09 UTC on 14 Dec 2026 from commit `9efac28`, and `node deploy/cloudflare/verify.mjs https://chit.ansht.in` passed after that deployment (units, faucet, home at the root, service line, the open table and its page, a record lookup, the tutorial redirect, the content policy). It has no wallet: circles are joined from the Android app. Read at 18:09 UTC: `/join` redirects to `/tutorial`, an unknown path such as `/settings` answers a 404 page with a way home, and `/favicon.png` answers 200. |
| Android app, devnet build (`in.ansht.chit.devnet`) | Built as an APK by the private workflow and played on an Android emulator with Solana Mobile's Fake Wallet. The latest build is run 49356301555 (commit `9efac28`, APK SHA-256 `5796d44231bfff0b7561e6e412752e62acba2ca7ebe17246c812f7add9cd7b06`): it passed 48 of 48 checks, finishing at 18:51 UTC on 14 Dec 2026. Wallet [`4VNCtMXw…`](https://explorer.solana.com/address/4VNCtMXweKVLv7uh1UD7bAtqKskM5RQgKejXjUrrpMbp?cluster=devnet) took the faucet's funds ([transaction](https://explorer.solana.com/tx/3mLWRc9j61WMhtp4rsKUuSxugcbpb98ZdYn7uQruqKeivhEY66c8Ed6dhdvrsdvMeCvt1UvrHAbe7Wa7NzJEiFxA?cluster=devnet)), joined table [`Aq8cK6Bv…`](https://explorer.solana.com/address/Aq8cK6BvsaZV41sgPooFXbUNSdCK61pAPN2qSuaYekQx?cluster=devnet) ([join](https://explorer.solana.com/tx/NpKwsxnjxAvw5UT4BrcECCxRfRb1kivVtKxD5LYWDJwMKkVNzPJST87WHXBGGKYEDGEoAtr91g3KNbW37BR3yjS?cluster=devnet)), bid and revealed with its session key in the rollup ([commit](https://explorer.solana.com/tx/jhmQwRVcUZFydVmi4Q8kVf5sWkRCWdA7W7s47UoRRbRCKEcJ4D9xb7YYbptWL718UxS88vuuLDupUSVrZb1hKsd?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app), [reveal](https://explorer.solana.com/tx/2vitx4Jk2QBWXmKyQ1NkdnE1xstbcHvehz61HXGoHmACtQhCgagWHWKPAoxWa9uiyqMfZomWygBVdMp9XoJ2DMvg?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app)), played three rounds against the two bots, read "You paid 38.008745 and received 39.46131 test tokens", and returned everything ([return](https://explorer.solana.com/tx/5i8oRxJrjdbw4AR18bgf5DGtuAqbV34dwpNkWdL6hz7hdiaqKTkyzDxPEN2KX1Ksx5j9Zs96pVEAb8Qb1vRWbWxW?cluster=devnet)). The run's second job read those five transactions back from public RPC: 21 checks. This build carries the audit fixes of 14 Dec: the planner speaks of USDC proposals, a member is shown what the service does next and not its buttons, and "Host your own table" is hidden. Earlier builds passed the same 48 checks in runs 49286692070 (commit `ac1cf6a`) and 49290059971 (commit `54e8706`). This APK is the one released for download, in the next row. It has not run on a physical phone. |
| Android app, published APK | [`chit-devnet-arm64.apk`](https://github.com/Ansh-699/longtail-chit/releases) on the releases page of `longtail-chit`: the devnet app, package `in.ansht.chit.devnet`, built by run 49356301555 and signed with the template test key. SHA-256 `5796d44231bfff0b7561e6e412752e62acba2ca7ebe17246c812f7add9cd7b06`: check it before installing (`sha256sum chit-devnet-arm64.apk`). Use a test device and a test wallet: the template test key is public, so the signature does not authenticate future updates. The earlier practice build `practice-1ee22abb` (`in.ansht.chit.practice`) is still on that page as a prerelease: [`chit-practice-arm64.apk`](https://github.com/Ansh-699/longtail-chit/releases/download/practice-1ee22abb/chit-practice-arm64.apk) with its [SHA-256](https://github.com/Ansh-699/longtail-chit/releases/download/practice-1ee22abb/SHA256SUMS). It is a simulation that does not talk to devnet. |
| Source | This repository, with its full history from 9 Dec 2026, built against [`rollup-kit`](https://github.com/Ansh-699/rollup-kit) at the commit [Setup](#setup) pins. `longtail-chit` on GitHub is an earlier snapshot of this tree and holds the APK releases. |
<!-- deployed-state:end -->

## The journey on devnet, 14 Dec 2026

`node scripts/devnet-e2e.mjs --send` ([Setup](#the-devnet-journey) has the full command) generated a keypair that held 0 lamports and took it through the four steps above. It passed 31 of 31 checks. Times are UTC.

| Time | Step | Layer | Signed by | Transaction |
| --- | --- | --- | --- | --- |
| 09:34:18 | The service creates the table: three seats, 120-second rounds, 10 US dollars a round in test tokens | Solana devnet | service key | [`9s1QHHaY…`](https://explorer.solana.com/tx/9s1QHHaY7qYrzRa7jEr7xAYcy7b92i5B5XZ7vCT5478SjhuE8Rsud6hiahKBnhURCuBkQzr81ibbEcKDSxH5UEH?cluster=devnet) |
| 10:41:24 | The faucet sends the empty wallet 0.005 SOL and 100 test tokens | Solana devnet | faucet key | [`5wZNPDQn…`](https://explorer.solana.com/tx/5wZNPDQn95xjYLPsDvPWkveuKwGijvzG3XxjEgFwGFAx2Mv3tQyNw3nUVNWhpy5Hwry7aov9n4CGZDpGSUYkJGuf?cluster=devnet) |
| 10:41:28 | Join: stake 5 test tokens, deposit 33.008448 for all three rounds, open a 24-hour session key | Solana devnet | the wallet, once | [`3Zha2w6i…`](https://explorer.solana.com/tx/3Zha2w6ioEvuyNQJ2oso5Br34AnmU2VWihMj8ewsWWyd7DuAkxpjo7K47Zi8g5prXZjjQrMjADDJaukdLaZxDufB?cluster=devnet) |
| 10:41:52 | Round 1: commit a bid of 10% | rollup transaction | session key | [`2tadjRrE…`](https://explorer.solana.com/tx/2tadjRrETL5BJX3nmrP4fSxeqX72ScJtWnu7p8R3Hj4XHfQkwyyg9WeJxxHwz5J8EWhcokRJnWoFvN71iqNAoLqT?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app) |
| 10:43:22 | Round 1: reveal the bid. A bot wins at 27.8% | rollup transaction | session key | [`2VsC84Kc…`](https://explorer.solana.com/tx/2VsC84KcQ7ksxYEj9wFiHq5UT3jBZB9nRMJbXDRUfKezJRb2cFhRKkhFmCi4rNVtZ3X6xNTAgT9xuvbBNZr9MRkc?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app) |
| 10:43:58 | Round 2: commit a bid of 10% | rollup transaction | session key | [`5Aa9Qcsi…`](https://explorer.solana.com/tx/5Aa9QcsiGd5Vpvpx9m9cTVG7fkQTcQ6gL6VxWRi68HWG8wnqgpPYMvb5a2zq73S5ciuVVMxRNGgAvdRdqg7hpKAZ?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app) |
| 10:45:28 | Round 2: reveal the bid. The wallet wins at 10% | rollup transaction | session key | [`2UDe5UXj…`](https://explorer.solana.com/tx/2UDe5UXjoXD5U3V5m4iXmGRK5A2cnnpF1znPLEPJ1CGc1VEoswg99KFQksSUvPc9Zs3Xq8zYxHfpVBLxGgLK7JeR?cluster=custom&customUrl=https%3A%2F%2Fdevnet-as.magicblock.app) |
| 10:48:02 | Round 3: the wallet has won, so it does not bid. The other bot takes the last pot, which carries no discount | Solana devnet, the rollup's commit | MagicBlock's validator | [`594kHNu9…`](https://explorer.solana.com/tx/594kHNu9sgezL2RzYuqe5MpicnDF7FrWftziT5TFKp748x97jybLP9zsqwu6jzxEpJbKmv9xgCFMny5YZ3z9AY89?cluster=devnet) |
| 10:48:06 | The service pays the wallet 39.178666 test tokens from the vault | Solana devnet | service key | [`5VbRcVst…`](https://explorer.solana.com/tx/5VbRcVstELFiusxVzUdLqgkKa27RR6BjKnY3gCuoEP2mrNPWL7AoakhXb2ap4EaPCAL8TbbLfQ2kVjTgjb3bWHnu?cluster=devnet) |
| 10:48:10 | Return test funds: close the receipt, the session and the token account, send everything to the faucet | Solana devnet | the wallet, once | [`2UAZHv4m…`](https://explorer.solana.com/tx/2UAZHv4mN4dfUb8koPbrcLATQGYyNx68qDXWTuVoNWRx4CtdxCmy24jkFbsLeSK9AbQXoBkbs59fMJLt2LELhT82?cluster=devnet) |
| 10:58:15 | The service closes the table and takes its rent back | Solana devnet | service key | [`4n7t9ZSf…`](https://explorer.solana.com/tx/4n7t9ZSf4gjqngP6VTD2zBmwy3LDiJem3vmXWaPV6G9dYSZzSY6Vu5vDFGLjtqd5jMcZSfkAVrAiSQv3wUxPSAdw?cluster=devnet) |

* Wallet [`2tCS5yr9DYXtk58mTw9P9EayVQRV3i9sDRD4cZUMvyiu`](https://explorer.solana.com/address/2tCS5yr9DYXtk58mTw9P9EayVQRV3i9sDRD4cZUMvyiu?cluster=devnet), table [`Ab8S1i9WWBYvVAZthjRd75YPyGnPMZ4QN5p8UKh5JHMX`](https://explorer.solana.com/address/Ab8S1i9WWBYvVAZthjRd75YPyGnPMZ4QN5p8UKh5JHMX?cluster=devnet), session key `6ghM9cV2qqgTT5iVxkxPNNnePuw1uF8sfbzs9st1Qsyd`. The session key was the only signer of the four rollup transactions, and each had a fee of 0.
* The wallet paid in 38.008448 test tokens and received 39.178666: 1.170218 more than it put in. That is its half of the first bot's 27.8% discount, less the 10% discount it gave up when it won. The three wallets' changes sum to 0 and the vault ended at 0.
* The wallet ended with 0 lamports and no token account. The faucet got back everything it gave except 15,000 lamports of fees.
* A rollup link opens Solana Explorer with the rollup as a custom cluster, the form the app's Activity tab uses (`explorerUrl` in `mobile/core/chain.ts`). Explorer asks before it connects to the rollup's RPC: press Connect ([why](#deployed-state)).
* The table's history on Solana shows three failed transactions at 10:41:36 and 10:41:37. They are repeats of the VRF oracle's own callback after the first one drew the order. Neither the wallet nor the service sent them.
* `scripts/verify-journey.mjs` reads a journey back from public RPC and trusts nothing the journey says. Given this run's wallet, table and seven signatures, it passed 25 of 25 checks on 14 Dec 2026.
* The first and last rows come from the table's history and from `GET /status` (`host.recent`); the rest are the journey's own record.

## Screenshots

The Android app on Solana devnet, from the screen recording of emulator run 49356301555 (14 Dec 2026, Solana Mobile's Fake Wallet): the terms before joining, a sealed bid in round 1, and the finished circle with what the wallet paid and received and each transaction from the phone.

<img src="docs/screenshots/devnet-join.png" width="250" alt="Join a circle: 10 USD a round paid in test tokens at CoinGecko's price, the stake and prepaid deposit in test tokens, and the one-tap key's limits"> <img src="docs/screenshots/devnet-bid.png" width="250" alt="Round 1 of 3: a 10% bid placed, sealed until the reveal"> <img src="docs/screenshots/devnet-finished.png" width="250" alt="Finished after 3 rounds: paid and received in test tokens, with each transaction and its explorer link">

The read-only website, `https://chit.ansht.in`, on 14 Dec 2026: the table the service hosts and a table finished that day.

![Chit on Solana devnet: the open table hosted by the service and a recently finished table](docs/screenshots/site-home.png)

## Setup

Start from a new directory. You need Node 24.10 or newer and pnpm 10. The browser test also needs Chrome. Nothing here needs a wallet, a key or an account.

```sh
git clone https://github.com/Ansh-699/rollup-kit.git rollup-kit
git -C rollup-kit checkout 653b91a022e0a3da1eba3ff4c58be076f8f50b1f
git clone https://github.com/Ansh-699/chit.git chit
(cd rollup-kit && pnpm install --frozen-lockfile)
cd chit
pnpm install --frozen-lockfile
(cd mobile && pnpm install --frozen-lockfile)
```

Chit depends on rollup-kit by path, so `rollup-kit` must sit beside `chit`, at the commit above: the one this tree's CI checks out.

### Browser regression test

The first command exports the read-only website (`CHIT_WEB=1`) into `mobile/dist/web`. The second runs the test in headless Chrome, 390 pixels wide.

```sh
(cd mobile && pnpm export:web)
pnpm test:browser
```

The test serves the build under the site Worker's own page rules and Content-Security-Policy (`mobile/web/serve.mjs`). It answers the service, the Solana RPC and the rollup from canned replies, so nothing reaches a network. It checks the empty state, the service not answering, one forming table and its page, the open table drawn before the listing of every circle answers, the second RPC, record lookups, the tutorial link, the not-found page, and that no page shows sample data or offers a wallet.

* `WEB_DIR=deploy/cloudflare/public pnpm test:browser` tests a build made elsewhere.
* `SITE=http://127.0.0.1:8799 pnpm test:browser` tests a server that is already running.
* `CHIT_SCREENSHOTS=<directory> pnpm test:browser` also saves a picture of each page there.
* For Playwright's Chromium: `pnpm exec playwright install chromium`, then `CHROME_CHANNEL=chromium pnpm test:browser`.

A build that exists is used as it is, so export again after a change to the app. To load the same pages against the real devnet with nothing mocked, see [deploy/cloudflare/README.md](deploy/cloudflare/README.md).

### The devnet journey

A dry run prints every transaction the journey would sign and touches no network:

```sh
CHIT_PROGRAM_ID=88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx node scripts/devnet-e2e.mjs \
  --l1 https://rpc.magicblock.app/devnet --service https://api.ansht.in/chit --worker https://chit.ansht.in
```

Add `--send --out journey.json` to run it on devnet. It generates its own keypair, asks the faucet, joins the open table, bids in rounds 1 and 2, waits for the payout and returns the funds. It takes about seven minutes after the join and exits 1 if a check fails. Each run uses one faucet drip of your network address's six for the day, and one of the tables the service's budget allows that day. If `GET /status` shows `host.table` as null, no table is open.

### Full program and service checks

Needs Rust (stable), the Solana CLI 4.x (for `cargo-build-sbf`; this ran on 4.4.1 with platform-tools v1.57), Node 24.10 or newer and pnpm 10. CI pins its sibling kit checkout at `653b91a022e0a3da1eba3ff4c58be076f8f50b1f`.

In the first group, `npm i -g` installs MagicBlock's delegation program, for the delegation tests. After it, blank lines separate nine groups:

1. rollup-kit's TypeScript package (its `dist/` is built on install).
2. The program: the settlement maths on the host (`cargo test -p chit --lib`), then LiteSVM against the built `chit.so` (the `REQUIRE_REAL_DLP=1` line).
3. The service.
4. TypeScript: the client, the Worker routes, the app's logic.
5. The Worker routes on a local workerd, at `http://127.0.0.1:8787/v1/units`. No key is needed: the keyless API answers `/v1/units`.
6. The Android app, which is its own pnpm root: install, type-check, the template's lint and format checks, bundle the JavaScript, check the bundle holds no key, and the app's logic on the app's own `@solana/kit` 8.
7. The read-only website, served locally under the site Worker's page rules, at `http://127.0.0.1:8799/`.
8. Scripts: dry runs print every transaction and send nothing.
9. A whole circle on MagicBlock's validators run locally (10 GB free with `LOCAL_ROLLUP_MINUTES=10`; see [docs/runbook.md](docs/runbook.md)). `local-e2e.mjs` also takes `--sealing commit-reveal`, and `--crank hydra` with `LOCAL_ROLLUP_CRANKER=1`.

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

CHIT_PROGRAM_ID=$ID cargo build-sbf --manifest-path programs/chit/Cargo.toml --features bpf-entrypoint,local-vrf --sbf-out-dir target/e2e
LOCAL_ROLLUP_PRIVATE=1 LOCAL_ROLLUP_VRF=base ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/chit.so@$AUTHORITY" -- \
  node scripts/local-e2e.mjs --program "$ID" --authority "$AUTHORITY" --send
```

See [the signed rehearsal](docs/runbook.md#signed-rehearsal-with-live-prices) to run the Rust service, the Worker routes and the mobile transaction code against fresh local validators.

`$ID` is the address of a throwaway keypair under `target/e2e` (gitignored), and `$AUTHORITY` another throwaway keypair file there: the launcher loads the program with it as the upgrade authority, the only key `init_config` accepts. `local-vrf` is for that local build only: it makes `start` ask the VRF queue the local oracle serves, whose key ships inside `vrf-oracle`. A deployed build asks only MagicBlock's default queue.

`REQUIRE_REAL_DLP=1` makes the tests that need MagicBlock's delegation program fail, rather than skip, when its binary is missing. It is found in `$DLP_SO`, `target/deploy/dlp.so`, `../rollup-kit/target/deploy/dlp.so`, or the globally installed `@magicblock-labs/ephemeral-validator` package (`npm i -g @magicblock-labs/ephemeral-validator@2.0.3`, the version CI installs).

`cargo build-sbf` writes a program keypair next to `chit.so` in `target/deploy`. That directory is ignored and nothing reads the file: the program takes its id from `CHIT_PROGRAM_ID` at build time (`programs/chit/build.rs`), and a placeholder nobody holds a key for when it is unset. `pnpm generate:fixtures` rewrites `clients/chit/fixtures/chit.json` after a change to a layout, an error or an instruction; `pnpm check:fixtures` (the SBF build, then `cargo test -p chit --features runtime-tests --test abi_fixtures`) fails while the file is stale.

### Environment variables

[.env.example](.env.example) names every environment variable the service, the Worker and the app's build read, and every secret, with no values. There are no values in this repository. The app's own configuration is not in the environment: the devnet program, mints, endpoints, the service key and the faucet's address are public and live in `mobile/app.json` under `extra`. A few test switches of the scripts (`WEB_DIR`, `SITE`, `CHROME_CHANNEL`, `CHIT_SCREENSHOTS`, `CHIT_E2E_POLL_MS`) are described where they are used. For a deployment, the variables belong in the service's environment file or the Worker's secrets ([runbook](docs/runbook.md), [Cloudflare guide](deploy/cloudflare/README.md)); the Android build is in [mobile/README.md](mobile/README.md).

## How CoinGecko API is used

A circle's contribution is fixed in a unit, not in tokens: "10 US dollars a round" or "5,000 rupees a round". CoinGecko says what that is in USDC each time a round opens. The same prices let a person compare a circle's weekly payment with their own budget before they join.

**What the data does today.** Two things:

* It prices each round's contribution. The service posts CoinGecko's value of the circle's unit, and the program turns the contribution into tokens with it when the round opens (part 1 below). The deposit a member prepays when joining is worked out from the same value.
* It feeds the live rates of the planner and the tutorial: the weekly payment and the pot in the currency a person picks, and the planner's check against their budget (part 2 below). The join screen falls back to these rates for its estimate when it cannot read the rollup's value.

On the one table the service hosts, the price barely moves anything. That table's unit is the US dollar and it pays in test tokens, so "10 USD a round" was 10.00231 test tokens at 16:50 UTC on 14 Dec 2026 (USDC per dollar 1.000231): the price changed the contribution by about 0.02%. The units where the price decides the amount are the rupee, the naira, the gram of gold and bitcoin. At the same minute "5,000 rupees a round" would have been 54.27 USDC and "1 gram of gold a round" 117.19 USDC, and both move every day. The program and the service price those units by the same path, and the service keeps all five values fresh in the rollup. But nothing on devnet uses the other four yet: no table in a unit other than the dollar is hosted, and in the app those units appear only in the planner and the tutorial.

**1. The reference values `chitd` posts.** Every 60 seconds on the VM (`POLL_SECONDS`) the service makes one call through rollup-kit's feed-kit, with the key in a header:

```
GET https://pro-api.coingecko.com/api/v3/simple/price?ids=usd-coin,bitcoin,pax-gold&vs_currencies=usd,inr,ngn&include_24hr_vol=true&include_last_updated_at=true
```

From it come five values: USDC per US dollar, per rupee, per naira, per gram of gold (PAX Gold divided by 31.1034768 grams a troy ounce) and per bitcoin (`services/chitd/src/reporter.rs`). `chitd` posts each into `Ref`, an account that exists only in the rollup, when it moved 0.1% or is 120 seconds old. The program refuses a post that moves too far at once (0.5% plus 0.1% a second, never more than 10%), is too uncertain or is not newer than the last. It opens no round on a value older than 300 seconds: when CoinGecko is unreachable, the reporter stops instead of restamping old data, and circles wait. When a round opens, the program works the contribution out from the unit's value and keeps it in `Live`, also a rollup-only account, until the round settles. The hosted table is 10 US dollars a round: at 10:41 UTC on 14 Dec 2026 that was 10.00256 test tokens.

**2. The live rates in the planner.** `/plan` and `/tutorial` ask `GET https://chit.ansht.in/v1/units` (`mobile/core/worker.ts`, `mobile/src/lib/PracticeRates.tsx`). The site Worker (`deploy/cloudflare/worker.mjs`) answers from one call with its own key:

```
GET https://pro-api.coingecko.com/api/v3/simple/price?ids=usd-coin,bitcoin,pax-gold&vs_currencies=usd,inr,ngn&include_last_updated_at=true
```

It returns the same five conversions with the oldest source time. The planner shows the weekly payment and the pot in the chosen currency and compares them with the budget a person types. A signed proposal carries no rate.

A second token a circle may accept is priced from the `/onchain` endpoints (`onchain/networks/solana/pools/multi/{pool}?include_composition=true` and `onchain/networks/solana/tokens/{mint}/info`): what a 100 dollar sale of it gets, and a refusal while its mint can freeze accounts or the pool's other side holds under 10,000 dollars. `chitd` makes those calls only when `ALT_MINT` and `ALT_POOL` are set. They are not set on the VM, and the Worker's token route is not served, so the deployment makes no `/onchain` call today. Both shapes were checked against the live API on 10 Dec 2026.

**Where the values live, and for how long.** CoinGecko's terms allow a cache of at most 24 hours and nothing derived beyond it. No price is kept past that anywhere. Amounts worked out from a price are kept for good: the Solana row and the one under it say where.

| Where | How long |
| --- | --- |
| `chitd`'s memory | until the next poll, 60 seconds later. A source older than 900 seconds is dropped |
| `Ref` in the rollup (16 slots, five in use) | until the next post overwrites it, at most 120 seconds while the source is fresh. The Magic program refuses to commit an ephemeral account, so no value can reach Solana |
| `Live` in the rollup (the open round's contribution) | until the round settles: 120 seconds at a hosted table |
| Cloudflare's cache in front of `/v1/units` | at most 120 seconds, and never past 300 seconds after the source's time. A source that old is answered with 503 |
| The app's memory | the screen asks again every 120 seconds and hides the conversions once a quote is 300 seconds old. No price is written to the phone's storage; only the chosen currency code is |
| Solana | no price, but for good the token amounts each round moved, which were worked out from one: deposits, the pot and each seat's balance at every commit, payouts, and a receipt until it is closed. The price of that minute can be worked back from them: the join in the [journey above](#the-journey-on-devnet-14-dec-2026) deposits 33.008448 test tokens, which is three rounds of 10.00256 and a tenth more, so USDC per dollar was 1.000256. Who won and at what discount stays too |
| This repository | the same kind of amounts, for good: the figures this README quotes from the journey, and the recorded journey in `mobile/core/test/fixtures/journey-devnet.json` |
| Test fixtures | the real shape with invented values (`services/chitd/fixtures/*.sample.json`) |

So a contribution is derived from a CoinGecko price, settled on, and kept on Solana longer than 24 hours. On devnet those are amounts of a test token with no value. With real money the same thing needs either a second source (Pyth) for the unit prices or an agreement with CoinGecko, and that is not solved here.

**Attribution.** "Data by CoinGecko API", linked to https://www.coingecko.com/en/api, on every app screen that shows a price or an amount worked out from one, and on the home screen widget; "On-chain data provided by GeckoTerminal", linked to https://www.geckoterminal.com, wherever the data comes from the `/onchain` endpoints. The Worker's responses and `chitd`'s `/status` carry the credits as `{ text, url }`. `mobile/core/test/attribution.test.ts` reads the app's screens and fails when one shows a price without the credit.

**Checked against the live API on 10 Dec 2026**, with a key, opt-in and storing nothing: `cargo test -p chitd live -- --ignored` (2 tests, 4 calls: the five unit prices from one `simple/price`, then SKR's token info, top pool and pool composition, which also confirmed the SKR mint the samples use) and `CG_LIVE=1 pnpm --filter chit-worker test live` (2 tests, 5 calls). On 14 Dec 2026 `GET /status` showed all five slots landing and 43,200 planned calls a month against a budget of 500,000.

## How Solana is used

One Pinocchio program, 29 instructions, three kinds of account:

* **Solana only**: `Config` (roles, mints, pause bits), `Record` (a wallet's history), `Receipt` (what a wallet moved into and out of a circle), the kit's `Session`, and one SPL token vault per circle and mint, which is its own authority. Tokens never leave Solana.
* **Delegated** to a MagicBlock ephemeral rollup at `activate`: `Circle` (terms, round, pot and 32 inline seats, 6,000 bytes). Rounds run there in single transactions without fees or wallet prompts; Solana sees a circle again only when the program commits it, after a settlement, a seat's first withdrawal request of a round and the finish.
* **Ephemeral**, rollup only: the book of bids (one per seat, 1,600 bytes), `Ref` (16 reference slots) and `Live` (the open round's contribution). The Magic program refuses to commit an ephemeral account, so none of them can reach Solana. A `Book` of the same layout on Solana holds the bids in local mode only.

**Addresses nobody can block.** Anyone can stop the rollup from ever making an account at an address they can work out in advance: they send it about 0.001 SOL on Solana, and the rollup then refuses to create there. Before round 5 every address Chit's rollup makes was fixed by the circle or the program, and on the local rollup a stranger's lamports stopped `seal` (the book of bids, `Live`, the book's permission), `init_ref` and `schedule` for good, with a circle's stakes locked in it. Now each is made at a nonce its sender picks at random, in the transaction that makes it, and kept by the account that pays for it: the circle (`seal_nonce` for `Live`, the book and its permission, `crank_nonce` for the crank) and the sponsor (`ref_nonce` for `Ref`). Every reader derives the addresses from there; a nonce someone did fund is refused with rollup-kit's `AddressTaken` before anything is made, and the sender tries another. This was shown on a local rollup, not on devnet.

What the program uses from MagicBlock, all through rollup-kit: delegation on activation; commits on outcomes, never on a timer; a commit with a post-commit action (`request_withdrawal` schedules `pay`); commit and undelegate at the end; ephemeral accounts at creators' nonces; the VRF for the draw, asked for on Solana while the circle is still forming and before it is delegated (inside the rollup a wallet cannot pay the VRF fee), and only on MagicBlock's default queue, so nobody can bring an oracle of their own; a private permission with an empty member list for the bid book; a Hydra crank for `tick` that stops after a set number of runs, the circle its authority, which `finish` cancels. Session keys let the phone wallet sign once on Solana and then pay, bid and ask for withdrawals in the rollup silently; a withdrawal only ever pays the owner's own associated token account.

**Delegated fee payers.** A delegated account that holds only its rent cannot pay for anything in the rollup (MagicBlock's validators, run locally, refuse its commit with `InsufficientFundsForRent`). Each circle pays for its own commits, `Live`, its book of bids and the book's permission, and its crank; a small `Sponsor` pays for `Ref`. `deploy.mjs` gives the sponsor its first top-up, and `chitd` reads every running circle's and the sponsor's balance in the rollup each pass, tops up any under `TOPUP_BELOW_SOL` with MagicBlock's delegated lamports transfer from the reporter key, and shows the balances on `/status`. On devnet on 14 Dec 2026 a hosted table spent 57,088 lamports of its 0.03 SOL prefund and every settlement's commit cost it nothing; `chitd` topped it up by 0.02 SOL all the same, for a reason the [runbook](docs/runbook.md#the-hosts-daily-budget) gives. The local numbers and the devnet ones are in [docs/cost.md](docs/cost.md).

**Local mode.** When the configured validator is all zeros nothing is delegated and no MagicBlock call is made, so LiteSVM runs every instruction. Every check runs in both modes; only the CPIs sit behind `config.rollup()`.

**Seeker.** A real circle admits a wallet only with an attested Seeker Genesis Token and no default on its record. The program allows one seat per wallet. A Genesis Token can move between Seed Vault wallets. The program does not track those transfers or enforce uniqueness across wallets. In the devnet build Seeker-verified circles are switched off (`features.seekerCircles`), and the Worker route that would attest a wallet is not deployed. A test-token table, on a mint with no value, asks for nothing and writes no record; its screens say "No Seeker check and no repayment record". The attestation code checks token ownership from public mainnet metadata: `SGT_LIVE=1 pnpm --filter chit-worker test live` reads [Solana Mobile's example mint](https://docs.solanamobile.com/solana-mobile-stack/seeker-genesis-token) without a wallet or a transaction.

## How Solana Mobile is used

**The official template.** The app in `mobile/` is built on Solana Mobile's official **`expo-kit-pinocchio`** template ([solana-mobile/templates](https://github.com/solana-mobile/templates) at commit `44efac7`, 1 Dec 2026: Expo, Solana Kit, Mobile Wallet Adapter through `@wallet-ui/react-native-kit`), with the Privy login wiring from the **`sample-expo-kit-privy`** template at the same commit. The template's create command, in the form the templates repository's README gives:

```sh
npx solana-mobile@latest create -t expo-kit-pinocchio
```

That command was not run for Chit. The template's files were copied from the templates repository at that commit, which is what the command copies.

The order things happened in: Chit's first screens were written on 9 Dec 2026 without the template. On 10 Dec the `mobile/` folder was replaced by the template's files from that commit, unchanged except for the CLI's own rename ("Chit" for the template's name). Then the template's example Pinocchio program, `hello_world` (`mobile/program`, with its Codama client, its `codama` devDependencies, its `program:*` scripts and the counter screen that called it), was removed: Chit's program is `programs/chit`, built and tested at the repository root, and the app reaches it through `clients/chit`. Chit's screens and logic were then ported onto the template, inside its providers and on its dependency versions. [mobile/README.md](mobile/README.md) lists what came from the template, what from the Privy sample, what was removed and what was added.

What can be checked in this repository, whose history does not hold those steps: `mobile/package.json` names the template and its commit, every script and dependency it kept from the template is as the template has it, and four files are still the template's own, unchanged: `mobile/.prettierrc`, `mobile/LICENSE`, `mobile/src/features/network/network-provider.tsx` and `mobile/src/features/network/use-network.tsx`. Compare them with the `mobile/expo-kit-pinocchio` folder of [solana-mobile/templates](https://github.com/solana-mobile/templates) at commit `44efac78c3391a896c84e4521917995bc7f057cf`. On 14 Dec 2026 the four were compared with that commit and were the same byte for byte.

**Mobile Wallet Adapter.** The app uses the template's `useMobileWallet()`. Connecting the wallet is the whole sign-in: Privy is off in the devnet build.

| Signed by | What |
| --- | --- |
| The phone wallet, with `signAndSendTransactions` | Everything on Solana: joining a table (`join`, `deposit` and `open_session` in one approval), returning the test funds, a guarantee, a deposit. The method is the one every Mobile Wallet Adapter 2.0 wallet must offer. Only a wallet that answers "method not found" is asked to sign alone |
| The phone wallet, with `signMessages` | The weekly proposal in `/plan`. Chit verifies its Ed25519 signature with Solana Kit before sharing it. It authorises no payment |
| The session key | Every rollup transaction: paying a round, committing a bid, revealing it, asking for a withdrawal. The key is made on the phone, kept in `expo-secure-store`, authorised by the wallet in the join transaction and valid for 24 hours. A withdrawal it asks for can only pay the owner's own token account |
| Nobody on the phone | The faucet's transfer (the faucet key), the table's creation, start, payouts and close (the service key), the bots' moves (their own keys) |

The session key and the transaction code ran from Node on 14 Dec 2026. The same day the devnet build ran on an Android emulator: Solana Mobile's Fake Wallet approved the connection, the join, the return of test funds and a signed proposal through Mobile Wallet Adapter, and the session key signed a bid and its reveal in the rollup ([Deployed state](#deployed-state)). None of it has run on a physical phone or with a real wallet app.

### The earlier practice APK

The earlier practice APK ([download](https://github.com/Ansh-699/longtail-chit/releases/download/practice-1ee22abb/chit-practice-arm64.apk), [SHA-256](https://github.com/Ansh-699/longtail-chit/releases/download/practice-1ee22abb/SHA256SUMS)) is `in.ansht.chit.practice`, built from an earlier tree by the [Android workflow](.github/workflows/practice-apk.yml) with the template test key. It holds the simulation that is now the tutorial, and the planner. It contains no server API key. Verify the checksum before installing, and use a test device and a test wallet: the template test signature does not authenticate future updates.

It was tested on an Android 14 emulator with Solana Mobile's Fake Wallet on 13 Dec 2026, about 22:00 UTC (14 Dec in India). The run checked both sides of the weekly budget, signed a proposal with the wallet, rejected a changed contribution, verified the original terms, restored a bid, settled five simulated rounds and reopened the finished circle after a second restart. It passed in two private runs (49166658214 and 49168245211) and in a [public run](https://github.com/Ansh-699/longtail-chit/actions/runs/49169019099) that rebuilt the app from the public repository and passed the same 37 checks.

Known faults of that APK: the number pad covers the weekly budget field while typing on the emulator, and wallets report the app's identity as unverified, because `chit.ansht.in` serves no app link file (the devnet build has the same fault, listed under [Not verified](#not-verified)). It has not run on a physical phone, a Seeker or a real wallet app.

The same workflow file now builds the devnet app (`CHIT_DEVNET_APK=1`, package `in.ansht.chit.devnet`) and runs it through a hosted table on an emulator ([Deployed state](#deployed-state) says whether it has run).

## Other things the app and the program do

These ran on local validators on 13 Dec 2026 (the [signed rehearsal](docs/runbook.md#signed-rehearsal-with-live-prices), 65 checks). They have not run on devnet, and in the devnet build every circle other than the table the service hosts is switched off.

The app keeps circles separate for each wallet. **Find circles on Solana** restores circles from that wallet's receipts. **Settings** lists one-tap keys, their expiry and actions to revoke them or recover rent. Both lists require a Solana RPC that supports filtered `getProgramAccounts` requests. A circle shows the withdrawal amount awaiting a commit separately from what is available to **Collect**. After final payouts, members can recover receipt rent and the organiser can close the circle to recover its rent. See [wallet recovery](docs/runbook.md#wallet-recovery).

**Guaranteeing a member.** A wallet without a seat or receipt can open an invitation while the circle is forming and choose **Guarantee a member**. Select a seat, check the full member address and enter the maximum amount to cover. **Review guarantee** shows the amount and risk before any transfer. The program checks that the member still occupies that seat and that the seat has no guarantor.

**The guarantor can lose the entire amount.** The vault uses it for unpaid contributions and late fees after the member's balance, stake and held payout run out. The guarantor has no claim to the pot, interest or repayment from the member through Chit. The amount is locked until the member leaves, the circle is cancelled or the circle finishes. Any unused balance is payable to the guarantor's wallet. Network fees and receipt rent also apply.

## How it works

```
Phone (Expo)  --wallet (MWA)-->  Solana: Config, Record, Receipt, Session, vaults
   |  session key                Solana <-> rollup: Circle (delegated)
   +--rollup transactions----->  rollup: tick, bids, credits; the book of bids, Ref, Live (ephemeral)
   +--HTTPS--> site Worker: the faucet, unit prices          chitd /status: the open table, the bots
chitd  --> rollup: post_ref, seal, credit, schedule, a tick when the crank is late, finish
           Solana: pay, record, top-ups; for the tables it hosts also create_circle, start, activate, close_circle
Hydra crank --> rollup: tick(circle)
```

1. An organiser creates a circle (unit, contribution, period, seats, auction or lottery). At a hosted table the organiser is the service key, and a member joins from the app's home screen with one Solana transaction: the stake, the deposit for every round and a session key.
2. When the circle is full, MagicBlock's VRF draws the order seats win in when nobody bids, and the circle is delegated to the rollup, where `seal` makes its book of bids as a rollup-only account, at an address nobody can know before it exists. The circle pays its own way there (its commits, its accounts, its crank); `chitd` keeps it topped up.
3. Each round a crank opens the round: the contribution is fixed from the unit's price and debited from each seat's balance.
4. Members bid a discount. In a `CommitReveal` circle, which is what devnet runs, the bid is a hash, revealed in the last quarter of the window. In a `Tee` circle the bid is a plain number in a book with a private permission and no members: no wallet can read it, the bidder included, so the phone keeps a copy.
5. The crank settles: the winner, the payout, the dividends, and one commit of the circle to Solana. The book is emptied; losing bids are never copied anywhere. The book is an ephemeral account, which the Magic program refuses to commit, so no bid can reach Solana even by mistake.
6. A withdrawal is a rollup request whose commit carries an action that pays the member's own token account on Solana. Anyone can send that payment again if the action is dropped. The circle pays for each commit, so only a seat's first request in a round commits; the rest of that round's reach Solana with the next commit.
7. After the last round the stakes and held payouts are released, the crank is cancelled (its rent comes back to the circle), the circle returns to Solana, and each seat is paid. In a circle that keeps records, each seat is then folded into its wallet's record.

**A circle that can never go on.** If a circle's next step is late by a whole period, and never less than a day (no reference value comes, nobody can pay its commits, its accounts could not be made), anyone's `finish` unwinds it, and `chitd` sends it: what each winner still holds back of its payout, the pot and its remainder go to the seats that have not won yet in proportion to what each paid in, so each loses the same part of it and a seat that skipped a contribution takes none of what the others paid (what does not divide to the first of them in the draw); every seat's balance and stake, and every unused guarantee, go back to whoever put them in; then the circle returns to Solana as at the end. Its record counts the rounds, not a finished circle.

**A member who does not pay.** Unpaid at the end of a round, a seat pays the contribution and a late fee from its stake, then from the part of a won payout still held back, then from its guarantor. If that is not enough and the seat has not won yet, it wins this round at the largest discount and the whole payout is held to pay its remaining rounds, so no refund path is needed. If it has already won, it defaults: the pot is short by what was missing, and the default goes on the wallet's record. The stake and the holdback bound that loss. They do not remove it.

**The money invariant.** Per token, after every instruction: balances + held payouts + stakes + guarantees + pot + remainder = credited deposits - withdrawals. `tests/runtime_property.rs` walks random histories and checks after every step that each vault holds exactly what the circle owes, and that both are empty at the end; a second walk does the same from the circle's first join through joins, leaves, guarantors and a cancel or a full run.

More in [docs/architecture.md](docs/architecture.md); costs in [docs/cost.md](docs/cost.md); operations in [docs/runbook.md](docs/runbook.md).

## The parts

| Part | Path | State, 14 Dec 2026 |
| --- | --- | --- |
| Program (Pinocchio, `no_std`, on rollup-kit) | `programs/chit` | Deployed on Solana devnet. Every instruction runs in LiteSVM, the delegation paths against MagicBlock's real delegation program |
| TypeScript client | `clients/chit` | Reproduces the program's fixtures byte for byte |
| Service `chitd` (Rust, on feed-kit) | `services/chitd` | Running on a VM: the reporter, the scheduler, the table host and its daily budget, two bots, `/status` and `/healthz` |
| Site Worker (Cloudflare) | `deploy/cloudflare/` | `longtail-chit` at `chit.ansht.in`: the read-only website, `/v1/units` and the faucet with its Durable Object ledger |
| Worker routes | `worker` | A library the site Worker imports. It is not deployed on its own. Its attestation and push routes are under test and not served |
| App logic | `mobile/core` | Builds every transaction of the app. The devnet journey runs on it from Node |
| App (Expo Router, Android) | `mobile/` | Built on Solana Mobile's official `expo-kit-pinocchio` template. Its build and run state is in [Deployed state](#deployed-state) |
| Website | `mobile/web`, the `.web.tsx` screens | The app built with `CHIT_WEB=1`: read-only, no wallet |
| Scripts | `scripts/` | `devnet-e2e.mjs` (the journey), `verify-journey.mjs` (reads a journey back from public RPC), `android-e2e.py` (the emulator journey), `local-e2e.mjs` (local Solana and MagicBlock validators) |

## Built from 1 Dec 2026

All of this repository was written in the hackathon window: the first commit of the working repository is from 9 Dec 2026. The public repository is a snapshot of it, first published on 13 Dec 2026, so its `git log` starts there and does not show these steps. The dated list below is the history.

* 9 Dec (round 1): the program and its LiteSVM suites, the property test, the TypeScript client and its fixtures, `chitd`, the Worker, the app's logic and screens, a mutation pass over the program (67 of 67 mutations caught).
* 10 Dec (round 2): rollup-kit's round-2 additions adopted (typed CoinGecko calls, one reporter loop, message signing, the bounded crank, compute-budget helpers); delegated fee payer top-ups; `scripts/local-e2e.mjs`; live checks of every CoinGecko shape; the other token priced on its own side of its pool; every bid kept on the phone and the privacy wording corrected; the app installed, type-checked and bundled, with the peer packages Privy needs; attribution with a test; the Worker run locally; the screenshots.
* 10 Dec (round 3): the app moved onto Solana Mobile's official `expo-kit-pinocchio` template (above), with the Privy wiring of `sample-expo-kit-privy`; its dependencies are the template's, `@solana/kit` 8 among them. The whole circle ran on MagicBlock's validators locally, in all three modes. What the runs found and was fixed: `start` now refuses any VRF queue but MagicBlock's default (from the round-2 review), and since no local oracle serves that queue, a `local-vrf` build for local runs only; `seal` lists the book's permission writable only in a Tee circle, because the rollup refused the commit and reveal one; the script reads the rollup's quoted error codes. The costs, latencies, crank cadence and what the private rollup's door hides are in [docs/cost.md](docs/cost.md).
* 11 Dec (round 4): rollup-kit's round-4 changes adopted (a crank's first run one interval out, error codes as numbers, `init_config` only from the program's upgrade authority). In a rollup the book of bids is now an ephemeral account, which the Magic program refuses to commit, so no bid can reach Solana whatever the validator or the program commits: a local spike (`scripts/spike-autocommit.mjs`) showed MagicBlock's validator does not commit a delegated account on its own timer, but the delegation program documents that it may. The app now has the phone wallet sign and send Solana transactions, the method every Mobile Wallet Adapter 2.0 wallet must offer. `@solana/kit` 8.6.0 everywhere, and the app's kit override is gone. On the local rollup: what a failed `pay` action leaves behind (the commit still lands, the amount stays owed, anyone's `pay` sends it once the account can take it; `chitd` now repeats a pay only every 10 minutes), that the VRF fee is not returned (it pays the oracle), and the crank's cadence. Costs and timings in [docs/cost.md](docs/cost.md).
* 11 Dec (round 5): rollup-kit's round-5 changes adopted: the app hands Solana transactions to the kit's `sendWithWallet` (its own copy deleted), `chitd`'s `/healthz` waits twice `POST_WHEN_AGE_S`, the script reads the committor's transactions with the kit's `fetchTx`. On the local rollup a stranger's lamports, sent on Solana to an address before the rollup made an account there, stopped `seal` (the book of bids, `Live`, the book's permission), `init_ref` and `schedule` for good, and with `seal` a circle's stakes; every one of those accounts is now made at a nonce its parent keeps, and the stranger's lamports change nothing ("Addresses nobody can block"). A way out: `finish` unwinds a circle whose next step is a period, and at least a day, late. `finish` cancels the crank, whose authority is now the circle, so it stops and its rent comes back. The crank's `tick` waits for the lamports a settlement's commit needs instead of failing until Hydra parks it. The app signs every rollup step with a session key that works, renewing it first when it ran out; its "Open the circle's accounts" step had named the wallet as a signer.
* 12 and 13 Dec: guarantees bound to the member that was reviewed; alternate payment slots bound to their mints; the simulated practice circle, on the web and as a separate Android APK; weekly proposals signed and verified with Mobile Wallet Adapter; the program deployed on devnet and a three-wallet rehearsal there (below); the practice APK tested on an emulator.
* 14 Dec: `chitd` hosts three-seat test-token tables with two bots under a daily budget and runs on a VM; a faucet with a Durable Object ledger in the site Worker; the Android app became a devnet app with wallet-only sign-in, and the simulation became a labelled tutorial; the website became a read-only view of devnet; the headless journey above.

It is built on [rollup-kit](../rollup-kit), a sibling repository written in the same window, whose pieces were lifted from Equinox v2, which predates it.

## What is verified and what is not

### Verified on devnet, 14 Dec 2026

| Claim | How it was checked |
| --- | --- |
| An empty wallet can take test funds, join the hosted table, bid with a session key in the rollup, win, be paid and return its funds | `scripts/devnet-e2e.mjs --send`, about 10:41 to 10:48 UTC: 31 of 31 checks. The [table above](#the-journey-on-devnet-14-dec-2026) links each transaction |
| That run is on chain as described | `scripts/verify-journey.mjs` on the run's wallet, table and signatures, through public RPC: 25 of 25 checks |
| `chitd` runs behind `https://api.ansht.in/chit` | At 11:44 UTC `/healthz` answered 200, and `/status` showed five reference slots landing, two bots, one open table, the finished table under `host.recent`, and 28,549,240 of 60,000,000 lamports spent that day |
| The faucet answers | `GET https://chit.ansht.in/v1/faucet` at 11:44 UTC: its address, 0.099985 SOL and 1,000,001.170218 test tokens. One drip is in the journey |
| What a table costs | Each transaction of the service key read back with `getTransaction`: 7,149,168 lamports net ([docs/cost.md](docs/cost.md#on-devnet-14-dec-2026)) |
| Devnet's rent | `getMinimumBalanceForRentExemption`: 2,575 lamports a byte, not the 6,960 the older rows and local runs used |

### Not verified

* **The devnet Android app has run on an emulator only.** The emulator journey (`scripts/android-e2e.py`) passed three times on 14 Dec 2026, on three builds ([Deployed state](#deployed-state)), after one run that stopped at its 24th check because the confirmation of a return was drawn off screen; the app now scrolls to it. It has not run on a physical phone.
* **No physical phone, no Seeker, no real wallet app.** Only Solana Mobile's Fake Wallet on an emulator. What a real wallet app answers to sign-and-send, the camera, a reminder notification and the widget have never executed. The session key has signed on the emulator's JavaScript engine only.
* **Wallets show the app as unverified.** `chit.ansht.in` serves no app link file (`/.well-known/assetlinks.json`), on purpose: the devnet APK is signed with the template test key, which is public, so a file naming that key would vouch for a build made by anyone. A wallet's approval screen therefore says the app's identity is not verified.
* **Hosting your own table is switched off in the devnet build**, behind the same switch as Seeker-verified circles (`features.seekerCircles`). Read from the code, not run: the service pays out only the tables it organises (`for_service` in `services/chitd/src/scheduler.rs`), and no screen of the app sends the payouts of the two bots, so a member who hosted a table could not empty its vault, close the circle and take its rent back. `scripts/devnet-e2e.mjs --journey own` sends that payment itself, and has only been run as a dry run. The one passing run of this path was local, on 13 Dec 2026, on the five-seat terms of that day.
* **No push.** Firebase is not configured, `features.push` is off, and the push routes are not deployed.
* **Seeker-verified circles are switched off in the devnet build.** Test-token tables make no Seeker check and write no repayment record. Nobody has attested a Genesis Token on a cluster.
* **Bids are hidden by commit and reveal on devnet, not by a TEE.** A bid is a hash until the last quarter of the round, then public, and a bidder can decline to reveal after seeing others reveal. The private rollup path, where no wallet can read the book, was shown only on a local rollup: there the run read results from the rollup's own port, which the real private rollup keeps inside a TEE, so that the operator cannot read the book is unshown.
* **Who bid, and when, stays visible** in both modes. Anyone can list a wallet's or a session key's rollup signatures. The app says so next to the bid.
* **A table's stake plus holdback does not fully cover an early winner who stops paying.** What the stake, the held part of the payout and a guarantor do not cover is the other members' loss. At a hosted table that is test tokens only.
* **A frozen token account.** On a local rollup and in the devnet rehearsal of 13 Dec, a `pay` action against a frozen token account failed, the commit still landed, the amount stayed owed and one `pay` after the thaw sent it once. The test-token mint has a freeze authority. USDC's issuer can freeze an account in the same way, and Chit cannot pay into it until it is thawed.
* **Addresses nobody can block** was shown on a local rollup only (see "How Solana is used").
* Public commit costs beyond the free allowance, and sustained operation across validator restarts. The hosted table's four commits, three settlements and the finish, cost it nothing.
* Ephemeral accounts across a rollup restart: if they are dropped, so are an open round's bids (never published), and `seal` makes the book again at a fresh nonce, `init_ref` `Ref` too (the program's side is LiteSVM tests; `chitd` now makes `Ref` again by itself). A restart that drops some but not others leaves a crank whose `tick` names accounts that are gone: it fails until Hydra parks it, its rent lost, and `schedule` makes a new one.
* The way out on a rollup: the unwind needs a circle stalled for at least a day, which a local run cannot wait for, so it ran in LiteSVM only (its commit, undelegation and crank cancel are `finish`'s, which did run on devnet).
* `COMMIT_RESERVE` (0.001 SOL) is MagicBlock's documented price of a paid commit, not a measured one: every commit seen so far was free.
* `chitd` login against the hosted private rollup.
* The local rehearsal with bots (`scripts/local-e2e.mjs --practice-bots`) has not been rerun since the table's terms became three seats; read from the script, it still waits for five.

Regulation: chit funds are regulated in India (state sanction, caps on the discount). This ships as a tool for private groups; take advice before any launch there.

### Public devnet evidence · 13 December 2026

[Chit on devnet](https://explorer.solana.com/address/88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx?cluster=devnet) passed 134 deployment checks. Three wallets completed three commit-and-reveal rounds on MagicBlock devnet-as. The live reporter, VRF draw, scheduled crank and a failed payout were exercised. The payment action encountered a frozen test account. The receipt remained unpaid until recovery. Every practice token returned to a member and the [circle and vault closed](https://explorer.solana.com/tx/5W9yz6ZFBDR8JevfvsbWjoJLLgv3z1cqx1ErbAtrGyWg5P5TSwmpygmbKtfAQbgJUB1N5mkaAoEi899ycCwtyADM?cluster=devnet). The reporter ran only for the rehearsal. The hosted TEE was outside this run.

### Earlier local checks, 9 to 13 Dec 2026

These are dated history. The counts are those of the day they were run, and the practice pages and scripts they name have since been replaced by the tutorial and the read-only website.

On 13 Dec 2026 the [signed rehearsal](docs/runbook.md#signed-rehearsal-with-live-prices) passed all 65 checks for a three-member auction. The Rust reporter posted five live CoinGecko rates to an ephemeral account. The Worker routes accepted a signed device registration while the grant was active and rejected it after revocation. The phone transaction code recovered a member's seat and grant, committed a discount and revealed the saved bid.

A frozen token account caused an automatic withdrawal payment to fail. The commitment landed, the vault balance stayed unchanged, and two retries after thaw paid the member exactly once. The restarted keeper found the circle, closed it and paid all three members. The three wallets held 300,000,000 test-token atoms in total, the vault held zero and all three records showed three on-time rounds. The test used local validators, disposable wallets, test tokens and synthetic admission records.

The separate practice run of that day passed all 18 checks, on the five-seat terms of the time. One organiser created the circle through the mobile transaction code. Four temporary bot wallets joined, deposited and bid. The scheduler handled the draw, activation, sealing, crank and payouts without the organiser intervening. All five rounds committed a single winner each. The five wallets recovered all 550,000,000 practice atoms between them and no repayment record was created.

On 13 Dec the hosted check of the practice site, a script since replaced, exercised five live rates, a stale response, recovery, five simulated rounds, payout totals, animation controls, direct links and independent browser profiles. The Worker's read-only integration checks passed against CoinGecko and Solana Mobile's documented sample mint.

On 12 Dec 2026 the program suite passed 135 tests against the built SBF with the real delegation program required. Service tests passed 43, client tests 65, Worker tests 44 and mobile logic 72 on each install. The 40 ABI fixtures now include a first guarantee bound to the reviewed member and a separate top-up. LiteSVM checks that changing the seat's occupant or repeating the first guarantee leaves the vault unchanged. The service tests include a mock RPC receiving all four bots' funded joins. Both devnet modes were dry runs. All four read-only CoinGecko integration tests passed, two in the service and two in the Worker. Headless Chrome completed both a five-seat simulated auction and a three-seat draw. Local Android JavaScript and web exports passed the bundle scan.

The table below records earlier local checks on 11 Dec 2026 unless dated otherwise.

| Claim | How it was checked |
| --- | --- |
| The settlement maths: dividend split without losing an atom, forced win, default waterfall, holdback release, the ledger identity, when a circle has stalled and what unwinding it gives each seat, a seat that did not pay the open round taking none of what the others paid into it | `cargo test -p chit --lib`: 42 host tests |
| Every instruction and its refusals, in local mode, on the built `chit.so`, `init_config` only from the program's upgrade authority; a stalled circle unwound by anyone's `finish`, every seat paid to the atom, the guarantee back, the vault empty, no finished circle on the record | `REQUIRE_REAL_DLP=1 cargo test -p chit --features runtime-tests`: circle 20, round 17, default 13, custody 6, reference 4 |
| The vaults cover every claim across random histories, with late commits and rollup resets, and end empty | `--test runtime_property`: 10 seeds, 61 rounds settled, 26 forced wins, 4 defaults; 10 hostile forming histories (joins, leaves, guarantors whose members left, deposits, payouts and closes at any moment), 4 cancelled and 6 run to the end, every token back where it started; and 8 seeded histories stopped part way and unwound by `finish`, both vaults empty to the atom |
| The rollup-mode paths are well-formed, the bids go only into the rollup's ephemeral book (never the mainnet one), a bid on a book that is not sealed is refused, a book the rollup lost is made again for the open round at a fresh nonce, `start` refuses any VRF queue but MagicBlock's default, and the crank's `tick` waits instead of failing on a stale reference or on a circle that cannot pay the settlement's commit (Hydra parks a crank after 10 failed runs in a row); a stranger who funds the addresses the rollup will make (the old fixed ones, or one at a nonce it saw) stops nothing: a funded nonce is refused with `AddressTaken` before anything is made; `finish` cancels the crank, its authority the circle; a stalled circle unwinds and goes back to mainnet, sealed or never sealed, and one whose book the rollup lost only once `seal` has made it again | `--test runtime_rollup`: 25 tests. Delegation against MagicBlock's real delegation program (with `REQUIRE_REAL_DLP=1`, so it cannot be skipped): the binary in `target/deploy` (sha256 `2d6b859d…1718`) and, run separately, the one shipped in `@magicblock-labs/ephemeral-validator` 2.0.3 (`54d0acd1…5212`), which is what the local rollup uses. Everything else against rollup-kit's mocks, each Magic call compared with the official crate's bytes |
| `tick` fits a crank's 200,000 units and `pay` an action's 120,000, at 32 seats | `--test runtime_cu`: 3 tests; numbers in `docs/cost.md` |
| The TypeScript client matches the program | `--test abi_fixtures` writes 39 accepted instructions (`seal` for each kind of circle, and local mode's bids into the mainnet book), 7 accounts, layouts, PDAs and maths vectors; `pnpm --filter chit-client test`: 64, including the scripts' dry runs; `chitd`'s builders are checked against the same file |
| The tests have teeth | `python3 scripts/mutate.py`: 89 one-line mutations of the program, each rebuilt and run against the suites. 67 of 67 made a test fail on 9 Dec; on 11 Dec the two whose lines had changed since (`tick` settling early, `activate` before the draw) were brought up to date and run again with three new ones for the book of bids (`seal` taking any account as the rollup's book, a book made again taking no bids, `place_bid` writing the mainnet book in a rollup): 5 of 5 made a test fail. The script had also stopped building its copy since `spikes/probe` joined the workspace; fixed. Round 5 (11 Dec): 18 new mutations of this round's checks (the nonces of `seal`, `init_ref` and `schedule`, the crank's cancel, the unwind and its day's floor, the record of an unwound circle, the commit reserve) and three older ones brought up to date: 21 of 21 made a test fail; in round 5's review one more (the unwind's shares by what each seat paid in) and one brought up to date: 2 of 2. `python3 scripts/mutate-chitd.py`: 12 mutations of `chitd`'s round-2 rules (top-ups, the pool side, unit prices, configuration, attribution); 12 of 12 made a test fail. The attribution test was checked the same way by hand: removing the credit from a screen, or from the widget, fails it |
| `chitd`'s decisions, its top-up rule and its status | `cargo test -p chitd` runs 43 offline tests covering token precision, validator checks, sample API responses and program account bytes (round 5: `/healthz` holds while a still price waits for its next post, a stalled circle is unwound, sealed again first when the rollup lost its book, a circle is topped up before the crank waits for commit lamports) |
| Every CoinGecko shape `chitd` and the Worker read | the live tests above: 4 of 4 passed with a key |
| The Worker's handlers | `pnpm --filter chit-worker test`: 44 with a fake fetch, clock, KV and chain; and `pnpm --filter chit-worker dev` (wrangler 4.172.1, local workerd), where `curl` got the expected status from every route |
| The app's logic, including what a bid keeps private, the phone's copy of every bid, attribution on every price screen, mainnet transactions through the wallet's sign-and-send (rollup-kit's `sendWithWallet`; sign-only only for a wallet without it), and rollup steps that carry the session key's signature alone, the key renewed first when it ran out and the private rollup logged in as that key (the app's provider rendered once with its wallet, Privy and platform faked, as a screen holds it; it needs the app's install) | `pnpm --filter chit-mobile-core test`: 59 on the workspace's install; `pnpm test:mobile:app`: the same 59 on the app's install (`chit-client` and `rollup-kit-web` resolved as the app bundles them), both `@solana/kit` 8.6.0, instructions still byte for byte the program's fixtures |
| The app compiles and bundles | In `mobile/`: `pnpm install`, `pnpm typecheck` (0 errors), the template's `pnpm lint:check` (0 problems) and `pnpm format:check` (clean), `pnpm export:android` (3,976 modules, a 6 MB bundle; the app's install holds one `@solana/kit`, 8.6.0, with no override) and, on 10 Dec, the export of the web build of that day (1,207 modules) |
| No key in a client bundle | `bash scripts/bundle-scan.sh mobile/dist/android` (and `mobile/dist/web`): none of the 41 names in `.env.example`, no CoinGecko key, keypair array, base58 secret key, PEM key or service account key. The scan flags planted fakes of each shape |
| No private material in the tree | `bash scripts/secret-scan.sh` |
| Lints | `cargo clippy -p chit -p chitd -p probe --all-targets --features chit/runtime-tests`: no warnings |
| A whole circle on MagicBlock's own validators: VRF draw, delegation, the sealed book of bids in the rollup only and behind the private rollup's door, three rounds, a withdrawal and its post-commit action, one whose action fails and its retry, the finish, payouts, records, close; since round 5 a stranger who funds on Solana, before each create, the old fixed addresses and the address at a nonce it saw, refused with `AddressTaken` and then made at a fresh nonce, and the crank cancelled at the finish with its rent back | `rollup-kit/scripts/local-rollup.sh` running `scripts/local-e2e.mjs --send`, the program built with `local-vrf`: round 5 (11 Dec, at `1e0c7e8`), 48 of 48 (`--sealing tee`), 44 of 44 (`--sealing commit-reveal`), 54 of 54 (`--sealing tee --crank hydra` with `LOCAL_ROLLUP_CRANKER=1`) and 50 of 50 (`--sealing commit-reveal --crank hydra`); before the round-5 fix (`target/e2e/r5-before/probe.mjs`, the program at `6097a43`) the stranger's lamports stopped `init_ref`, `seal` (book, `Live`, permission) and `schedule`, each refused with `0x6b0a`. Round 4: 43 of 43 checks (`--sealing tee`, at `c79277a`), 42 of 42 (`--sealing commit-reveal --crank hydra` with `LOCAL_ROLLUP_CRANKER=1`, at `7332c88`), 46 of 46 (`--sealing tee --crank hydra`, at `ef8dcde`) and 39 of 39 (`--sealing commit-reveal`, at `bf19c06`); on 10 Dec (round 3, at `4b1120d`) 33 of 33, 29 of 29 (`--sealing commit-reveal`) and 34 of 34 (`--crank hydra`). Local, not devnet. The commands are in [docs/runbook.md](docs/runbook.md), the numbers in [docs/cost.md](docs/cost.md) |
| On that local rollup: a commit lands on mainnet 0.1 to 0.4 s after the rollup transaction; the `pay` action runs (0.2 to 0.3 s) and a second `pay` by hand pays nothing more; an action that fails (a frozen token account) does not stop its commit, which MagicBlock's committor sends again alone (0.6 s), pays nothing and leaves the amount owed, and one `pay` after the thaw sends it exactly once; the book of bids is never on Solana, with bids in it or not; the 500,000 lamport VRF fee pays the oracle and nothing comes back; the crank runs first one interval after `schedule`, then once an interval; the circle is both the fee payer and the committed account; settlement commits cost it 0 lamports and a commit with an action 6,000; a session key that never held a lamport bids; the VRF callback draws on Solana 0.4 s after `start`; no randomness can be asked for once the circle is delegated; Hydra ticks every 200 rollup slots (10 s) with nobody sending anything; nobody, the bidder included, reads the sealed book or a bid's amount through the door | the same runs; each is a check or a measured note in the script's output |

## Layout

```
programs/chit/     src/{lib,state,error,config,circle,round,custody,sealed,session,reference,record}.rs
                   tests/{common,runtime_circle,runtime_round,runtime_default,runtime_custody,
                          runtime_reference,runtime_rollup,runtime_property,runtime_cu,abi_fixtures}
clients/chit/      src/{constants,pda,accounts,instructions,errors,math}.ts  test/  fixtures/chit.json
services/chitd/    src/{main,config,ix,reporter,scheduler,runner,host,spend,bots,push,tee,status,live}.rs  fixtures/
                   deploy/ (the systemd unit, the environment file's names, the Caddy route)
worker/            src/{index,auth,coingecko,faucet,ledger,push,sgt}.ts  test/  wrangler.jsonc (local runs only)
deploy/cloudflare/ {worker,site,verify}.mjs  wrangler.json  README.md  public/ (the built website, not in git)
mobile/            the expo-kit-pinocchio template: src/app/ (routes)  src/lib/  src/widgets/  core/ (logic and its tests)
                   web/ (the read-only website's stand-ins)  metro.config.js  app.json  eas.json  README.md
scripts/           {browser,lib,deploy,local-e2e,devnet-e2e,devnet-fund,verify-journey,private-book,spike-sealed,spike-autocommit}.mjs
                   android-e2e.py  emulate-apk.sh  reuse-apk.sh  mutate.py  mutate-chitd.py  secret-scan.sh  bundle-scan.sh
spikes/probe/      not Chit: the small program spike-autocommit.mjs drives (does the rollup commit on its own?)
docs/              architecture.md  cost.md  runbook.md  screenshots/
```

Licence: Apache-2.0.

### Private CI

GitHub Actions checks out [rollup-kit](https://github.com/Ansh-699/rollup-kit) as a sibling directory at `653b91a022e0a3da1eba3ff4c58be076f8f50b1f`. The repository secret `ROLLUP_KIT_SSH_KEY` holds a dedicated read-only key. To reproduce locally, clone the kit beside this project, check out the pinned revision and run `pnpm install --frozen-lockfile` in the kit first.

The APK workflow pins the same commit. The published practice APK was built with the kit at `4c217c6103290fd692b6999d3050cae23ed1667e`.
