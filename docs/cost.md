# Cost

Measured on 9 Dec 2026 in LiteSVM against the built `chit.so`, and the compute units again on 10 Dec 2026 against the round-2 build (163,648 bytes): two rows moved with rollup-kit's round-2 changes (its commit encoder and the bounded crank `schedule` now calls). After the review fixes of 10 Dec (165,416 bytes) a settlement costs about 300 units more (it clears each seat's withdrawal flag and reads the other token's price again) and a withdrawal 3 to 5. Nothing here was measured on a cluster.

## Compute units

`cargo test -p chit --features runtime-tests --test runtime_cu -- --nocapture` prints these; the test fails when one passes its ceiling.

| Instruction | Case | Units | Ceiling in the test |
| --- | --- | ---: | ---: |
| `join` | the 32nd seat | 10,246 | 25,000 |
| `guarantee` | | 5,410 | 20,000 |
| `start` | draws 32 seats (31 hashes) | 5,629 | 12,000 |
| `on_draw` | the same draw, from the callback | 5,406 | 12,000 |
| `activate` | local mode | 993 | 3,000 |
| `activate` | delegating both accounts, real delegation program binary | 53,285 | 200,000 |
| `seal` | local mode | 6,834 | 15,000 |
| `seal` | rollup: `Live` and the permission (mocks) | 11,300 | 30,000 |
| `schedule` | (mock Hydra) | 12,283 | 30,000 |
| `tick` | opens, 32 seats pay | 3,389 | 8,000 |
| `tick` | settles, 32 bids in the book | 6,458 | 15,000 |
| `tick` | settles, all 32 seats unpaid and covered from stakes | 9,456 | 20,000 |
| `tick` | settles and commits (mock Magic program) | 8,724 | 25,000 |
| `place_bid` | | 1,137 | 3,000 |
| `request_withdrawal` | local mode | 1,147 | 3,000 |
| `request_withdrawal` | with its commit and action (mock Magic program) | 5,386 | 20,000 |
| `pay` | the post-commit action | 3,988 | 30,000 |
| `finish` | 32 seats | 2,898 | 8,000 |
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

Deploying the program: about 1.13 SOL for 162,376 bytes at the same rate.

## In the rollup

| What | Lamports | Paid by |
| --- | ---: | --- |
| `Ref`, ephemeral, `(1,040 + 60) * 32` | 35,200 | the sponsor, funded with twice that at `init_config` |
| `Live`, ephemeral, `(64 + 60) * 32` | 3,968 | the circle |
| the book's permission and the crank | not known | the circle |
| a commit, after an account's free allowance | 1,000,000 (as MagicBlock documents it; not measured) | the circle |

The circle's 0.03 SOL prefund (`CIRCLE_PREFUND`) is what pays these. A circle commits once per settled round, once per seat that asks for a withdrawal in a round (its later requests that round wait for the next commit, so asking for one atom at a time cannot drain it) and once at the end. With 25 free commits per account (as documented; not checked), a circle of 12 seats with one withdrawal a member stays inside the allowance; a circle of 32 with many withdrawals does not, and its prefund covers about 30 paid commits. Top the circle up with a delegated lamports transfer (`feed_kit::topup`) if it runs low: a circle with no lamports left cannot commit, and then cannot settle. That number is the first thing to measure on devnet.

## CoinGecko calls

| Poll | Every | Calls a month |
| --- | --- | ---: |
| unit prices (`simple/price`, one call for all five units) | 30 s on a paid plan, 300 s on a demo key | 86,400 or 8,640 |
| the other token's pool | the same | 86,400 or 8,640 |
| the other token's info | 1 h | 720 |

`chitd` hands this plan to feed-kit's budget at startup and refuses to start when it does not fit the month. A demo key (10,000 calls a month) carries the unit prices at 300 s but not a second token as well: set `POLL_SECONDS=600` or use a paid plan. The program accepts a reference value for 300 seconds, so with a 300 s poll a single failed call leaves the next round waiting; 120 s or less is what a live deployment wants.

The Worker adds at most one `simple/price` call a minute and two calls per token every five minutes, however many phones ask.
