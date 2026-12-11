# Cost

Measured on 9 Dec 2026 in LiteSVM against the built `chit.so`, and the compute units again on 10 Dec 2026 against the round-2 build (163,648 bytes): two rows moved with rollup-kit's round-2 changes (its commit encoder and the bounded crank `schedule` now calls). After the review fixes of 10 Dec (165,416 bytes) a settlement costs about 300 units more (it clears each seat's withdrawal flag and reads the other token's price again) and a withdrawal 3 to 5. The table is the round-4 build of 11 Dec (167,312 bytes): `activate` delegates the circle alone and `seal` also creates the book of bids. Nothing here was measured on a cluster. What the rollup charges was measured on 10 Dec 2026 on MagicBlock's own validators run on this machine: see "On a local rollup" at the end. Those are local numbers, not devnet's.

## Compute units

`cargo test -p chit --features runtime-tests --test runtime_cu -- --nocapture` prints these; the test fails when one passes its ceiling.

| Instruction | Case | Units | Ceiling in the test |
| --- | --- | ---: | ---: |
| `join` | the 32nd seat | 10,246 | 25,000 |
| `guarantee` | | 5,410 | 20,000 |
| `start` | draws 32 seats (31 hashes) | 5,629 | 12,000 |
| `on_draw` | the same draw, from the callback | 5,406 | 12,000 |
| `activate` | local mode | 727 | 3,000 |
| `activate` | delegating the circle, real delegation program binary | 29,268 | 200,000 |
| `seal` | local mode | 6,836 | 15,000 |
| `seal` | rollup: `Live`, the book of bids and the permission (mocks) | 16,123 | 30,000 |
| `schedule` | (mock Hydra) | 12,429 | 30,000 |
| `tick` | opens, 32 seats pay | 3,401 | 8,000 |
| `tick` | settles, 32 bids in the book | 6,472 | 15,000 |
| `tick` | settles, all 32 seats unpaid and covered from stakes | 9,470 | 20,000 |
| `tick` | settles and commits (mock Magic program) | 8,728 | 25,000 |
| `place_bid` | | 1,139 | 3,000 |
| `request_withdrawal` | local mode | 1,147 | 3,000 |
| `request_withdrawal` | with its commit and action (mock Magic program) | 5,386 | 20,000 |
| `pay` | the post-commit action | 3,988 | 30,000 |
| `finish` | 32 seats | 2,909 | 8,000 |
| `record` | | 681 | 3,000 |

Two limits cannot be raised by the sender: a crank's instruction runs with the default 200,000 units, and a post-commit action with the 120,000 rollup-kit asks for. `tick` at its worst and `pay` are both more than ten times under. What the real Magic, delegation, permission and Hydra programs spend inside their own calls is not in these numbers, except for the delegation program in `activate`. Clients send `activate` with a 400,000 unit limit all the same.

## Rent (mainnet)

At 6,960 lamports per byte for two years of rent exemption, 128 bytes of overhead per account:

| Account | Bytes | SOL | Paid by | Returned |
| --- | ---: | ---: | --- | --- |
| `Circle` | 6,000 | 0.04265 | organiser | at `close_circle` |
| `Book` | 1,600 | 0.01203 | organiser | at `close_circle`, less 0.00089 kept by the empty book |
| vault (per mint) | 165 | 0.00204 | organiser | at `close_circle` |
| `Receipt` | 112 | 0.00167 | member or guarantor | at `close_receipt` (or `leave`) |
| `Session` | 104 | 0.00161 | member | at `close_session` |
| `Record` | 96 | 0.00156 | attester | never: it is the wallet's history |
| `Config` | 272 | 0.00278 | admin | never |
| `Sponsor` | 24 | 0.00106 | admin | never |

Creating a circle costs the organiser about 0.057 SOL of rent, all but 0.00089 of it returned when the circle closes (the book stays behind, empty, so the circle's address can never hold a new circle that would honour the old one's receipts), plus 0.03 SOL the circle takes into the rollup for its own fees (below). Joining costs a member 0.0033 SOL (receipt and session), returned.

Deploying the program: about 1.17 SOL for 167,312 bytes (the round-4 build) at the same rate.

## In the rollup

| What | Lamports | Paid by |
| --- | ---: | --- |
| `Ref`, ephemeral, `(1,040 + 60) * 32` | 35,200 (measured locally) | the sponsor, funded with twice that at `init_config` |
| `Live`, ephemeral, `(64 + 60) * 32` | 3,968 (measured locally) | the circle |
| the book of bids, ephemeral, `(1,600 + 60) * 32` (round 4) | 53,120 (measured locally) | the circle |
| the book's permission, ephemeral, 68 bytes, `(68 + 60) * 32` (Tee circles) | 4,096 (measured locally) | the circle |
| the Hydra crank, ephemeral, 422 bytes since its `tick` carries the quiet flag (measured locally), `(422 + 60) * 32` | 15,424 (computed; the 421-byte crank before it measured 15,392 locally) | the circle |
| a commit, locally | 0 | the circle |
| a commit with a post-commit action (`request_withdrawal`), locally | 6,000, the same when the action fails | the circle |
| a commit, after an account's free allowance | 1,000,000 (as MagicBlock documents it; not measured: a local circle made 5 commits, all free) | the circle |

The circle's 0.03 SOL prefund (`CIRCLE_PREFUND`) is what pays these. A circle commits once per settled round, once per seat that asks for a withdrawal in a round (its later requests that round wait for the next commit, so asking for one atom at a time cannot drain it) and once at the end. With 25 free commits per account (as documented; not checked), a circle of 12 seats with one withdrawal a member stays inside the allowance; a circle of 32 with many withdrawals does not, and its prefund covers about 30 paid commits. Top the circle up with a delegated lamports transfer (`feed_kit::topup`) if it runs low: a circle with no lamports left cannot commit, and then cannot settle. The paid commit fee is still the first thing to measure on devnet.

Whatever the circle does not spend comes back: on the local rollup the circle returned to mainnet holding exactly its rollup balance, prefund and top-ups included, and `close_circle` gives all of it to the organiser. So a top-up `chitd` sends from the reporter key ends with the organiser if the circle does not use it.

## CoinGecko calls

| Poll | Every | Calls a month |
| --- | --- | ---: |
| unit prices (`simple/price`, one call for all five units) | 30 s on a paid plan, 300 s on a demo key | 86,400 or 8,640 |
| the other token's pool | the same | 86,400 or 8,640 |
| the other token's info | 1 h | 720 |

`chitd` hands this plan to feed-kit's budget at startup and refuses to start when it does not fit the month. A demo key (10,000 calls a month) carries the unit prices at 300 s but not a second token as well: set `POLL_SECONDS=600` or use a paid plan. The program accepts a reference value for 300 seconds, so with a 300 s poll a single failed call leaves the next round waiting; 120 s or less is what a live deployment wants.

The Worker adds at most one `simple/price` call a minute and two calls per token every five minutes, however many phones ask.

## On a local rollup (11 Dec 2026, round 4)

Measured as in round 3 below (`scripts/local-e2e.mjs --send --out <file>` under `rollup-kit/scripts/local-rollup.sh`, `@magicblock-labs/ephemeral-validator` 2.0.3), on the round-4 program (built with `local-vrf`) and scripts on `@solana/kit` 8.6.0. One circle of three seats, three rounds of 60 s with a 40 s window, a withdrawal whose action pays and one whose action fails. Local numbers.

| Run | Checks |
| --- | --- |
| `--sealing tee` (manual ticks, private rollup door), at `c79277a` | 43 of 43 |
| `--sealing commit-reveal --crank hydra` with `LOCAL_ROLLUP_CRANKER=1` (private rollup door started too), at `7332c88` | 42 of 42 |
| `--sealing tee --crank hydra` with `LOCAL_ROLLUP_CRANKER=1`, at `ef8dcde` | 46 of 46 |
| `--sealing commit-reveal` (manual ticks), at `bf19c06` | 39 of 39 |

**The book of bids** is an ephemeral account now. `seal` took 61,184 lamports from a Tee circle (`Live` 3,968, the book 53,120, its permission 4,096) and 57,088 from a commit and reveal one, which has no permission. The book holds no lamports itself; Solana had no account at its address after each round with bids in it (two bids in round 1, one in round 2), and the mainnet book stayed empty. Another member and the bidder read it through the door as an account that does not exist, as before.

**A pay action that fails.** C's token account was frozen (the run's USDC has a freeze authority, as real USDC does) before C asked for 1 USDC:

| What | Measured |
| --- | --- |
| The attempt | MagicBlock's committor sent the commit and the action as one version 1 transaction on Solana, paid by the rollup's identity (`mAGicPQY…`): 245,000 lamports of fee. It failed in its second instruction: the delegation program ran the action, Chit's `pay`, whose transfer the token program refused with AccountFrozen (custom 0x11, in all three programs' logs). The rollup's log: "Patched intent: 6. error was: User supplied actions are ill-formed: Error processing Instruction 1: custom program error: 0x11" |
| The commit | sent again without the action: C's withdrawal was on mainnet 509 to 712 ms after the request (a commit whose action runs: 203 to 304 ms) |
| Left behind | nothing paid, the receipt's `paid` and the vault unchanged: the 1 USDC stays owed |
| Charged to the circle | 6,000 lamports, as for a commit whose action runs |
| Spent by the rollup's own fee payer on Solana | 370,000 lamports over C's withdrawal (the failed attempt and the commit sent again), against 245,000 over A's, whose action ran (the same in the three runs that measured it) |
| A retry by the rollup | none, in the 3 s after the account was thawed |
| `pay` while still frozen | refused (AccountFrozen); its sender paid the 5,000 lamport fee all the same |
| `pay` after the thaw | exactly the 1 USDC; a second `pay` sent nothing |

So a failed action costs no money and loses no state: what it should have paid waits for anyone's `pay`. `chitd` sends it on its next pass and, since a pay that fails still costs a fee, sends the same pay again only every 10 minutes.

**The VRF fee is not returned.** `start` cost its payer 505,000 lamports (500,000 into the queue and the 5,000 fee). When the callback drew the order, the payer got nothing back, the queue paid the 500,000 out, and the local oracle's balance rose by 485,000 to 490,000 (the fee, less what its own transactions cost it), the same in all three runs. Whoever sends `start` pays 0.000505 SOL per circle for the draw.

**The crank runs once an interval from one interval out.** `schedule` in rollup slot 303 asked for `tick` every 200 slots; the crank's header said its first run was at 503, and Hydra's cranker triggered it at 503, 703, 903 and so on to 3503, 16 times, 10.0 s apart, with no run at schedule time (round 3, with start slot 0, saw two). The Tee run with the crank: made in slot 314, runs at 514 to 3514, 16 again. The circle paid the crank's 15,392 lamports of ephemeral rent and nothing per run. Round 1 opened 12 s after it was due (the first run came an interval after scheduling), rounds 2 and 3 two seconds after, and each settled within a second of its window closing.

**A stale reference and the crank** (round-4 review, 11 Dec 2026). Two builds side by side on one local rollup with Hydra's cranker, each with a commit and reveal circle whose round 1 was due while no value had been posted: the build before `6075820`, whose crank ran the plain `tick`, and `6075820`, whose crank runs the quiet one. The plain crank's first run, at slot 467, met `StaleRef` (0x700e); the cranker's log: "parking crank ... after 10 consecutive failures at slot 467". Its header stayed at 0 runs and next run 467 through slot 2144, so it did not open round 1 when a fresh value came (posted at about slot 1020); a `tick` by hand did. The quiet crank ran at 615, 815 and 1015 with nothing to do, then opened round 1 at its first run after the post (by slot 1642, 6 runs), and kept running (8 by slot 2144). Its account is 422 bytes, one more than before for the flag.

**How long each hop took** (Tee run; the commit and reveal run with the crank in brackets where it differs): a top-up to the sponsor 204 ms, to the circle 102 ms (203); the VRF callback 406 ms after `start`; the settlement on mainnet 4 ms after this client saw the settling tick confirmed (2 ms after it saw the crank's settlement); the `pay` action's tokens 204 ms after `request_withdrawal` (304); a commit whose action failed 610 ms (611); the circle back with the program 519 ms after `finish` (305). The circle went in holding 72,650,880 lamports, took the 20,000,000 top-up, spent 73,184 in the Tee run (61,184 at `seal` and 6,000 for each withdrawal's commit; the settlements and the finish cost nothing), 84,480 in the commit and reveal run with the crank (57,088, the crank's 15,392 and the two withdrawals) 88,576 in the Tee run with the crank and 69,088 in the commit and reveal run without it, and came back holding exactly the rest (92,577,696, 92,566,400, 92,562,304 and 92,581,792), all of it the organiser's at `close_circle`.

## On a local rollup (10 Dec 2026, round 3)

Measured with `scripts/local-e2e.mjs --send --out <file>` on MagicBlock's own validators run on this machine by `rollup-kit/scripts/local-rollup.sh` (`@magicblock-labs/ephemeral-validator` 2.0.3: a Solana validator with MagicBlock's programs, the rollup, the query filtering service, `vrf-oracle` 0.4.1 on Solana, and for one run Hydra's crank runner). One circle of three seats, 10 USDC a round, three rounds of 60 s with a 40 s window, one withdrawal. Program at commit `4b1120d`, built with `local-vrf`. Local numbers: devnet's will differ, and no circle here made enough commits (5 each) to reach the free allowance MagicBlock documents.

| Run | Checks |
| --- | --- |
| `--sealing tee` (manual ticks, private rollup door) | 33 of 33 |
| `--sealing commit-reveal` (manual ticks) | 29 of 29 |
| `--sealing tee --crank hydra` with `LOCAL_ROLLUP_CRANKER=1` | 34 of 34 |

**What each step cost its payer** (rollup balances read before and after; identical in every run):

| Step | Lamports | Paid by |
| --- | ---: | --- |
| `init_ref`: `Ref`, 1,040 bytes, ephemeral | 35,200 | the sponsor |
| `seal`, Tee circle: `Live` (3,968) and the book's permission, 68 bytes (4,096) | 8,064 | the circle |
| `seal`, commit and reveal circle: `Live` only | 3,968 | the circle |
| `schedule`: the Hydra crank, 421 bytes, ephemeral; it holds no lamports itself | 15,392 | the circle |
| each settlement's commit (`tick`), three a run | 0 | the circle |
| `request_withdrawal`: a commit with the `pay` action | 6,000 | the circle |
| `finish`: commit and undelegate the circle and the book | 0 | the circle |
| each crank run (19 in the Hydra run) | 0 | nobody seen: not the circle, not the crank account |
| `start`: the VRF request, on Solana | 505,000, the 5,000 fee included | the payer of `start` (whether any comes back with the callback was not measured) |
| every rollup transaction: bids, ticks, credits, reference posts | fee 0 | |

Every ephemeral rent matched `(bytes + 60) * 32`. The circle went in holding 72,650,880 lamports (its rent and the 0.03 SOL prefund), spent 14,064 (Tee), 9,968 (commit and reveal) or 29,456 (Tee with the crank), and came back to mainnet holding exactly what it held in the rollup (92,636,816 in the Tee run, the 20,000,000 top-up included).

**Top-ups the runs needed: none, by what was spent.** The sponsor spent 35,200 of the 70,400 it takes into the rollup at `init_config`; the circle at most 29,456 of its 30,000,000 prefund. The script still tops both up, as `deploy.mjs` and `chitd` do (10,000,000 and 20,000,000 lamports): the path works, and on devnet commits past the free allowance are paid.

**How long each hop took** (this client's clock, polled every 100 ms):

| From, to | Tee | Commit and reveal | Tee, Hydra crank |
| --- | ---: | ---: | ---: |
| a top-up on Solana, to the sponsor's balance in the rollup | 304 ms | 305 ms | 102 ms |
| a top-up on Solana, to the circle's balance in the rollup | 102 ms | 102 ms | 102 ms |
| `start` confirmed, to the VRF callback's draw on Solana | 406 ms | 407 ms | 407 ms |
| the settling tick confirmed, to the circle on mainnet | 310 ms | 411 ms | 405 ms (from when the crank's settlement was seen) |
| `request_withdrawal` confirmed, to the `pay` action's tokens on mainnet | 203 ms | 203 ms | 203 ms |
| `finish` confirmed, to the circle back with the program on mainnet | 610 ms | 407 ms | 103 ms |

**The crank.** `schedule` asks Hydra for `tick` every `tick_seconds(window) * 20` rollup slots, 200 here, for 138 runs. The local rollup made 20.0 slots a second. Hydra triggered twice at once (slots 314 and 315), then every 200 slots, 10 s apart, 19 times in all; it opened rounds 2 and 3 seven seconds after they were due and settled each within a second or two of its window closing (round 1: four). Sending `tick` by hand every second opened rounds 2 and 3 within a second of being due.

**The door** (Tee run, through the query filtering service with each wallet's token): another member and the bidder both read the sealed book as an account that does not exist; another member fetching the bid's transaction gets it back without the bid in it. Not hidden: another member listing the bidder's rollup signatures gets 2, the bid's among them, so that a member sent something, and when, is visible. The run read results from the rollup's own port, which MagicBlock's private rollup keeps inside a TEE: it cannot show that the operator is unable to read the book.

**Also found on the way**, each fixed in its own commit: no local oracle serves MagicBlock's default VRF queue (hence `local-vrf`); the rollup refuses a commit and reveal `seal` that listed the book's permission writable (`InvalidWritableAccount`); the rollup's error codes reach the script quoted. Not a fix but worth knowing: B's session key, which never held a lamport, placed its bid in the rollup (fee 0).
