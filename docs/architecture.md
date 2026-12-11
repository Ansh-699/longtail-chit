# Architecture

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
| `Sponsor` | `"sponsor"` | 24 | delegated at `init_config`; pays the rent of `Ref` |
| `Record` | `"record", wallet` | 96 | mainnet |
| `Receipt` | `"receipt", circle, wallet` | 112 | mainnet |
| `Session` (rollup-kit) | `"session", owner, key` | 104 | mainnet |
| vault | `"vault", circle, mint` | 165 | mainnet, an SPL token account that is its own authority |
| `Circle` | `"circle", organiser, id u64 LE` | 6,000 | delegated at `activate` |
| `Book` | `"book", circle` | 1,600 | mainnet, never delegated: the bids in local mode, kept empty after `close_circle` |
| `Book` (the bids) | `"bids", circle` | 1,600 | ephemeral, made by `seal`: the bids in a rollup |
| `Ref` | `"ref"` | 1,040 | ephemeral |
| `Live` | `"live", circle` | 64 | ephemeral |

`Circle` is a 368-byte header and 32 seats of 176 bytes. A seat holds its member, its guarantor, and per token: free balance, deposits credited so far, total withdrawn, held payout and the slice released each round; then stake, unused guarantee, and its counters.

`Ref` has 16 slots of a rollup-kit `Slot` (value, confidence, publish time, sequence) and a flags byte. Slots 0 to 13 price units in USDC per unit; 14 and 15 price the config's two other tokens in atoms of token 0 per atom. All at 12 decimals.

## Instructions

| Op | Name | Layer | Signer | What it does |
| ---: | --- | --- | --- | --- |
| 0, 1 | `init_config`, `set_config` | mainnet | admin | roles, mints, pause bits. The validator is fixed at init |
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
| 13, 14 | `init_ref`, `post_ref` | rollup | reporter | create and write `Ref`, under rollup-kit's move cap |
| 15 | `seal` | rollup | anyone | creates `Live` and the book of bids (both ephemeral, the circle paying), and in a `Tee` circle the book's private permission with no members. Runs again after a rollup restart dropped them. The permission account is listed writable only in a `Tee` circle: the rollup refuses a transaction whose non-delegated writable account stays unchanged |
| 16 | `credit` | rollup | anyone | `bal += receipt.deposited - seat.credited` |
| 17 | `pay_due` | rollup | member or session | pays this round by hand, with the late fee after `on_time` |
| 18 | `place_bid` | rollup | member or session | a discount (`Tee`) or its commitment (`CommitReveal`); writes only `Book` |
| 19 | `reveal_bid` | rollup | member or session | `CommitReveal`, last quarter of the window |
| 20 | `tick` | rollup | none | opens the round when due, settles it when its window is over, commits after settling |
| 21 | `request_withdrawal` | rollup | member or session | `bal` down, `withdrawn` up; a seat's first request of the round commits with an action that calls `pay`, later ones that round go with the next commit |
| 22 | `finish` | rollup | anyone | after the last round: everything becomes withdrawn; the book is emptied; commit and undelegate the circle |
| 23 | `pay` | mainnet | anyone | pays what the committed circle owes a receipt, into the wallet's own associated token account |
| 24 | `record` | mainnet | anyone | folds a closed circle's seat into its wallet's `Record`, once |
| 25, 26 | `close_circle`, `cancel` | mainnet | organiser, anyone | return rent, keeping the book empty so the address never holds another circle; a circle that never filled refunds every receipt |
| 27 | `schedule` | rollup | anyone | the Hydra crank that calls `tick` |
| 28 | `close_receipt` | mainnet | wallet | returns a receipt's rent once nothing can be owed on it |

Errors are `0x7000..0x7018`; rollup-kit's `0x6B00..0x6B09` pass through. `clients/chit/src/errors.ts` has a sentence for each.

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

## Sealed bids

Two modes, chosen per circle.

In a rollup the bids go into an ephemeral account, `["bids", circle]`, that `seal` creates (round 4). The Magic program refuses to commit an ephemeral account ("local-only and cannot be committed to base chain", local rollup, 11 Dec 2026), so no bid can reach mainnet whatever the program or the validator commits. Until round 4 the book was delegated with the circle and a commit frequency of 49.7 days; MagicBlock's local validator never committed on that timer (`scripts/spike-autocommit.mjs`: a 1 s frequency, 60 s of writes, nothing on Solana), but the delegation program documents the frequency as when the validator should commit an account its program has not, and a monthly circle runs longer than 49.7 days. If a rollup restart drops ephemeral accounts (not observed either way), an open round's bids are lost, never published: `tick` and bids are refused until `seal` makes the book again, empty, for the round still open.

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
| Anyone | `tick`, `credit`, `pay`, `record`, `start`, `activate`, `seal`, `schedule`, `finish`, `cancel` | change what those do: each reads only on-chain state and the clock |
| MagicBlock validator | order rollup transactions; delay commits | pay out of a vault: mainnet pays only what a commit it accepts says, and the delegation program is what accepts it |

The validator is the large trust: while a circle is delegated, its ledger is whatever the rollup's commits say. Stakes and holdbacks do not protect against that. It is the same trust Equinox places.

A member who wins early and stops paying costs the others what their stake, their held payout and their guarantor do not cover. The holdback bounds it; it does not remove it. A default is written to the wallet's record, and a real circle admits no wallet with one.

## Off chain

**chitd** (`services/chitd`). Decisions are pure functions; the loops around them only read and send.

* `reporter.rs`: CoinGecko responses (through feed-kit's typed `simple_prices`, `onchain_pools_multi` and `onchain_token_info`) to readings. One feed-kit `Reporters` loop posts every slot when its value moved 10 bps or is 120 s old, walks a jump in under the cap, and stops a slot whose source is stale. The other token is priced on its own side of its pool, base or quote.
* `scheduler.rs`: `decide(view) -> Vec<Action>` from both layers' copies of a circle, its receipts, `Live` and the crank. It uses the program's own `owed`, `ready`, `opens_at` and `closes_at`. Everything it asks for is permissionless and idempotent. `fee_payer(view, lamports, policy)` goes first: a circle running in the rollup with less than `TOPUP_BELOW_SOL` above its rent-exempt minimum there gets `TOPUP_SOL` from the reporter key (MagicBlock's delegated lamports transfer, sent on mainnet), not more than once in 120 s and never below the key's 0.1 SOL reserve. The sponsor is checked the same way each pass. Balances and top-ups are on `/status` (`scheduler.feePayers`).
* `live.rs` (tests only, ignored by default): every CoinGecko call chitd makes, against the real API.
* `bots.rs`: `bot_move` for practice circles only.
* `push.rs`: `events(before, after)`: round opened, balance short, won, dividend, defaulted. Posted to the Worker.
* `tee.rs`: the private rollup's challenge and login.
* `ix.rs`: instruction builders, compared with the same fixture as the TypeScript client.

**Attribution.** Wherever CoinGecko data is shown: "Data by CoinGecko API" linked to https://www.coingecko.com/en/api, and "On-chain data provided by GeckoTerminal" linked to https://www.geckoterminal.com where it comes from the `/onchain` endpoints. In the app it is `<Attribution />` (and the widget's line), in the Worker's responses an `attribution` list of `{ text, url }`, in chitd's `/status` the same list. `mobile/core/test/attribution.test.ts` reads the app's screens and fails when one shows a price without it.

**Worker** (`worker`). Holds the CoinGecko key, the attester key and the Firebase service account. A wallet proves itself by signing a stateless HMAC nonce. A device registers for push by a signature of a session key that is live on chain for the wallet, so nobody can point another wallet's messages at their own phone.

**App** (`mobile`). Started from Solana Mobile's official `expo-kit-pinocchio` template, with the Privy wiring of `sample-expo-kit-privy` ([mobile/README.md](../mobile/README.md)). `core/` is the logic with every platform module passed in: `model.ts` turns decoded accounts into what the screens show; `chain.ts` reads both layers and composes steps (which layer, who signs, which instructions); `session.ts` keeps the session key in secure storage. The phone wallet, through the template's `@wallet-ui/react-native-kit`, signs mainnet transactions only; the session key signs every rollup transaction; Privy is login only.

## Tests

| File | What it runs |
| --- | --- |
| `src/*.rs` unit tests | the settlement maths, terms limits, the draw, `owed`, the commitment |
| `runtime_circle.rs` | config, attestation, create, join, guarantee, leave, start, activate, cancel |
| `runtime_round.rs` | open, pay, commit and reveal, plain bids, lottery, settlement, sessions, the other token |
| `runtime_default.rs` | cover from stake, held payout and guarantor; forced win; default; records |
| `runtime_custody.rs` | deposit, credit, withdraw, pay, one circle never pays from another, closing |
| `runtime_reference.rs` | who creates and posts `Ref`; what a post may do |
| `runtime_rollup.rs` | every rollup-mode path, against rollup-kit's mocks and the real delegation program |
| `runtime_property.rs` | seeded random walk; the vault equation after every step |
| `runtime_cu.rs` | compute units at 32 seats |
| `abi_fixtures.rs` | writes and checks the client fixture |
| `scripts/local-e2e.mjs` | a whole circle on MagicBlock's validators run locally (`rollup-kit/scripts/local-rollup.sh`): tee, commit and reveal, Hydra's crank |

**Mutation pass.** `scripts/mutate.py` applies 67 one-line changes to the program, each a dropped check or a flipped condition in a money or permission path, one at a time to a copy of the repository, rebuilds the program and runs the suites. The first pass left 5 alive. Four were gaps in the tests and are closed (`runtime_reference.rs`, the per-bit session test, the record without a Genesis Token); the fifth was a check that could not fail (`join` looked for a full circle twice) and was removed, with a mutation of the seat search in its place. The second pass, on the corrected tree: 67 of 67 made a test fail.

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
* **The app's template** (round 3). The design pointed at `sample-expo-kit-privy`; the Seeker track takes only apps started from an official `npx solana-mobile create` template, so `mobile/` starts from `expo-kit-pinocchio` (Mobile Wallet Adapter through `@wallet-ui/react-native-kit`) with the Privy wiring taken from `sample-expo-kit-privy`, and the template's example program is removed. The wallet signs and sends (`signAndSendTransactions`, which Mobile Wallet Adapter 2.0 requires of every wallet, while `signTransactions` is optional) and the app waits for the signature to be confirmed, explaining a failure from the program's logs (round 4; round 3's app had it sign only and sent with rollup-kit's `execute`). Only a wallet that answers "method not found" to sign-and-send is asked to sign alone, and `execute` sends.
* **`chitd` has three more files** than listed: `ix.rs` (instruction builders), `config.rs` (environment) and `runner.rs` (the RPC loops).
* **Fee payer top-ups** (round 2). The design prefunds a circle with 0.03 SOL; a local rollup showed that a delegated payer holding only its rent cannot commit, so `chitd` also keeps every running circle and the sponsor topped up in the rollup, and `deploy.mjs` gives the sponsor its first top-up.
* **Who bid is not hidden** (round 2). The design's "bid in secret" holds for the amount only; see "Sealed bids". The app keeps a copy of every bid, sealed ones included.
* **One VRF queue** (round 3). `start` asks MagicBlock's default queue and refuses any other, so whoever sends it cannot bring an oracle of their own and grind the seed. No local oracle serves that queue, so the `local-vrf` feature, for local rollup builds only, swaps in the queue the local `vrf-oracle` serves (its key ships in the binary: never deploy such a build).
* **The draw is asked for on Solana only** (round 3). It is Chit's one randomness request, made while the circle is forming and before `activate` delegates it: a wallet cannot pay the VRF fee inside the rollup. Once delegated, `start` is refused on both layers (seen on the local rollup).
* **The book of bids is ephemeral** (round 4). The design delegated `Book` with the circle; in a rollup the bids now go into an ephemeral account that no commit can carry (see "Sealed bids"), and `["book", circle]` stays on mainnet for local mode and to retire the circle's address.
* **The other token's pool side** (round 2). The design priced it as the pool's base token; it is now priced from whichever side holds it, and refused when the pool does not hold it.
