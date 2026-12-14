# Architecture

"Mainnet" in this file means Solana, the base layer, as opposed to the rollup. The only deployment is on Solana devnet, with test tokens that have no value. [runbook.md](runbook.md#the-devnet-deployment-14-dec-2026) lists its addresses.

## What runs where (devnet, 14 Dec 2026)

```
Android app --wallet (Mobile Wallet Adapter)--> Solana devnet: join + deposit + open_session in one approval; return funds
            --session key (24 h, on the phone)--> rollup devnet-as: place_bid, reveal_bid, pay_due, request_withdrawal
            --HTTPS--> chit.ansht.in   (site Worker): POST /v1/faucet, GET /v1/units
            --HTTPS--> api.ansht.in/chit (chitd):     GET /status: the open table, the bots, the price feed
Website (read-only, no wallet) --browser--> chitd /status, Solana devnet RPC, the rollup's RPC
chitd on a VM, service key --> Solana devnet: create_circle, start, activate, top-ups, pay, close_circle (a daily lamport budget)
                           --> rollup: post_ref, seal, credit, schedule, a late tick, finish
         two bot keys      --> Solana devnet: join + deposit, close_receipt; rollup: bids and reveals
MagicBlock                 --> VRF oracle: on_draw on Solana; Hydra crank: tick in the rollup; committor: commits to Solana
Faucet key (site Worker)   --> Solana devnet: SOL and test tokens to a new wallet, counted in the FaucetLedger Durable Object
```

One person and two bots sit at a hosted table: three seats, three rounds of 120 s, bids sealed by commit and reveal, about seven minutes from the join to the last payout. The app's transaction code ran this from a script on 14 Dec 2026. The README lists the transactions and says how far the Android build itself has been run.

## Layers

| Layer | What lives there | Why |
| --- | --- | --- |
| Mainnet | tokens (one vault per circle and mint), `Receipt`, `Record`, `Session`, `Config` | custody and anything permanent |
| Rollup, delegated | `Circle` | a round is many small writes: pay, bid, tick. They cost nothing there and need no wallet prompt |
| Rollup, ephemeral | the book of bids, `Ref`, `Live` | bids and reference values from CoinGecko, which must never be committed: the Magic program refuses to commit an ephemeral account |

The rollup holds a ledger, never tokens. `request_withdrawal` moves a balance into `seat.withdrawn`; mainnet's `pay` sends `owed - receipt.paid` out of the vault, reading the circle as mainnet has it: the last committed state. So mainnet pays only what a commit says, and a rollup that lost state can at worst delay a payment, not double it.

## Accounts

All `repr(C)`, padded by hand, with rollup-kit's header (`disc [8], version, bump`). Sizes are fixed by compile-time assertions in `state.rs`.

| Account | Seeds | Bytes | Layer |
| --- | --- | ---: | --- |
| `Config` | `"config"` | 272 | mainnet |
| `Sponsor` | `"sponsor"` | 24 | delegated at `init_config`; pays the rent of `Ref` and keeps its nonce (`ref_nonce`) |
| `Record` | `"record", wallet` | 96 | mainnet |
| `Receipt` | `"receipt", circle, wallet` | 112 | mainnet |
| `Session` (rollup-kit) | `"session", owner, key` | 104 | mainnet |
| vault | `"vault", circle, mint` | 165 | mainnet, an SPL token account that is its own authority |
| `Circle` | `"circle", organiser, id u64 LE` | 6,000 | delegated at `activate` |
| `Book` | `"book", circle` | 1,600 | mainnet, never delegated: the bids in local mode, kept empty after `close_circle` |
| `Book` (the bids) | `"bids", circle, seal_nonce` | 1,600 | ephemeral, made by `seal`: the bids in a rollup |
| `Ref` | `"ref", ref_nonce` | 1,040 | ephemeral, made by `init_ref` |
| `Live` | `"live", circle, seal_nonce` | 64 | ephemeral, made by `seal` |
| the crank (Hydra's) | `"crank", circle, CRANK_SEED` ending with `crank_nonce` | 422 | ephemeral, made by `schedule` |

`Circle` is a 368-byte header and 32 seats of 176 bytes. The header keeps `seal_nonce` and `crank_nonce` (round 5), the last seeds of what the rollup made for it. A seat holds its member, its guarantor, and per token: free balance, deposits credited so far, total withdrawn, held payout and the slice released each round; then stake, unused guarantee, and its counters.

`Ref` has 16 slots of a rollup-kit `Slot` (value, confidence, publish time, sequence) and a flags byte. Slots 0 to 13 price units in USDC per unit; 14 and 15 price the config's two other tokens in atoms of token 0 per atom. All at 12 decimals.

Each alternate price slot belongs to one mint. Existing circles store both the original mint and its slot, so assigning a different token to that slot could price deposits incorrectly. The admin can assign an empty slot once. The program refuses prices for empty slots and rejects clearing, replacing or swapping assigned mints. To stop accepting an alternate token, use the reporter’s refuse flag or let the price expire.

## Instructions

| Op | Name | Layer | Signer | What it does |
| ---: | --- | --- | --- | --- |
| 0, 1 | `init_config`, `set_config` | mainnet | admin | roles, mints, pause bits. The validator is fixed at init. Each alternate mint is fixed once assigned |
| 2 | `attest` | mainnet | attester | writes a wallet's Genesis Token into its `Record`, creating it |
| 3 | `create_circle` | mainnet | organiser | `Circle`, `Book`, vaults; terms validated; 0.03 SOL prefund in rollup mode |
| 4 | `join` | mainnet | wallet | first free seat, stake into the vault, `Receipt`. Real circles need a record with a Genesis Token and no default |
| 5 | `guarantee` | mainnet | guarantor | a non-member stands behind one seat while the circle forms |
| 6 | `leave` | mainnet | wallet | while forming: refund everything, free the seat |
| 7 | `start` | mainnet | anyone | full, or past the fill deadline with three seats: asks the VRF for the draw, on MagicBlock's default queue only (`Cuj97gg…`; any other is refused, since whoever runs a queue's oracle knows its randomness first). Chit's only randomness request, made on Solana before the circle is delegated |
| 8 | `on_draw` | mainnet | VRF identity | Fisher-Yates shuffle of the occupied seats |
| 9 | `activate` | mainnet | anyone | round 1 may open; delegates `Circle` |
| 10 | `deposit` | mainnet | wallet | tokens into the vault, `receipt.deposited` up. Works while delegated |
| 11, 12 | `open_session`, `close_session` | mainnet | wallet | rollup-kit session with bits pay, bid, withdraw |
| 13, 14 | `init_ref`, `post_ref` | rollup | reporter | create `Ref` at a nonce the sponsor keeps (a second only once the first is gone), and write it under rollup-kit's move cap |
| 15 | `seal` | rollup | anyone | creates `Live` and the book of bids at a nonce (both ephemeral, the circle paying), and in a `Tee` circle the book's private permission with no members in the same transaction; writes the nonce into the circle. Runs again only while what it made is not all there (a rollup restart dropped it), then at a fresh nonce. The permission account is listed writable only in a `Tee` circle: the rollup refuses a transaction whose non-delegated writable account stays unchanged |
| 16 | `credit` | rollup | anyone | `bal += receipt.deposited - seat.credited` |
| 17 | `pay_due` | rollup | member or session | pays this round by hand, with the late fee after `on_time` |
| 18 | `place_bid` | rollup | member or session | a discount (`Tee`) or its commitment (`CommitReveal`); writes only `Book` |
| 19 | `reveal_bid` | rollup | member or session | `CommitReveal`, last quarter of the window |
| 20 | `tick` | rollup | none | opens the round when due, settles it when its window is over, commits after settling. The crank's form waits, changing nothing, on a stale value and on a circle that holds less than its rent and `COMMIT_RESERVE` for the commit |
| 21 | `request_withdrawal` | rollup | member or session | `bal` down, `withdrawn` up; a seat's first request of the round commits with an action that calls `pay`, later ones that round go with the next commit |
| 22 | `finish` | rollup | anyone | after the last round, or once the circle has stalled (the way out, below): everything becomes withdrawn; the book is emptied; the crank is cancelled; commit and undelegate the circle |
| 23 | `pay` | mainnet | anyone | pays what the committed circle owes a receipt, into the wallet's own associated token account |
| 24 | `record` | mainnet | anyone | folds a closed circle's seat into its wallet's `Record`, once |
| 25, 26 | `close_circle`, `cancel` | mainnet | organiser, anyone | return rent, keeping the book empty so the address never holds another circle; a circle that never filled refunds every receipt |
| 27 | `schedule` | rollup | anyone | the Hydra crank that calls `tick`, its seed ending with a nonce the circle keeps, the circle its authority; one at a time |
| 28 | `close_receipt` | mainnet | wallet | returns a receipt's rent once nothing can be owed on it |

Errors are `0x7000..0x7018`; rollup-kit's `0x6B00..0x6B0A` pass through (`0x6B0A`, `AddressTaken`: someone funded the address at that nonce; send again with another). `clients/chit/src/errors.ts` has a sentence for each.

## First guarantee

Opcode 5 accepts the original `seat: u8` and `amount: u64` fields. The mobile client appends the 32-byte public key of the member reviewed in the invitation. In that form, the program checks that the selected seat is active, its member still matches and its guarantor is empty before creating a receipt or transferring tokens. An approval cannot follow a new occupant into the same seat, and repeating it while a guarantee exists cannot top it up. Older program builds reject the extra bytes. The app never retries using the shorter payload.

The shorter payload remains available to clients intentionally guaranteeing a seat by index or adding to an existing guarantee. It does not bind the member. The mobile flow uses the extended form only. `runtime_circle.rs` covers a seat changing hands during review, duplicate funding, accepted top-ups, leaving and refund recovery. `abi_fixtures.rs` records both payloads.

## A round

```
open   (tick, now >= start_at + (round-1) * period, Ref no older than 300 s)
  due = contribution_units * ref[unit] / 1e12
  each active seat pays from its balance: token 0 first, else the other token at its sale price
  a winner who pays on time gets the next slice of its held payout

settle (tick, now >= round_open_at + window)
  each seat still unpaid, in drawn order, pays due + late fee from:
      free balance -> stake -> held payout -> guarantee
      (the other token at the lower of its price at the opening and now)
    paid in full, from the balance      -> counted late
    paid in full, from anything behind  -> counted covered
    short, not yet won                  -> forced to win this round (first such seat only)
    short, already won                  -> defaulted
  winner, discount = the forced seat at the maximum discount
                   | the best revealed bid (highest, then earliest, then draw order)
                   | the next seat in the draw at no discount
  the last round has no discount
  per token:  payout = pot * (1 - discount);  the discount is split among the other active
              seats; the remainder of that division is carried into the next pot
  held = the whole payout for a forced winner, else payout * holdback (20% for a wallet
         with a finished circle, 50% for a new one; none in the last round);
         it is released in equal slices over the rounds left
  the book and Live are emptied; the circle is committed
```

The pure functions are in `round.rs` (`due_amount`, `split`, `cover`, `open_round`, `best_bid`, `settle_round`, `finish_circle`, `ledger`), unit-tested on the host, then run by `tick` on chain.

## Addresses nobody can block

A stranger who sends lamports on Solana to an address before the rollup makes an account there stops the rollup from ever making it ("invalid account data" from the Magic, Hydra or permission program; rollup-kit's Spike 4). Until round 5 Chit made every such account at a fixed address: `["bids", circle]`, `["live", circle]`, the book's permission (which follows from the book's address), `["ref"]` and the crank at `["crank", circle, "chit-tick-…"]`. On the local rollup (11 Dec 2026), each funded by a stranger: `seal`, `init_ref` and `schedule` were refused for good, and a circle that could not be sealed kept every stake (`finish` 0x7014, `leave` and `cancel` 0x6B01 on Solana, the circle delegated).

Now each creating instruction takes 8 random bytes, makes its accounts at addresses ending with them, and writes them into the account that pays (rollup-kit's pattern):

| What | Made by | Seeds | The nonce kept in |
| --- | --- | --- | --- |
| `Live` and the book of bids | `seal` | `"live"` / `"bids"`, circle, nonce | `Circle.seal_nonce` |
| the book's permission | `seal`, in the same transaction | follows from the book | (the book's) |
| `Ref` | `init_ref` | `"ref"`, nonce | `Sponsor.ref_nonce` |
| the crank | `schedule` | Hydra's `"crank"`, circle, `CRANK_SEED` with the nonce as its last 8 bytes | `Circle.crank_nonce` |

Nobody can know an address before the transaction that makes it lands, and once it exists, funding it changes nothing. A nonce someone saw (a failed transaction shows it) and funded is refused with `AddressTaken` before anything is made, and the sender tries a fresh one (`withFreshNonce` in the scripts, the next pass in `chitd`, the next press in the app). After a rollup restart that drops them, they are made again at a fresh nonce, the old one being public: `seal` makes all three again and forgets a crank whose `tick` names the old accounts; `init_ref` makes `Ref` again only once the current one is gone. Every instruction that reads them takes their parent (`post_ref`, `tick`, `pay_due` and `schedule` now take the sponsor); `chitd` reads the sponsor's nonce when it starts, the app with each circle.

## A circle that can never go on

Without a way out, a circle that could not reach its last round kept everything in it: `finish` needed phase Done and `leave`/`cancel` need Forming. Now `finish` also unwinds it (`round::unwind_circle`):

* **Who:** anyone; `chitd` sends it (a sealed circle whose book the rollup lost is sealed again first: `finish` needs the book at the circle's nonce).
* **When:** once the circle has stalled (`round::stalled_at`): the round that should open has not, or the open round has not settled, a whole period after it was due, and never less than a day (`MIN_STALL`), so an outage of the reporter or the rollup is not taken for a circle that cannot go on. Before that, `TooEarly`.
* **What each seat gets:** per token, what every winner still holds back of its payout, the pot (an open round's dues) and the carried remainder are shared by the active seats that have not won in proportion to what each paid in (`paid_total`; they paid into pots others took; the held part is what was kept for the winners' remaining dues), so each loses the same part of what it paid, the atoms that do not divide going to the first of them in the draw. Until the round-5 review the shares were equal, which gave a seat that had not paid the open round a part of the dues the others paid into it: with four seats of 500, seat 0 the winner of round 1 and seat 1 not paying round 2, seat 1 took 117.777778 of the pool like seats 2 and 3 and left with 17.777778 more than it put in, while they left 82.222222 short (`round::tests`); now it takes 70.666668 and they 141.333333 each. Then, as at the finish, every seat's balance and stake become withdrawn and `pay` sends them on Solana; an unused guarantee goes back to its guarantor; deposits never credited in the rollup come back too. No round is played, nobody is charged. Example (`runtime_default.rs`): four seats of 500 and a stake of 50; seat 0 won round 1 (400, half held), then no value came: seat 0 gets 600 and its stake, seat 1 466.666668 and its stake, seats 2 and 3 466.666666 and theirs, 2,200 in all.
* **Then:** the crank is cancelled and the circle is committed and undelegated as at the finish (a rollup circle that was never sealed needs no book); it is marked unwound, and `record` counts its rounds and any default but no finished circle.

## Sealed bids

Two modes, chosen per circle.

In a rollup the bids go into an ephemeral account, `["bids", circle, nonce]`, that `seal` creates (round 4; at a nonce since round 5). The Magic program refuses to commit an ephemeral account ("local-only and cannot be committed to base chain", local rollup, 11 Dec 2026), so no bid can reach mainnet whatever the program or the validator commits. Until round 4 the book was delegated with the circle and a commit frequency of 49.7 days; MagicBlock's local validator never committed on that timer (`scripts/spike-autocommit.mjs`: a 1 s frequency, 60 s of writes, nothing on Solana), but the delegation program documents the frequency as when the validator should commit an account its program has not, and a monthly circle runs longer than 49.7 days. If a rollup restart drops ephemeral accounts (not observed either way), an open round's bids are lost, never published: `tick` and bids are refused until `seal` makes the book again, empty, for the round still open.

* **`Tee`**: `seal` creates a private ephemeral permission on the book with an empty member list, the book signing for itself. The private rollup then serves the account to nobody, and only this program's instructions read or write it. `place_bid` refuses to write a plain bid unless the permission program's account at the book's permission address says the book is private. Settlement empties the book. On MagicBlock's validators run locally (10 Dec 2026) the sealed book read as a missing account through the query filtering service to another member and to the bidder, and a bid's transaction came back without the bid. That run read results from the rollup's own port, which the real private rollup keeps inside a TEE, so that the operator cannot read the book rests on MagicBlock's TEE and is unshown.
* **`CommitReveal`**: a bid is `sha256(discount_bps u16 LE || salt [32] || seat u8)`, placed in the first three quarters of the window and revealed in the last. A bid that is not revealed does not count. It needs nothing from the private rollup and works in local mode. Its cost: revealed bids are public for the last quarter of the window, and a bidder can decline to reveal after seeing others reveal.

Every LiteSVM round test runs in `CommitReveal`; `Tee` in local mode takes plain bids with the permission check skipped.

**What neither mode hides.** A wallet's list of rollup signatures is visible to anyone (shown on a local private rollup, 9 Dec 2026): the contents of a member's transaction are hidden, but that the member's wallet or session key sent one during the bidding window, and when, is not. So who bid, and how many, can be inferred. Chit does not promise otherwise: the app and this README say the amount is secret and that others can see that you bid (`BID_PRIVACY` in `mobile/core/model.ts`, tested).

The alternative was every active seat sending one indistinguishable transaction per round, a pass when it does not bid. It was not chosen: it needs a new instruction that succeeds for every seat (one that already won or has not paid included, since a failed transaction is visible too), a phone online and sending in every round (the session key lives on it), and a random send time, since timing leaks as well. The copy change is cheaper and honest; the stronger property can come later.

**A member cannot read their own bid back** (the sealed book serves no wallet; a commitment is a hash), so the app keeps a copy of every bid on the phone (`saveBid` before sending) and shows it.

## Who is trusted with what

| Party | Can | Cannot |
| --- | --- | --- |
| Admin | set roles and mints, pause new activity | touch a circle's money; change the validator |
| Reporter | post reference values inside the move cap (at most 10% a post) | post into the past or the future, or skip the cap; touch balances |
| Attester | say a wallet holds a Genesis Token | anything else |
| Organiser | choose terms inside the program's limits, close the circle for its rent once it is empty | take or redirect funds; change terms |
| Session key | pay a round, bid, ask for a withdrawal, for the bits it was granted, until it expires | send funds anywhere but the owner's own token account; act on mainnet |
| Anyone | `tick`, `credit`, `pay`, `record`, `start`, `activate`, `seal`, `schedule`, `finish` (also the unwind of a stalled circle), `cancel` | change what those do: each reads only on-chain state and the clock; block an account the rollup makes by funding its address first (each is at a nonce nobody knows before it lands) |
| MagicBlock validator | order rollup transactions; delay commits | pay out of a vault: mainnet pays only what a commit it accepts says, and the delegation program is what accepts it |

The validator is the large trust: while a circle is delegated, its ledger is whatever the rollup's commits say. Stakes and holdbacks do not protect against that. It is the same trust Equinox places.

A member who wins early and stops paying costs the others what their stake, their held payout and their guarantor do not cover. The holdback bounds it; it does not remove it. A default is written to the wallet's record, and a real circle admits no wallet with one.

On devnet the reporter key is also the organiser of every hosted table, and the two bots are ordinary members whose keys the service holds. A test-token table makes no Seeker check and writes no record, so a default there costs nobody anything but test tokens.

## Off chain

**chitd** (`services/chitd`). Decisions are pure functions; the loops around them only read and send.

* `reporter.rs`: CoinGecko responses (through feed-kit's typed `simple_prices`, `onchain_pools_multi` and `onchain_token_info`) to readings. One feed-kit `Reporters` loop posts every slot when its value moved 10 bps or is 120 s old, walks a jump in under the cap, and stops a slot whose source is stale. The other token is priced on its own side of its pool, base or quote. Its source time is the older of the USDC conversion and the pool snapshot. A failed hourly token information refresh marks the mint as refused. The feed discards prices older than the configured source age, capped below one day.
* `scheduler.rs`: `decide(view) -> Vec<Action>` from both layers' copies of a circle, its receipts, `Live` and the crank. It uses the program's own `owed`, `ready`, `opens_at` and `closes_at`. Everything it asks for is permissionless and idempotent. `fee_payer(view, lamports, policy)` goes first: a circle running in the rollup with less than `TOPUP_BELOW_SOL` above its rent-exempt minimum there gets `TOPUP_SOL` from the reporter key (MagicBlock's delegated lamports transfer, sent on mainnet), not more than once in 120 s and never below the key's 0.1 SOL reserve. The sponsor is checked the same way each pass. Balances and top-ups are on `/status` (`scheduler.feePayers`).
* `live.rs` (tests only, ignored by default): every CoinGecko call chitd makes, against the real API.
* `host.rs`: with `HOST_TABLES=1` the service key (the reporter key) organises test-token tables on fixed terms (`TABLE`: three seats, a 120 s period and window, commit and reveal), keeps one open, and closes each 600 s after it finished and was paid, for its rent. `host_moves` is the pure decision. The app offers the same terms (`mobile/core/chain.ts`).
* `spend.rs`: one lamport budget for each UTC day (`HOST_DAILY_LAMPORTS`) over every transaction the service key pays for on Solana, kept in `STATE_DIR/host.json` so a restart cannot spend it twice. A landed transaction is charged what it took from the key, less the rent `close_circle` returns. The numbers of one table are in [cost.md](cost.md#on-devnet-14-dec-2026).
* `bots.rs` and `runner.rs`: two bots take the other seats of a table, only on the table's terms and only once a person holds a seat. Each sends join and deposit in a single base transaction and closes its receipt once it is paid. A bot derives its private bid and salt from a signature over the circle, book nonce and round, so a restart does not lose a commitment. The scheduler checks the book before committing or revealing. In private mode it remembers submitted bids in memory. The scheduler looks every 10 s, and every 2 s while someone sits at a table. `CHIT_REPORT_ONLY=1` disables the scheduler during a scripted rehearsal.
* On Solana the scheduler sends `start`, `activate`, top-ups, `pay` and `close_circle` only for circles the service key organises. A circle someone else organises sends its own from the app.
* `mobile/core/practice.ts` simulates a separate offline circle with prepaid dues: the tutorial. The client computes the payout, holdback and four dividends. The device stores simulated bids, order and round outcomes. The Android schedule widget stores the chosen contribution and dates only.
* `push.rs`: `events(before, after)`: round opened, balance short, won, dividend, defaulted. Posted to the Worker when `WORKER_URL` is set. The VM's environment leaves it unset (`services/chitd/deploy/chit.env.example`), and no deployed Worker serves the push routes: nothing is delivered.
* `tee.rs`: the private rollup's challenge and login.
* `ix.rs`: instruction builders, compared with the same fixture as the TypeScript client.

**Attribution.** Wherever CoinGecko data is shown: "Data by CoinGecko API" linked to https://www.coingecko.com/en/api, and "On-chain data provided by GeckoTerminal" linked to https://www.geckoterminal.com where it comes from the `/onchain` endpoints. In the app it is `<Attribution />` (and the widget's line), in the Worker's responses an `attribution` list of `{ text, url }`, in chitd's `/status` the same list. `mobile/core/test/attribution.test.ts` reads the app's screens and fails when one shows a price without it.

**Worker.** One Worker is deployed: the site Worker `longtail-chit` (`deploy/cloudflare/worker.mjs`) at `chit.ansht.in`. It serves the read-only website, `GET /v1/units` (five rates from one CoinGecko `simple/price` call, with the CoinGecko key as its secret) and the devnet faucet at `/v1/faucet`. The faucet's limits are counted in `FaucetLedger`, a SQLite-backed Durable Object: 3 drips a wallet, 6 a client, 10 drips that carry SOL and 20 CI drips a UTC day ([runbook.md](runbook.md#the-faucet)).

`worker/` is the library those routes come from. Its other routes are not served in this deployment: the Genesis Token attestation (it would hold the attester key) and push (it would hold the Firebase service account). In that code a wallet proves itself by signing a stateless HMAC nonce, and a device registers for push by a signature of a session key that is live on chain for the wallet, so nobody can point another wallet's messages at their own phone.

**App** (`mobile`). Built on Solana Mobile's official `expo-kit-pinocchio` template (solana-mobile/templates at commit 44efac7; `mobile/` was replaced by it on 10 Dec 2026 and the screens written the day before were ported onto it), with the Privy wiring of `sample-expo-kit-privy` ([mobile/README.md](../mobile/README.md)). `core/` is the logic with every platform module passed in: `model.ts` turns decoded accounts into what the screens show; `chain.ts` reads both layers and composes steps (which layer, who signs, which instructions); `session.ts` keeps the session key in secure storage. The phone wallet, through the template's `@wallet-ui/react-native-kit`, signs mainnet transactions only; the session key (24 hours, in the phone's secure storage) signs every rollup transaction. Privy is off in the devnet build: connecting the wallet is the whole sign-in. With `CHIT_WEB=1` the app builds as the read-only website: its `.web.tsx` screens, with `mobile/web/` standing in for the wallet and the native modules.

## Tests

| File | What it runs |
| --- | --- |
| `src/*.rs` unit tests | the settlement maths, terms limits, the draw, `owed`, the commitment |
| `runtime_circle.rs` | config, attestation, create, join, guarantee, leave, start, activate, cancel |
| `runtime_round.rs` | open, pay, commit and reveal, plain bids, lottery, settlement, sessions, the other token |
| `runtime_default.rs` | cover from stake, held payout and guarantor; forced win; default; records |
| `runtime_custody.rs` | deposit, credit, withdraw, pay, one circle never pays from another, closing |
| `runtime_reference.rs` | who creates and posts `Ref`; what a post may do |
| `runtime_rollup.rs` | every rollup-mode path, against rollup-kit's mocks and the real delegation program; the addresses at nonces against a stranger's lamports (`Env::squat`); the crank cancelled at the finish; the unwind |
| `runtime_property.rs` | seeded random walk; the vault equation after every step; histories that stall and are unwound |
| `runtime_cu.rs` | compute units at 32 seats |
| `abi_fixtures.rs` | writes and checks the client fixture |
| `scripts/local-e2e.mjs` | a whole circle on MagicBlock's validators run locally (`rollup-kit/scripts/local-rollup.sh`): tee, commit and reveal, Hydra's crank |

**Mutation pass.** `scripts/mutate.py` applies 88 one-line changes to the program (67 from round 1, 21 added or brought up to date since, the last 21 all killed on 11 Dec), each a dropped check or a flipped condition in a money or permission path, one at a time to a copy of the repository, rebuilds the program and runs the suites. The first pass left 5 alive. Four were gaps in the tests and are closed (`runtime_reference.rs`, the per-bit session test, the record without a Genesis Token); the fifth was a check that could not fail (`join` looked for a full circle twice) and was removed, with a mutation of the seat search in its place. The second pass, on the corrected tree: 67 of 67 made a test fail.

That first pass also showed a trap worth knowing: with one shared cargo target directory, two checkouts of a package with the same name at the same workspace-relative path are handed each other's build artifacts, test binaries and the built `chit.so` alike. The script now gives its copy another path and its own SBF target directory.

## Where this differs from the design file

* **`Sponsor` account.** `Ref` belongs to no circle, so something else must pay its ephemeral rent: a small delegated PDA funded at `init_config`.
* **`schedule` and `close_receipt` instructions** (27, 28). The crank needs an instruction to create it; a receipt's rent needs a way back.
* **`Circle` is 6,000 bytes**, not about 5,936: the header also holds the vault bumps, `guaranteed`, the discount of each round and the circle's id.
* **`Live.alt_px`** is the price a round's automatic debit used; `pay_due` in the other token reads the current price from `Ref` instead, with a `max_amount` from the caller. The settlement takes the lower of the two, so a token that fell during the window is not taken at its opening price.
* **`finish` releases everything into `withdrawn`** rather than paying: `pay` then pays each receipt from the committed circle, as for any withdrawal. An unused guarantee is paid to the guarantor's receipt the same way.
* **Push.** `chitd` detects events and the Worker sends them. The Firebase service account lives in the Worker, where WebCrypto signs Google's token request, so the Rust service needs no RSA dependency and device tokens stay where they are registered.
* **Worker authentication.** Wallets sign a nonce; devices register with a session key signature checked against the chain. The Worker does not verify Privy tokens, so `PRIVY_APP_ID` and `PRIVY_VERIFICATION_KEY` are not among its secrets. One nonce route (`/v1/nonce`, also at `/v1/sgt/nonce`) serves both.
* **Reporter cadence.** A slot is posted when it moved 10 bps or is 120 s old, not 5 minutes: the program refuses a value older than 300 s, so a 5 minute cadence would leave it stale at every boundary.
* **Private rollup token.** `chitd` exits before its token ends and systemd restarts it, instead of refreshing on a 401: feed-kit's clients take their URL at construction.
* **`mobile/core` is a workspace package** of its own (`chit-mobile-core`) with platform modules injected, so the app's logic is type-checked and tested without installing Expo. `mobile/src/lib/platform.ts` is the one file that hands it the platform modules.
* **The app's template** (round 3). The design pointed at `sample-expo-kit-privy`; the Seeker track takes only apps started from an official `npx solana-mobile create` template, so `mobile/` was replaced by `expo-kit-pinocchio` (Mobile Wallet Adapter through `@wallet-ui/react-native-kit`) with the Privy wiring taken from `sample-expo-kit-privy`, and the template's example program is removed. The wallet signs and sends (`signAndSendTransactions`, which Mobile Wallet Adapter 2.0 requires of every wallet, while `signTransactions` is optional) and the app waits for the signature to be confirmed, explaining a failure from the program's logs (round 4; round 3's app had it sign only and sent with rollup-kit's `execute`). Only a wallet that answers "method not found" to sign-and-send is asked to sign alone, and `execute` sends.
* **`chitd` has three more files** than listed: `ix.rs` (instruction builders), `config.rs` (environment) and `runner.rs` (the RPC loops).
* **Fee payer top-ups** (round 2). The design prefunds a circle with 0.03 SOL; a local rollup showed that a delegated payer holding only its rent cannot commit, so `chitd` also keeps every running circle and the sponsor topped up in the rollup, and `deploy.mjs` gives the sponsor its first top-up.
* **Who bid is not hidden** (round 2). The design's "bid in secret" holds for the amount only; see "Sealed bids". The app keeps a copy of every bid, sealed ones included.
* **One VRF queue** (round 3). `start` asks MagicBlock's default queue and refuses any other, so whoever sends it cannot bring an oracle of their own and grind the seed. No local oracle serves that queue, so the `local-vrf` feature, for local rollup builds only, swaps in the queue the local `vrf-oracle` serves (its key ships in the binary: never deploy such a build).
* **The draw is asked for on Solana only** (round 3). It is Chit's one randomness request, made while the circle is forming and before `activate` delegates it: a wallet cannot pay the VRF fee inside the rollup. Once delegated, `start` is refused on both layers (seen on the local rollup).
* **The book of bids is ephemeral** (round 4). The design delegated `Book` with the circle; in a rollup the bids now go into an ephemeral account that no commit can carry (see "Sealed bids"), and `["book", circle]` stays on mainnet for local mode and to retire the circle's address.
* **Nonces in the rollup's addresses** (round 5): see "Addresses nobody can block". `Sponsor` keeps `Ref`'s nonce in its padding; `Circle` keeps two nonces in its reserved bytes.
* **A way out** (round 5): `finish` unwinds a circle that stalled; see "A circle that can never go on".
* **The crank's authority is the circle** (round 5), so `finish` cancels it and its rent comes back; it had none, and a crank whose `tick` can only fail after the finish ran until Hydra parked it.
* **The deployed layout** (14 Dec 2026). The design had a Worker of its own for prices, attestation and push, and a member who brings SOL. The deployment has one Worker (the site's), which also serves a faucet; a service key that hosts three-seat tables with two bots so that one person can play a whole circle; a daily budget on that key; and Seeker-verified circles, Privy and push switched off. See "What runs where".
* **The other token's pool side** (round 2). The design priced it as the pool's base token; it is now priced from whichever side holds it, and refused when the pool does not hold it.
