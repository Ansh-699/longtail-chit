# Chit · Long Tail Seeker

[Download the Android practice APK](https://github.com/Ansh-699/longtail-chit/releases/download/practice-1ee22abb/chit-practice-arm64.apk) · [Verify SHA-256](https://github.com/Ansh-699/longtail-chit/releases/download/practice-1ee22abb/SHA256SUMS) · [Test instructions](#android-wallet-and-practice-build)

**Decide whether you can afford the next five weeks before you join a savings circle.** An organizer sets the amount and signs the terms on Android. Each friend can verify that the invitation is unchanged and compare the weekly payment with their own budget. A signature never moves funds.

[Practice in your browser](https://chit.ansht.in) · [Android wallet instructions](#android-wallet-and-practice-build) · [Solana devnet evidence](#public-devnet-evidence--13-december-2026) · [Architecture](docs/architecture.md)

A circle of five contributes 10 credits each. If you win the 50-credit pot with a 10% discount, the other four receive 1.25 each. You get 22.50 today and 22.50 in stages as later rounds settle. Each person wins once. Practice uses simulated credits and bots. The Android planner signs a weekly proposal separately.

**Privacy.** Commit and reveal hides discounts until members reveal them. Bid transactions can identify participants. A private MagicBlock book is experimental. The installed practice app stores its simulated game and preferred currency locally. Connected builds keep real bids and session keys in secure storage.

**What the screenshots show.** The browser test blocks outside traffic to exercise the credit-only fallback. On the [live site](https://chit.ansht.in), the Cloudflare Worker supplies the five exchange rates.

![Five practice members around a shared pot of credits](docs/screenshots/practice-home.png)

## Try a circle without a wallet

Open [Practice](https://chit.ansht.in/practice) and choose USD, INR, NGN, gold or BTC. Chit shows the value of each contribution and the pot using the latest [CoinGecko prices](https://chit.ansht.in/v1/units). Each credit represents one simulated USDC. You can change the display unit at any time. Round history uses the displayed rate for every payout.

Select **Start practice**. The default circle has five members. Bid up to 30%, wait one minute or choose **Settle round now**. Review each payout, held amount and dividend under **Rounds**. Open **Members** to check who has won. Each member wins once. The final balance shows how much you paid and received.

**Customize or enter code** lets you choose three or five members, dues of 5, 10, 25 or 100 credits, and either an auction or a random draw. Try `CHIT-3-25-DRAW` under [Use a code](https://chit.ansht.in/join). Codes share settings only. Each player has a separate game with bots. Progress survives a refresh. **Practice again** starts a new circle with the same rules.

The browser scene shows one character per seat. After each round, the winner moves to the front and wears a crown. Use the pause button to stop movement. The scene starts paused if your device requests reduced motion. The Android app displays the seats and winner using native SVG.

Practice uses prepaid credits and leaves repayment records unchanged. You can play without a wallet or a network connection. If prices are unavailable or five minutes old, Chit hides the conversions and offers **Retry rates**. After [setup](#setup), run `cd mobile && pnpm demo:web` for the [local credit-only demo](http://127.0.0.1:8799/practice) or follow the [Worker instructions](deploy/cloudflare/README.md) to test live rates locally.

An Android build with missing app or contract identifiers opens the same simulation. Configured devnet practice needs a funded wallet and `chitd` as described in the [runbook](docs/runbook.md).

<img src="docs/screenshots/practice.png" width="270" alt="Practice bid with immediate payout, holdback and dividend"> <img src="docs/screenshots/setup.png" width="270" alt="Practice settings and shareable code"> <img src="docs/screenshots/draw.png" width="250" alt="Three-seat practice circle with a random draw">

### Browser regression test

With Chrome installed, run `pnpm test:browser` from the repository root after installing the workspace and mobile dependencies. Playwright blocks external requests and checks the sample circle, activity, repayment record, settings, five-seat auction, replay, invalid and valid practice codes, three-seat draw and restored balances at 320, 390 and 1280 pixels. The test starts a temporary demo server on port 8799 and stops it when finished. It uses the existing export in `mobile/dist/web` or builds it if missing.

For an already running demo, use `SITE=http://127.0.0.1:8799 pnpm test:browser`. After a UI change, rebuild with `(cd mobile && CHIT_DEMO=1 pnpm exec expo export --platform web --output-dir dist/web)`. Set `CHIT_SCREENSHOTS=1` to refresh the screenshots. For Playwright Chromium use `pnpm exec playwright install chromium` and `CHROME_CHANNEL=chromium pnpm test:browser`.

### Android wallet and practice build

Use a test device and a test wallet. Verify the APK checksum before installing. The template test signature does not authenticate future updates. The Android 14 emulator run checked both sides of the weekly budget, signed a proposal with Solana Mobile Fake Wallet, rejected a changed contribution, verified the original terms, restored a bid, settled five rounds and reopened the completed circle after a second restart. A [public run](https://github.com/Ansh-699/longtail-chit/actions/runs/49169019099) rebuilt the app from this repository and passed the same test. Physical Seeker testing is still pending.

The Android app lets an organizer sign a weekly savings proposal through Mobile Wallet Adapter. This uses the native Expo kit from Solana Mobile. The [Android workflow](.github/workflows/practice-apk.yml) produces the ARM64 `in.ansht.chit.practice` test build. It uses the template test key and contains no server API key. Install the APK on Android with a compatible wallet. The official Solana Mobile Fake Wallet on an emulator is enough.

1. Choose **Customize or enter code**, set three or five seats, choose a contribution and select auction or draw.
2. Choose your currency and enter a weekly budget. Chit uses the latest CoinGecko conversion to calculate your weekly shortfall or headroom. Stale or missing quotes disable the comparison. Your budget stays on the device.
3. Select **Connect Solana wallet** and approve the connection. Check the weekly and total amounts, then select **Sign proposal**. The wallet signs a human-readable message. No payment or transaction is authorized.
4. **Share proposal** sends the signed terms through Android's share sheet. On another phone choose **Verify an invitation**, paste the code and select **Verify and preview terms**. Compare the signer address directly with the organizer. Verification works offline and rejects tampering and proposals older than seven days.

Signed proposals contain the organizer's public wallet address, group rules and review period. They exclude exchange rates, balances and personal budgets. Verifying a proposal previews its terms without joining a group. Simulated rounds use credits and run independently on each phone. Production custody, Privy sign-in and push delivery require the separate connected build.

For a faster rerun, use `gh workflow run practice-apk.yml -f apk_run=<build-run-id>`. The workflow accepts a verified main-branch build from this repository with matching mobile, client, package and workflow files, including the rollup-kit pin. A failed emulator check can be retried after fixing the test scripts if package verification and upload both passed. It checks the artifact SHA-256 and APK signature before installation. Omit the input to build from scratch. Changes under `mobile/` and `clients/chit/` rebuild automatically.

## The parts

| Part | Path | Local status, 13 Dec 2026 |
| --- | --- | --- |
| Program (Pinocchio, `no_std`, on rollup-kit) | `programs/chit` | Built for SBF; every instruction runs in LiteSVM, the delegation paths against MagicBlock's real delegation program |
| TypeScript client | `clients/chit` | Reproduces the program's fixtures byte for byte |
| Service `chitd` (Rust, on feed-kit) | `services/chitd` | Five live CoinGecko rates posted on a local MagicBlock rollup. Delegated circle discovery and automatic credits verified |
| Practice site (Cloudflare) | `deploy/cloudflare/` | Separate read-only Worker serving the Expo app and five live CoinGecko rates |
| Connected Worker (Cloudflare) | `worker` | Local workerd checked a live session grant and rejected a signed wallet without a Seeker token. The connected Worker remains local |
| App logic | `mobile/core` | Signed local-validator runs cover invitations, guarantees, refunds, wallet recovery and one-tap bids with disposable software wallets |
| App (Expo Router, Android) | `mobile/` | Started from Solana Mobile's official `expo-kit-pinocchio` template; installed, type-checked, linted, its Android JavaScript bundle built and scanned for keys; screens rendered on the web for the screenshots; a separate practice APK workflow, no physical device test |
| End-to-end script | `scripts/local-e2e.mjs` | Local Solana and MagicBlock validators with a real VRF callback and Hydra crank. The three-member auction passed 65 checks. The five-seat practice run passed 18 |

## The Android app and its template

The app in `mobile/` was started from Solana Mobile's official **`expo-kit-pinocchio`** template ([solana-mobile/templates](https://github.com/solana-mobile/templates) at commit `44efac7`, 1 Dec 2026: Expo, Solana Kit, Mobile Wallet Adapter through `@wallet-ui/react-native-kit`), with the Privy login wiring from the **`sample-expo-kit-privy`** template at the same commit. The equivalent command:

```sh
npx solana-mobile@latest create chit-mobile --template expo-kit-pinocchio
```

The template's files were taken from that commit unchanged except for the CLI's own rename ("Chit" for the template's name), and committed on their own before anything else. Then the template's example Pinocchio program, `hello_world` (`mobile/program`, with its Codama client, its `codama` devDependencies, its `program:*` scripts and the counter screen that called it), was removed: Chit's program is `programs/chit`, built and tested at the repository root, and the app reaches it through `clients/chit`. Chit's screens and logic were then ported onto the template, inside its providers and on its dependency versions. [mobile/README.md](mobile/README.md) lists what came from the template, what from the Privy sample, what was removed and what was added.

## Connected Android features

The connected app keeps circles separate for each wallet. **Find circles on Solana** restores circles from that wallet’s receipts. **Settings** lists one-tap keys, their expiry and actions to revoke them or recover rent. Both lists require a Solana RPC that supports filtered `getProgramAccounts` requests. The app can register push notifications, save a local reminder and pin the next due date to the home screen.

A circle shows the withdrawal amount awaiting a commit separately from what is available to **Collect**. After final payouts, members can recover receipt rent and the organiser can close the circle to recover its rent. See [wallet recovery](docs/runbook.md#wallet-recovery).

### Guaranteeing a member

A wallet without a seat or receipt can open an invitation while the circle is forming and choose **Guarantee a member**. Select a seat, check the full member address and enter the maximum amount to cover. **Review guarantee** shows the amount and risk before any transfer. Confirm in the app and approve the transaction in the wallet. The program checks that the member still occupies that seat and that the seat has no guarantor. If the transaction result is unclear, reopen the invitation to check the receipt.

**The guarantor can lose the entire amount.** The vault uses it for unpaid contributions and late fees after the member’s balance, stake and held payout run out. The guarantor has no claim to the pot, interest or repayment from the member through Chit. The amount is locked until the member leaves, the circle is cancelled or the circle finishes. Any unused balance is payable to the guarantor’s wallet. Network fees and receipt rent also apply.

## How it works

```
Phone (Expo)  --wallet (MWA)-->  mainnet: Config, Record, Receipt, Session, vaults
   |  session key                mainnet <-> rollup: Circle (delegated)
   +--rollup transactions----->  rollup: tick, bids, credits; the book of bids, Ref, Live (ephemeral)
   +--HTTPS--> Worker: unit prices, Genesis Token attestation, push registration
chitd  --> rollup: post_ref, credit, a tick when the crank is late; mainnet: pay, record, top-ups
Hydra crank --> rollup: tick(circle)
```

1. The organiser creates a circle (unit, contribution, period, seats, auction or lottery). Members scan its QR code and join with one mainnet transaction: the stake, a first deposit and a session key.
2. When the circle is full, MagicBlock's VRF draws the order seats win in when nobody bids, and the circle is delegated to the rollup, where `seal` makes its book of bids as a rollup-only account, at an address nobody can know before it exists (below). The circle pays its own way there (its commits, its accounts, its crank); `chitd` keeps it topped up.
3. Each round a crank opens the round: the contribution is fixed from the unit's price and debited from each seat's balance.
4. Members bid a discount. In a `Tee` circle the bid is a plain number in a book with a private permission and no members: no wallet can read it, the bidder included, so the phone keeps a copy. In a `CommitReveal` circle it is a hash, revealed in the last quarter of the window.
5. The crank settles: the winner, the payout, the dividends, and one commit of the circle to mainnet. The book is emptied; losing bids are never copied anywhere. The book is an ephemeral account, which the Magic program refuses to commit, so no bid can reach mainnet even by mistake.
6. A withdrawal is a rollup request whose commit carries an action that pays the member's own token account on mainnet. Anyone can send that payment again if the action is dropped. The circle pays for each commit, so only a seat's first request in a round commits; the rest of that round's reach mainnet with the next commit.
7. After the last round the stakes and held payouts are released, the crank is cancelled (its rent comes back to the circle), the circle returns to mainnet, and each seat is folded into its wallet's record.

**A circle that can never go on.** If a circle's next step is late by a whole period, and never less than a day (no reference value comes, nobody can pay its commits, its accounts could not be made), anyone's `finish` unwinds it, and `chitd` sends it: what each winner still holds back of its payout, the pot and its remainder go to the seats that have not won yet in proportion to what each paid in, so each loses the same part of it and a seat that skipped a contribution takes none of what the others paid (what does not divide to the first of them in the draw); every seat's balance and stake, and every unused guarantee, go back to whoever put them in; then the circle returns to mainnet as at the end. Its record counts the rounds, not a finished circle.

**A member who does not pay.** Unpaid at the end of a round, a seat pays the contribution and a late fee from its stake, then from the part of a won payout still held back, then from its guarantor. If that is not enough and the seat has not won yet, it wins this round at the largest discount and the whole payout is held to pay its remaining rounds, so no refund path is needed. If it has already won, it defaults: the pot is short by what was missing, and the default goes on the wallet's record.

**The money invariant.** Per token, after every instruction: balances + held payouts + stakes + guarantees + pot + remainder = credited deposits - withdrawals. `tests/runtime_property.rs` walks random histories and checks after every step that each vault holds exactly what the circle owes, and that both are empty at the end; a second walk does the same from the circle's first join through joins, leaves, guarantors and a cancel or a full run.

More in [docs/architecture.md](docs/architecture.md); costs in [docs/cost.md](docs/cost.md); operations in [docs/runbook.md](docs/runbook.md).

## Setup

Start from a new directory. For the browser and Android clients you need Node 24.10 or newer and pnpm 10. The browser test uses Chrome. Run these commands for an offline rehearsal without a wallet or service credentials.

```sh
git clone https://github.com/Ansh-699/longtail-rollup-kit.git rollup-kit
git -C rollup-kit checkout 393ccc8f37169e34152902b6f7e5bac47e758cb0
git clone https://github.com/Ansh-699/longtail-chit.git chit
(cd rollup-kit && pnpm install --frozen-lockfile)
cd chit
pnpm install --frozen-lockfile
(cd mobile && pnpm install --frozen-lockfile)
pnpm test:browser
```

For live deployment, [environment variables](.env.example) belong on the service or Worker. [Build the Android app](mobile/README.md) with the separate Expo dependencies. The [Cloudflare guide](deploy/cloudflare/README.md) covers the live exchange-rate endpoint.

### Full program and service checks

Needs Rust (stable), the Solana CLI 4.x (for `cargo-build-sbf`; this ran on 4.4.1 with platform-tools v1.57), Node 24.10 or newer and pnpm 10. Chit depends on [rollup-kit](../rollup-kit) by path: clone both repositories into the same folder, so that `rollup-kit` sits beside `chit`. CI pins the sibling checkout at `8ee6af97ba10b9f2fcca111fc0630cd52971e1ca`.

```sh
export CARGO_INCREMENTAL=0
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"

# 1. rollup-kit's TypeScript package (its dist/ is built on install)
(cd ../rollup-kit && pnpm install)

# 2. The program
cargo test -p chit --lib                                        # 42: the settlement maths on the host
cargo build-sbf --manifest-path programs/chit/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/deploy
REQUIRE_REAL_DLP=1 cargo test -p chit --features runtime-tests  # 135 in all, against the built chit.so

# 3. The service
cargo test -p chitd                                             # 43, and 2 live ones ignored

# 4. TypeScript: the client, the Worker, the app's logic
pnpm install
pnpm -r typecheck
pnpm -r test                                                    # client 65, Worker 53 (+2 live, skipped), app logic 77

# 5. The Worker on a local workerd (no key needed: the keyless API answers /v1/units)
pnpm --filter chit-worker dev                                   # http://127.0.0.1:8787/v1/units

# 6. The Android app (its own pnpm root): install, type-check, the template's lint and format
#    checks, bundle the JavaScript, check the bundle holds no key, and the app's logic on the
#    app's own @solana/kit 8
(cd mobile && pnpm install && pnpm typecheck && pnpm lint:check && pnpm format:check && pnpm export:android)
bash scripts/bundle-scan.sh mobile/dist/android
pnpm test:mobile:app                                            # 77, on mobile/node_modules

# 7. The web demo the screenshots come from
(cd mobile && pnpm demo:web)                                    # http://127.0.0.1:8799/ and /circle/<address>?bidding

# 8. Scripts: dry runs print every transaction and send nothing
node scripts/local-e2e.mjs
node scripts/deploy.mjs
node scripts/devnet-e2e.mjs
node scripts/devnet-e2e.mjs --sealing tee
node scripts/spike-sealed.mjs
bash scripts/secret-scan.sh

# 9. A whole circle on MagicBlock's validators run locally (10 GB free with LOCAL_ROLLUP_MINUTES=10; see docs/runbook.md)
CHIT_PROGRAM_ID=$ID cargo build-sbf --manifest-path programs/chit/Cargo.toml --features bpf-entrypoint,local-vrf --sbf-out-dir target/e2e
LOCAL_ROLLUP_PRIVATE=1 LOCAL_ROLLUP_VRF=base ../rollup-kit/scripts/local-rollup.sh "$ID=target/e2e/chit.so@$AUTHORITY" -- \
  node scripts/local-e2e.mjs --program "$ID" --authority "$AUTHORITY" --send       # also --sealing commit-reveal; LOCAL_ROLLUP_CRANKER=1 with --crank hydra
```

See [the signed rehearsal](docs/runbook.md#signed-rehearsal-with-live-prices) to run the Rust service, Cloudflare Worker and mobile transaction code against fresh validators.

`$ID` is the address of a throwaway keypair under `target/e2e` (gitignored), and `$AUTHORITY` another throwaway keypair file there: the launcher loads the program with it as the upgrade authority, the only key `init_config` accepts. `local-vrf` is for that local build only: it makes `start` ask the VRF queue the local oracle serves, whose key ships inside `vrf-oracle`. A deployed build asks only MagicBlock's default queue.

`REQUIRE_REAL_DLP=1` makes the tests that need MagicBlock's delegation program fail, rather than skip, when its binary is missing. It is found in `$DLP_SO`, `target/deploy/dlp.so`, `../rollup-kit/target/deploy/dlp.so`, or the globally installed `@magicblock-labs/ephemeral-validator` package (`npm i -g @magicblock-labs/ephemeral-validator`).

`cargo build-sbf` writes a program keypair next to `chit.so` in `target/deploy`. That directory is ignored and nothing reads the file: the program takes its id from `CHIT_PROGRAM_ID` at build time (`programs/chit/build.rs`), and a placeholder nobody holds a key for when it is unset. `pnpm generate:fixtures` rewrites `clients/chit/fixtures/chit.json` after a change to a layout, an error or an instruction; `cargo test --test abi_fixtures` fails while the file is stale.

Every environment variable the service, the Worker, the scripts, the tests and the app read is named in [.env.example](.env.example), with no values. There are no values in this repository.

## How CoinGecko API is used

A circle's contribution is fixed in a unit, not in USDC: "5,000 rupees a round". CoinGecko says what that is in USDC each time a round opens, and whether a second token a circle accepts can be sold for what it claims to be worth.

| Call | By | For |
| --- | --- | --- |
| `GET /simple/price?ids=usd-coin,bitcoin,pax-gold&vs_currencies=usd,inr,ngn` | `chitd` every poll, the Worker at most once a minute | USDC per dollar, rupee, naira, gram of gold and bitcoin |
| `GET /onchain/networks/solana/pools/multi/{pool}?include_composition=true` | `chitd`, the Worker | what a 100 dollar sale of the other token gets: `price * other side / (own side + 100)`, on whichever side of the pool the token sits |
| `GET /onchain/networks/solana/tokens/{mint}/info` | `chitd` hourly, the Worker | the token is refused while its mint can freeze accounts, or the side a sale is paid from holds under 10,000 dollars |

`chitd` makes these through rollup-kit's feed-kit (typed calls, a call budget, a User-Agent, the key in a header) and posts the values into `Ref`, an account that exists only in the rollup. The program refuses a post that moves too far at once (0.5% plus 0.1% a second, never more than 10%), is too uncertain or is not newer than the last. It opens no round on a value older than 300 seconds: when CoinGecko is unreachable, the reporter stops instead of restamping old data, and circles wait.

**The data rule.** CoinGecko's terms allow a cache of at most 24 hours and nothing derived beyond it. So:

* API responses live in memory only: one poll in `chitd`, 60 seconds (units) or 5 minutes (tokens) in the Worker. The practice site separately caches the five conversions at Cloudflare for up to 120 seconds. It never writes prices to local storage, KV or a database.
* Reference values live in `Ref` and `Live`, ephemeral rollup accounts that are overwritten each post and cannot be committed. No price reaches mainnet.
* Mainnet holds only what the circle itself decided: who paid how many atoms, who won at what discount.
* Test fixtures keep the real shape with invented values (`services/chitd/fixtures/*.sample.json`); round 1's one recorded response was replaced.

**Attribution.** "Data by CoinGecko API", linked to https://www.coingecko.com/en/api, on every app screen that shows a price or an amount worked out from one, and on the home screen widget; "On-chain data provided by GeckoTerminal", linked to https://www.geckoterminal.com, wherever the data comes from the `/onchain` endpoints. The Worker's responses and `chitd`'s `/status` carry both as `{ text, url }`. `mobile/core/test/attribution.test.ts` reads the app's screens and fails when one shows a price without the credit.

**Checked against the live API on 10 Dec 2026**, with a key, opt-in and storing nothing: `cargo test -p chitd live -- --ignored` (2 tests, 4 calls: the five unit prices from one `simple/price`, then SKR's token info, top pool and pool composition, which also confirmed the SKR mint the samples use) and `CG_LIVE=1 pnpm --filter chit-worker test live` (2 tests, 5 calls). The Worker's local run used the keyless API once.

Before real money: a contribution in USDC is derived from a CoinGecko price and then settled on. That needs either a second source (Pyth) for the unit prices or an agreement with CoinGecko.

## How Solana Mobile is used

The app started from the Solana Mobile Expo Kit Pinocchio template. Mobile Wallet Adapter connects the Android wallet and signs the weekly proposal. Chit verifies its Ed25519 signature with Solana Kit before sharing. The connected build also signs deposits, joins and scoped session grants. The browser preview offers simulation only.

## How Solana is used

One Pinocchio program, 29 instructions, three kinds of account:

* **Mainnet only**: `Config` (roles, mints, pause bits), `Record` (a wallet's history), `Receipt` (what a wallet moved into and out of a circle), the kit's `Session`, and one SPL token vault per circle and mint, which is its own authority. Tokens never leave mainnet.
* **Delegated** to a MagicBlock ephemeral rollup at `activate`: `Circle` (terms, round, pot and 32 inline seats, 6,000 bytes). Rounds run there in single transactions without fees or wallet prompts; mainnet sees a circle again only when the program commits it, after a settlement, a seat's first withdrawal request of a round and the finish.
* **Ephemeral**, rollup only: the book of bids (one per seat, 1,600 bytes), `Ref` (16 reference slots) and `Live` (the open round's contribution). The Magic program refuses to commit an ephemeral account, so none of them can reach mainnet. A `Book` of the same layout on mainnet holds the bids in local mode only.

**Addresses nobody can block.** Anyone can stop the rollup from ever making an account at an address they can work out in advance: they send it about 0.001 SOL on Solana, and the rollup then refuses to create there. Before round 5 every address Chit's rollup makes was fixed by the circle or the program, and on the local rollup a stranger's lamports stopped `seal` (the book of bids, `Live`, the book's permission), `init_ref` and `schedule` for good, with a circle's stakes locked in it. Now each is made at a nonce its sender picks at random, in the transaction that makes it, and kept by the account that pays for it: the circle (`seal_nonce` for `Live`, the book and its permission, `crank_nonce` for the crank) and the sponsor (`ref_nonce` for `Ref`). Every reader derives the addresses from there; a nonce someone did fund is refused with rollup-kit's `AddressTaken` before anything is made, and the sender tries another.

What the program uses from MagicBlock, all through rollup-kit: delegation on activation; commits on outcomes, never on a timer; a commit with a post-commit action (`request_withdrawal` schedules `pay`); commit and undelegate at the end; ephemeral accounts at creators' nonces; the VRF for the draw, asked for on Solana while the circle is still forming and before it is delegated (inside the rollup a wallet cannot pay the VRF fee), and only on MagicBlock's default queue, so nobody can bring an oracle of their own; a private permission with an empty member list for the bid book; a Hydra crank for `tick` that stops after a set number of runs, the circle its authority, which `finish` cancels. Session keys let the phone wallet sign once on mainnet and then pay, bid and ask for withdrawals in the rollup silently; a withdrawal only ever pays the owner's own associated token account.

**Delegated fee payers.** A delegated account that holds only its rent cannot pay for anything in the rollup (MagicBlock's validators, run locally, refuse its commit with `InsufficientFundsForRent`). Each circle pays for its own commits, `Live`, its book of bids and the book's permission, and its crank; a small `Sponsor` pays for `Ref`. `deploy.mjs` gives the sponsor its first top-up, and `chitd` reads every running circle's and the sponsor's balance in the rollup each pass, tops up any under `TOPUP_BELOW_SOL` with MagicBlock's delegated lamports transfer from the reporter key, and shows the balances on `/status`. On the local rollup a whole circle spent 69,088 to 88,576 lamports of its 0.03 SOL prefund (53,120 of it the book's ephemeral rent; round 3's circles, whose book was delegated, spent 14,064 to 29,456) and the sponsor 35,200 of its 70,400, so neither top-up was needed there; commits were free and a commit with an action cost 6,000, whether the action ran or failed ([docs/cost.md](docs/cost.md)).

**Local mode.** When the configured validator is all zeros nothing is delegated and no MagicBlock call is made, so LiteSVM runs every instruction. Every check runs in both modes; only the CPIs sit behind `config.rollup()`.

**Seeker.** A real circle admits a wallet only with an attested Seeker Genesis Token and no default on its record. The program allows one seat per wallet. The Worker checks token ownership when it attests the wallet. A Genesis Token can move between Seed Vault wallets. The program does not track those transfers or enforce uniqueness across wallets. Verify [Solana Mobile’s example mint](https://docs.solanamobile.com/solana-mobile-stack/seeker-genesis-token) with `SGT_LIVE=1 pnpm --filter chit-worker test live`. This reads public mainnet metadata without a wallet or transaction. Practice circles, on a valueless mint, ask for nothing and write no record. The app has the phone wallet sign and send mainnet transactions with Mobile Wallet Adapter's `signAndSendTransactions`, the method every Mobile Wallet Adapter 2.0 wallet offers.

## Built from 1 Dec 2026

All of this repository was written in the hackathon window: the first commit is from 9 Dec 2026 and `git log` has every step.

* 9 Dec (round 1): the program and its LiteSVM suites, the property test, the TypeScript client and its fixtures, `chitd`, the Worker, the app's logic and screens, a mutation pass over the program (67 of 67 mutations caught).
* 10 Dec (round 2): rollup-kit's round-2 additions adopted (typed CoinGecko calls, one reporter loop, message signing, the bounded crank, compute-budget helpers); delegated fee payer top-ups; `scripts/local-e2e.mjs`; live checks of every CoinGecko shape; the other token priced on its own side of its pool; every bid kept on the phone and the privacy wording corrected; the app installed, type-checked and bundled, with the peer packages Privy needs; attribution with a test; the Worker run locally; the screenshots.
* 10 Dec (round 3): the app moved onto Solana Mobile's official `expo-kit-pinocchio` template (above), with the Privy wiring of `sample-expo-kit-privy`; its dependencies are the template's, `@solana/kit` 8 among them. The whole circle ran on MagicBlock's validators locally, in all three modes. What the runs found and was fixed: `start` now refuses any VRF queue but MagicBlock's default (from the round-2 review), and since no local oracle serves that queue, a `local-vrf` build for local runs only; `seal` lists the book's permission writable only in a Tee circle, because the rollup refused the commit and reveal one; the script reads the rollup's quoted error codes. The costs, latencies, crank cadence and what the private rollup's door hides are in [docs/cost.md](docs/cost.md).

* 11 Dec (round 4): rollup-kit's round-4 changes adopted (a crank's first run one interval out, error codes as numbers, `init_config` only from the program's upgrade authority). In a rollup the book of bids is now an ephemeral account, which the Magic program refuses to commit, so no bid can reach Solana whatever the validator or the program commits: a local spike (`scripts/spike-autocommit.mjs`) showed MagicBlock's validator does not commit a delegated account on its own timer, but the delegation program documents that it may. The app now has the phone wallet sign and send mainnet transactions, the method every Mobile Wallet Adapter 2.0 wallet must offer. `@solana/kit` 8.6.0 everywhere, and the app's kit override is gone. On the local rollup: what a failed `pay` action leaves behind (the commit still lands, the amount stays owed, anyone's `pay` sends it once the account can take it; `chitd` now repeats a pay only every 10 minutes), that the VRF fee is not returned (it pays the oracle), and the crank's cadence. Costs and timings in [docs/cost.md](docs/cost.md).

* 11 Dec (round 5): rollup-kit's round-5 changes adopted: the app hands mainnet transactions to the kit's `sendWithWallet` (its own copy deleted), `chitd`'s `/healthz` waits twice `POST_WHEN_AGE_S`, the script reads the committor's transactions with the kit's `fetchTx`. On the local rollup a stranger's lamports, sent on Solana to an address before the rollup made an account there, stopped `seal` (the book of bids, `Live`, the book's permission), `init_ref` and `schedule` for good, and with `seal` a circle's stakes; every one of those accounts is now made at a nonce its parent keeps, and the stranger's lamports change nothing ("Addresses nobody can block"). A way out: `finish` unwinds a circle whose next step is a period, and at least a day, late. `finish` cancels the crank, whose authority is now the circle, so it stops and its rent comes back. The crank's `tick` waits for the lamports a settlement's commit needs instead of failing until Hydra parks it. The app signs every rollup step with a session key that works, renewing it first when it ran out; its "Open the circle's accounts" step had named the wallet as a signer.

It is built on [rollup-kit](../rollup-kit), a sibling repository written in the same window, whose pieces were lifted from Equinox v2, which predates it.

## What is verified and what is not

On 13 Dec 2026 the [signed rehearsal](docs/runbook.md#signed-rehearsal-with-live-prices) passed all 65 checks for a three-member auction. The Rust reporter posted five live CoinGecko rates to an ephemeral account. The connected Worker accepted a signed device registration while the grant was active and rejected it after revocation. The phone transaction code recovered a member’s seat and grant, committed a discount and revealed the saved bid.

A frozen token account caused an automatic withdrawal payment to fail. The commitment landed, the vault balance stayed unchanged, and two retries after thaw paid the member exactly once. The restarted keeper found the circle, closed it and paid all three members. The three wallets held 300,000,000 test-token atoms in total, the vault held zero and all three records showed three on-time rounds. The test used local validators, disposable wallets, test tokens and synthetic admission records.

The separate practice run passed all 18 checks. One organiser created the circle through the mobile transaction code. Four temporary bot wallets joined, deposited and bid. The scheduler handled the draw, activation, sealing, crank and payouts without the organiser intervening. All five rounds committed a single winner each. The five wallets recovered all 550,000,000 practice atoms between them and no repayment record was created.

The [hosted practice check](deploy/cloudflare/verify.mjs) exercised five live rates, a stale response, recovery, five rounds, payout totals, animation controls, direct links and independent browser profiles. The local browser run also checked the three-seat draw and replay at widths from 320 to 1280 pixels. The Worker’s read-only integration checks passed against CoinGecko and Solana Mobile’s documented sample mint.

On 12 Dec 2026 the program suite passed 135 tests against the built SBF with the real delegation program required. Service tests passed 43, client tests 65, Worker tests 44 and mobile logic 72 on each install. The 40 ABI fixtures now include a first guarantee bound to the reviewed member and a separate top-up. LiteSVM checks that changing the seat’s occupant or repeating the first guarantee leaves the vault unchanged. The service tests include a mock RPC receiving all four bots’ funded joins. Both devnet modes were dry runs. All four read-only CoinGecko integration tests passed, two in the service and two in the Worker. Headless Chrome completed both a five-seat auction and a three-seat draw with `pnpm test:browser`. It verified unique winners, exact totals, mid-bid recovery and replay in the web export and the extracted offline archive. Local Android JavaScript and demo web exports passed the bundle scan.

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
| The app compiles and bundles | In `mobile/`: `pnpm install`, `pnpm typecheck` (0 errors), the template's `pnpm lint:check` (0 problems) and `pnpm format:check` (clean), `pnpm export:android` (3,976 modules, a 6 MB bundle; the app's install holds one `@solana/kit`, 8.6.0, with no override) and, on 10 Dec, the web demo's export (1,207 modules) |
| No key in a client bundle | `bash scripts/bundle-scan.sh mobile/dist/android` (and `mobile/dist/web`): none of the 41 names in `.env.example`, no CoinGecko key, keypair array, base58 secret key, PEM key or service account key. The scan flags planted fakes of each shape |
| No private material in the tree | `bash scripts/secret-scan.sh` |
| Lints | `cargo clippy -p chit -p chitd -p probe --all-targets --features chit/runtime-tests`: no warnings |
| A whole circle on MagicBlock's own validators: VRF draw, delegation, the sealed book of bids in the rollup only and behind the private rollup's door, three rounds, a withdrawal and its post-commit action, one whose action fails and its retry, the finish, payouts, records, close; since round 5 a stranger who funds on Solana, before each create, the old fixed addresses and the address at a nonce it saw, refused with `AddressTaken` and then made at a fresh nonce, and the crank cancelled at the finish with its rent back | `rollup-kit/scripts/local-rollup.sh` running `scripts/local-e2e.mjs --send`, the program built with `local-vrf`: round 5 (11 Dec, at `1e0c7e8`), 48 of 48 (`--sealing tee`), 44 of 44 (`--sealing commit-reveal`), 54 of 54 (`--sealing tee --crank hydra` with `LOCAL_ROLLUP_CRANKER=1`) and 50 of 50 (`--sealing commit-reveal --crank hydra`); before the round-5 fix (`target/e2e/r5-before/probe.mjs`, the program at `6097a43`) the stranger's lamports stopped `init_ref`, `seal` (book, `Live`, permission) and `schedule`, each refused with `0x6b0a`. Round 4: 43 of 43 checks (`--sealing tee`, at `c79277a`), 42 of 42 (`--sealing commit-reveal --crank hydra` with `LOCAL_ROLLUP_CRANKER=1`, at `7332c88`), 46 of 46 (`--sealing tee --crank hydra`, at `ef8dcde`) and 39 of 39 (`--sealing commit-reveal`, at `bf19c06`); on 10 Dec (round 3, at `4b1120d`) 33 of 33, 29 of 29 (`--sealing commit-reveal`) and 34 of 34 (`--crank hydra`). Local, not devnet. The commands are in [docs/runbook.md](docs/runbook.md), the numbers in [docs/cost.md](docs/cost.md) |
| On that local rollup: a commit lands on mainnet 0.1 to 0.4 s after the rollup transaction; the `pay` action runs (0.2 to 0.3 s) and a second `pay` by hand pays nothing more; an action that fails (a frozen token account) does not stop its commit, which MagicBlock's committor sends again alone (0.6 s), pays nothing and leaves the amount owed, and one `pay` after the thaw sends it exactly once; the book of bids is never on Solana, with bids in it or not; the 500,000 lamport VRF fee pays the oracle and nothing comes back; the crank runs first one interval after `schedule`, then once an interval; the circle is both the fee payer and the committed account; settlement commits cost it 0 lamports and a commit with an action 6,000; a session key that never held a lamport bids; the VRF callback draws on Solana 0.4 s after `start`; no randomness can be asked for once the circle is delegated; Hydra ticks every 200 rollup slots (10 s) with nobody sending anything; nobody, the bidder included, reads the sealed book or a bid's amount through the door | the same runs; each is a check or a measured note in the script's output |

### Public devnet evidence · 13 December 2026

[Chit on devnet](https://explorer.solana.com/address/88bkScXT2iBrrxqXhAREdpYgS3wCRhqQ1saKTsuYZvyx?cluster=devnet) passed 134 deployment checks. Three wallets completed three commit-and-reveal rounds on MagicBlock devnet-as. The live reporter, VRF draw, scheduled crank and a failed payout were exercised. The payment action encountered a frozen test account. The receipt remained unpaid until recovery. Every practice token returned to a member and the [circle and vault closed](https://explorer.solana.com/tx/5W9yz6ZFBDR8JevfvsbWjoJLLgv3z1cqx1ErbAtrGyWg5P5TSwmpygmbKtfAQbgJUB1N5mkaAoEi899ycCwtyADM?cluster=devnet). The reporter ran only for the rehearsal. The hosted TEE was outside this run.

Still to verify

* Public commit costs beyond the free allowance and sustained operation across validator restarts.
* The private rollup on MagicBlock's TEE endpoint. Locally, Chit's sealed book was unreadable to every wallet through the query filtering service, but the run read results from the rollup's own port, which the real private rollup keeps inside a TEE: that the operator cannot read the book is unshown. `CommitReveal` circles need nothing from it.
* Ephemeral accounts across a rollup restart: if they are dropped, so are an open round's bids (never published), and `seal` makes the book again at a fresh nonce, `init_ref` `Ref` too (the program's side is LiteSVM tests). A restart that drops some but not others leaves a crank whose `tick` names accounts that are gone: it fails until Hydra parks it, its rent lost, and `schedule` makes a new one; `chitd` reads `Ref`'s nonce only when it starts.
* The way out on a rollup: the unwind needs a circle stalled for at least a day, which a local run cannot wait for, so it ran in LiteSVM only (its commit, undelegation and crank cancel are `finish`'s, which did run on the local rollup).
* `COMMIT_RESERVE` (0.001 SOL) is MagicBlock's documented price of a paid commit, not a measured one: every local commit was free, and draining a circle's 0.03 SOL on a local rollup takes spending no instruction does, so the crank's wait at the reserve ran in LiteSVM only.
* The phone wallet's sign-and-send on a Seeker: what a real wallet answers, and whether one without `sign_and_send_transactions` answers "method not found" (-32601), as the protocol library would report it.
* `chitd` login against the hosted private rollup, plus automatic top-ups and push delivery on devnet.
* Deployment of the connected Worker, delivery through Firebase, and a holder signing to attest their Seeker Genesis Token. The public practice site uses a separate Worker.
* The connected Android app still needs a signed release and testing on a physical device. Mobile Wallet Adapter through `@wallet-ui/react-native-kit`, Privy's sign-in (Solana login and embedded wallets are still switched off in the Privy dashboard, and `in.ansht.chit` is not yet an allowed native app id), the session key on Hermes, the camera, notifications and the widget have never executed. The widget task handler and pin action are registered in code. Verification needs Android.


Regulation: chit funds are regulated in India (state sanction, caps on the discount). This ships as a tool for private groups; take advice before any launch there.

## Layout

```
programs/chit/     src/{lib,state,error,config,circle,round,custody,sealed,session,reference,record}.rs
                   tests/{common,runtime_circle,runtime_round,runtime_default,runtime_custody,
                          runtime_reference,runtime_rollup,runtime_property,runtime_cu,abi_fixtures}
clients/chit/      src/{constants,pda,accounts,instructions,errors,math}.ts  test/  fixtures/chit.json
services/chitd/    src/{main,config,ix,reporter,scheduler,runner,bots,push,tee,status,live}.rs  fixtures/  deploy/
worker/            src/{index,auth,coingecko,push,sgt}.ts  test/  wrangler.jsonc
mobile/            the expo-kit-pinocchio template: src/app/ (routes)  src/lib/  src/widgets/  core/ (logic and its tests)
                   demo/ (the web demo)  metro.config.js  app.json  eas.json  README.md
scripts/           {browser,lib,deploy,local-e2e,devnet-e2e,private-book,spike-sealed,spike-autocommit}.mjs  mutate.py  mutate-chitd.py  secret-scan.sh  bundle-scan.sh
spikes/probe/      not Chit: the small program spike-autocommit.mjs drives (does the rollup commit on its own?)
docs/              architecture.md  cost.md  runbook.md  screenshots/
```

Licence: Apache-2.0.

### Private CI

GitHub Actions checks out [rollup-kit](https://github.com/Ansh-699/rollup-kit) as a sibling directory at `8ee6af97ba10b9f2fcca111fc0630cd52971e1ca`. The repository secret `ROLLUP_KIT_SSH_KEY` holds a dedicated read-only key. To reproduce locally, clone the kit beside this project, check out the pinned revision and run `pnpm install --frozen-lockfile` in the kit first.

The practice APK uses the unchanged web client at `4c217c6103290fd692b6999d3050cae23ed1667e`. The newer kit adds a Rust check for the live reporter.
