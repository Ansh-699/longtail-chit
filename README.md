# Chit

A savings circle for Android (Solana Seeker) whose rounds are sealed-bid auctions.

Members pay a fixed contribution each period into a vault the program holds. Each round, members who want the pot bid a discount in secret. The largest discount wins the pot less the discount, and the discount is shared among the others. Each seat wins once. A circle is denominated in a unit CoinGecko prices (dollars, rupees, naira, a gram of gold, bitcoin) and paid in USDC.

It is the same arrangement as a chit fund, a tanda or an esusu, with three things a group chat cannot give: the money sits in a program and not with the organiser, no member can read another's bid, and every wallet leaves with a repayment record. What stays secret is the amount: that a member sent a bid is visible to anyone who lists their wallet's rollup transactions, so Chit does not promise to hide who bid or how many (see "Sealed bids" in [docs/architecture.md](docs/architecture.md)).

This repository is the Seeker entry of the Long Tail build. Nothing here has touched devnet or mainnet: there were no keys this round. What is proven is proven locally, and the table below says by which command.

| Part | Path | State |
| --- | --- | --- |
| Program (Pinocchio, `no_std`, on rollup-kit) | `programs/chit` | Built for SBF; every instruction runs in LiteSVM |
| TypeScript client | `clients/chit` | Reproduces the program's fixtures byte for byte |
| Service `chitd` (Rust, on feed-kit) | `services/chitd` | Decisions unit-tested; the RPC loops are compiled only |
| Worker (Cloudflare) | `worker` | Handlers tested with fakes; never deployed |
| App logic | `mobile/src` | Type-checked and tested without Expo |
| App screens (Expo Router) | `mobile/app`, `mobile/lib`, `mobile/widgets` | Written by hand; not installed, type-checked, built or run |
| Scripts | `scripts` | Dry runs execute; `--send` has never run |

## How it works

```
Phone (Expo)  --wallet (MWA)-->  mainnet: Config, Record, Receipt, Session, vaults
   |  session key                mainnet <-> rollup: Circle, Book (delegated)
   +--rollup transactions----->  rollup: tick, bids, credits; Ref, Live (ephemeral)
   +--HTTPS--> Worker: unit prices, Genesis Token attestation, push registration
chitd  --> rollup: post_ref, credit, a tick when the crank is late; mainnet: pay, record
Hydra crank --> rollup: tick(circle)
```

1. The organiser creates a circle (unit, contribution, period, seats, auction or lottery). Members scan its QR code and join with one mainnet transaction: the stake, a first deposit and a session key.
2. When the circle is full, MagicBlock's VRF draws the order seats win in when nobody bids, and the circle and its bid book are delegated to the rollup.
3. Each round a crank opens the round: the contribution is fixed from the unit's price and debited from each seat's balance.
4. Members bid a discount. In a `Tee` circle the bid is a plain number in a book with a private permission and no members. In a `CommitReveal` circle it is a hash, revealed in the last quarter of the window.
5. The crank settles: the winner, the payout, the dividends, and one commit of the circle to mainnet. The book is emptied; losing bids are never copied anywhere.
6. A withdrawal is a rollup request whose commit carries an action that pays the member's own token account on mainnet. Anyone can send that payment again if the action is dropped.
7. After the last round the stakes and held payouts are released, the circle returns to mainnet, and each seat is folded into its wallet's record.

**A member who does not pay.** Unpaid at the end of a round, a seat pays the contribution and a late fee from its stake, then from the part of a won payout still held back, then from its guarantor. If that is not enough and the seat has not won yet, it wins this round at the largest discount and the whole payout is held to pay its remaining rounds, so no refund path is needed. If it has already won, it defaults: the pot is short by what was missing, and the default goes on the wallet's record.

**The money invariant.** Per token, after every instruction: balances + held payouts + stakes + guarantees + pot + remainder = credited deposits - withdrawals. `tests/runtime_property.rs` walks random histories and checks after every step that each vault holds exactly what the circle owes, and that both are empty at the end.

More in [docs/architecture.md](docs/architecture.md); costs in [docs/cost.md](docs/cost.md); operations in [docs/runbook.md](docs/runbook.md).

## Setup

rollup-kit must sit beside this repository (`../rollup-kit`): the program, the service and the client depend on it by path.

```sh
export CARGO_INCREMENTAL=0
export PATH="$HOME/.local/share/solana/install/active_release/bin:$PATH"

# The program (same command shape as Equinox)
cargo test -p chit --lib                                        # 37: the settlement maths on the host
cargo build-sbf --manifest-path programs/chit/Cargo.toml --features bpf-entrypoint --sbf-out-dir target/deploy
cargo test -p chit --features runtime-tests                     # 110 in all, against the built chit.so

# The service
cargo test -p chitd                                             # 33
cargo clippy -p chit -p chitd --all-targets --features chit/runtime-tests

# TypeScript: build rollup-kit's dist/ first (pnpm install in ../rollup-kit)
pnpm install
pnpm -r typecheck
pnpm -r test                                                    # client 50, worker 43, app logic 41
node scripts/devnet-e2e.mjs                                     # dry run: prints the plan, sends nothing
bash scripts/secret-scan.sh
```

`pnpm generate:fixtures` rewrites `clients/chit/fixtures/chit.json` after a change to a layout, an error or an instruction; `cargo test --test abi_fixtures` fails while the file is stale.

`cargo build-sbf` writes a program keypair next to `chit.so` in `target/deploy`. That directory is ignored and nothing reads the file: the program takes its id from `CHIT_PROGRAM_ID` at build time (`programs/chit/build.rs`), and a placeholder nobody holds a key for when it is unset.

The two delegation tests that run against the real delegation program look for its binary in `$DLP_SO`, then `target/deploy/dlp.so`. Without it they print a notice and pass; the mock runs the same checks either way.

Toolchain: `toolchain/runtime.env`. Everything ran with cargo-build-sbf 4.5.0 and platform-tools v1.57; Equinox's pins (4.1.0, v1.54) were not tried here.

Environment variable names for the service, the Worker and the scripts are in `.env.example`. There are no values in this repository.

## How CoinGecko API is used

A circle's contribution is fixed in a unit, not in USDC: "5,000 rupees a round". CoinGecko says what that is in USDC each time a round opens, and whether a second token a circle accepts can be sold for what it claims to be worth.

| Call | By | For |
| --- | --- | --- |
| `GET /simple/price?ids=usd-coin,bitcoin,pax-gold&vs_currencies=usd,inr,ngn` | `chitd` every poll, the Worker at most once a minute | USDC per dollar, rupee, naira, gram of gold and bitcoin |
| `GET /onchain/networks/solana/pools/multi/{pool}?include_composition=true` | `chitd`, the Worker | what a 100 dollar sale of the other token gets: `price * quote / (base + 100)` |
| `GET /onchain/networks/solana/tokens/{mint}/info` | `chitd` hourly, the Worker | the token is refused while its mint can freeze accounts or the pool's quote side is under 10,000 dollars |

`chitd` posts the values into `Ref`, an account that exists only in the rollup. The program refuses a post that moves too far at once (0.5% plus 0.1% a second, never more than 10%), is too uncertain or is not newer than the last. It opens no round on a value older than 300 seconds: when CoinGecko is unreachable, the reporter stops instead of restamping old data, and circles wait.

**The data rule.** CoinGecko's terms allow a cache of at most 24 hours and nothing derived beyond it. So:

* API responses live in memory only: one poll in `chitd`, 60 seconds (units) or 5 minutes (tokens) in the Worker. Nothing is written to disk, KV or a database.
* Reference values live in `Ref` and `Live`, ephemeral rollup accounts that are overwritten each post and cannot be committed. No price reaches mainnet.
* Mainnet holds only what the circle itself decided: who paid how many atoms, who won at what discount.
* The app and the widget show "Powered by CoinGecko" wherever a price is shown; the Worker's responses and `chitd`'s `/status` carry it.

Before real money: a contribution in USDC is derived from a CoinGecko price and then settled on. That needs either a second source (Pyth) for the unit prices or an agreement with CoinGecko.

One response was recorded from the keyless public API (`services/chitd/fixtures/simple_price_units.json`, 9 Dec 2026) and both the Rust and the TypeScript side are tested on it. The onchain endpoints answer 401 without a key, so their fixtures are hand-written from the documented shape and say so in their names.

## How Solana is used

One Pinocchio program, 29 instructions, three kinds of account:

* **Mainnet only**: `Config` (roles, mints, pause bits), `Record` (a wallet's history), `Receipt` (what a wallet moved into and out of a circle), the kit's `Session`, and one SPL token vault per circle and mint, which is its own authority. Tokens never leave mainnet.
* **Delegated** to a MagicBlock ephemeral rollup at `activate`: `Circle` (terms, round, pot and 32 inline seats, 6,000 bytes) and `Book` (one bid per seat). Rounds run there in single transactions without fees or wallet prompts; mainnet sees a circle again only when the program commits it, after a settlement, a withdrawal request and the finish.
* **Ephemeral**, rollup only: `Ref` (16 reference slots) and `Live` (the open round's contribution).

What the program uses from MagicBlock, all through rollup-kit: delegation on activation; commits on outcomes, never on a timer; a commit with a post-commit action (`request_withdrawal` schedules `pay`); commit and undelegate at the end; ephemeral accounts; the VRF for the draw; a private permission with an empty member list for the bid book; a Hydra crank for `tick`. Session keys let the phone wallet sign once on mainnet and then pay, bid and ask for withdrawals in the rollup silently; a withdrawal only ever pays the owner's own associated token account.

**Local mode.** When the configured validator is all zeros nothing is delegated and no MagicBlock call is made, so LiteSVM runs every instruction. Every check runs in both modes; only the CPIs sit behind `config.rollup()`.

**Seeker.** A real circle admits a wallet only with an attested Seeker Genesis Token and no default on its record: one device, one seat. The Worker checks the token off chain and the attester key writes it with `attest`. Practice circles, on a valueless mint, ask for nothing and write no record.

## What is verified and what is not

Verified means a command ran here and passed on 9 Dec 2026.

| Claim | How it was checked |
| --- | --- |
| The settlement maths: dividend split without losing an atom, forced win, default waterfall, holdback release, the ledger identity | `cargo test -p chit --lib`: 37 host tests |
| Every instruction and its refusals, in local mode, on the built `chit.so` | `cargo test -p chit --features runtime-tests`: circle 18, round 16, default 10, custody 6, reference 4 |
| The vaults cover every claim across random histories, with late commits and rollup resets, and end empty | `--test runtime_property`: 10 seeds, 63 rounds settled, 26 forced wins, 6 defaults |
| The rollup-mode paths are well-formed: delegation, ephemeral accounts, commits, the pay action, undelegation, the VRF request and its callback, the permission, the crank | `--test runtime_rollup`: 14 tests. Delegation also against the real delegation program binary (sha256 `2d6b859d…1718`, from MagicBlock's validator repository); everything else against rollup-kit's mocks, each Magic call compared with the official crate's bytes |
| `tick` fits a crank's 200,000 units and `pay` an action's 120,000, at 32 seats | `--test runtime_cu`: 3 tests; numbers in `docs/cost.md` |
| The TypeScript client matches the program | `--test abi_fixtures` writes 35 accepted instructions, 7 live accounts, layouts, PDAs and maths vectors; `pnpm --filter chit-client test`: 50 |
| The tests have teeth | `python3 scripts/mutate.py`: 67 one-line mutations of the program (a dropped check, a flipped condition), each rebuilt and run against the suites. 67 of 67 made a test fail, after a first pass found four gaps and one check that could not fail |
| `chitd`'s decisions | `cargo test -p chitd`: 33, on recorded and hand-written fixtures and on the program's own account bytes |
| The Worker's handlers | `pnpm --filter chit-worker test`: 43, with a fake fetch, clock, KV and chain |
| The app's logic | `pnpm --filter chit-mobile-core test`: 41 |

Not verified, because it needs devnet, a key or a device:

* Everything the real Magic program does with what it is sent: that a commit lands, that the `pay` action runs, what a failed action leaves, what commits cost. The circle pays its own commit fees and is both fee payer and committed account in one call; whether the real program accepts that was not tested.
* The private rollup, all of it: that a sealed book cannot be read, that a non-member's `tick` still settles it, that nothing of it reaches mainnet. `scripts/spike-sealed.mjs` asks those questions and has not run. Until it passes, `CommitReveal` is the mode to ship; it needs nothing from the private rollup.
* The VRF callback as the real program sends it (the test delivers it with signature checks off), the Hydra crank firing, ephemeral accounts in a real rollup and across a restart.
* `chitd`'s loops (`runner.rs`, `main.rs`) against a cluster; its login against the real private rollup endpoint; CoinGecko's onchain endpoints with a key.
* The Worker deployed; Firebase; the two addresses that identify a Seeker Genesis Token (`worker/src/sgt.ts`), which are from memory of Solana Mobile's documentation.
* The app's screens: not installed, type-checked, built or run. Mobile Wallet Adapter, Privy's sign-in (the hook's arguments are written from memory of its documentation), the camera and notifications have never executed. The widget is a component only: it is not registered with a task handler and nothing saves the data it shows. Dependency versions are the registry's latest on 9 Dec 2026 and were not installed together.
* `.github/workflows/ci.yml`: never run.

Regulation: chit funds are regulated in India (state sanction, caps on the discount). This ships as a tool for private groups; take advice before any launch there.

## Layout

```
programs/chit/     src/{lib,state,error,config,circle,round,custody,sealed,session,reference,record}.rs
                   tests/{common,runtime_circle,runtime_round,runtime_default,runtime_custody,
                          runtime_reference,runtime_rollup,runtime_property,runtime_cu,abi_fixtures}
clients/chit/      src/{constants,pda,accounts,instructions,errors,math}.ts  test/  fixtures/chit.json
services/chitd/    src/{main,config,ix,reporter,scheduler,runner,bots,push,tee,status}.rs  fixtures/  deploy/
worker/            src/{index,auth,coingecko,push,sgt}.ts  test/  wrangler.jsonc
mobile/            src/{model,chain,session,wallet,tee,push,worker}.ts  src/test/
                   app/  lib/  widgets/  app.json  eas.json
scripts/           {lib,deploy,devnet-e2e,spike-sealed}.mjs  mutate.py  secret-scan.sh
docs/              architecture.md  cost.md  runbook.md
```

Licence: Apache-2.0.
