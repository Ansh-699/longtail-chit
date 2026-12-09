# Runbook

Nothing here has been done yet: there is no deployment. These are the steps the code is written for, in the order they would be taken, and what to look at when something stops.

## First deployment (devnet)

1. **Keys.** Generate a program keypair, a reporter keypair (it also pays for the scheduler's transactions) and an attester keypair. Fund the reporter and the attester. Back them up; none goes in a repository.
2. **Mints.** Devnet USDC, and a practice mint you create (6 decimals). Bots and testers hold the practice mint.
3. **Build and deploy.** `node scripts/deploy.mjs` prints the commands. Build the program, `chitd` and the app with the same `CHIT_PROGRAM_ID`.
4. **Initialise.** `node scripts/deploy.mjs --send ...` sends `init_config` (first come, first served: do it in the same sitting as the deploy) and `init_ref`. `--validator` picks rollup mode; without it the program is in local mode for good, since the validator cannot be changed afterwards.
5. **Spike.** Run `scripts/devnet-e2e.mjs --send` in commit and reveal mode against `devnet-as.magicblock.app` first. Then deploy a second copy against the private rollup and run `scripts/spike-sealed.mjs`. Only if its checks pass are `Tee` circles offered.
6. **chitd.** Install `services/chitd/deploy/chitd.service`, write `/etc/chit/chitd.env` with the names in `.env.example`, start it, and watch `GET /status`: each slot's `lastLandedAt` should move within `POST_WHEN_AGE_S`.
7. **Worker.** Create the KV namespace, put its id and the program id in `worker/wrangler.jsonc`, set the secrets with `wrangler secret put`, deploy. Check `GET /v1/units`.
8. **App.** Fill `extra` in `mobile/app.json` per EAS profile (program id, validator, endpoints, mints, Privy ids), add `google-services.json` as an EAS file secret, `eas build --profile preview --platform android`, install the APK on a Seeker.

## What to watch

| Signal | Where | Meaning |
| --- | --- | --- |
| `/healthz` is 503 | chitd | no reference post has landed for 30 s |
| a slot's `stopped` is set | chitd `/status` | its source is stale, degraded or unreachable; the reason is the text |
| `coingeckoBudget.refused` rises | chitd `/status` | the month's call budget is spent |
| `scheduler.sent.tick` rises | chitd `/status` | the crank is late and the service is ticking for it |
| `scheduler.sent.pay` rises | chitd `/status` | post-commit actions are being dropped |
| `scheduler.lastError` | chitd `/status` | the last failed pass, without secrets |
| a circle's lamports in the rollup | RPC | under about 0.005 SOL it will soon be unable to commit |

## When something stops

**Rounds do not open.** `tick` refuses with `StaleRef` when the unit's value is older than 300 s. Look at the slot in `/status`. If CoinGecko is down, nothing is lost: circles wait, and the round opens with the next fresh value.

**A round does not settle.** `tick` is permissionless: send it yourself (`chit.tick` in the client). If it fails with a commit error, the circle is out of lamports in the rollup: top it up.

**A withdrawal was requested and nothing arrived.** The commit landed and its action did not run. `pay` is idempotent and anyone can send it; chitd does within 30 s. If the commit itself has not landed, mainnet does not know the withdrawal yet and `pay` sends nothing: wait for the commit.

**`pay` keeps failing for one member.** It pays only into the wallet's own associated token account, which existed when the member joined. If the member closed it since, they open it again (any wallet does this when it receives the token) and `pay` goes through.

**The rollup restarted.** `Ref`, `Live` and any crank are gone; the circle is back at its last commit. Send `init_ref`; chitd posts, sends `seal` (which creates `Live` again and, in a `Tee` circle, the permission) and `schedule`. A round that was open opens again and its window restarts; seats that had paid stay paid. Bids placed before the restart are lost and must be placed again.

**The reporter key is compromised.** `set_config` with a new reporter. A reporter can only post reference values inside the move cap (10% at most per post), so the damage in one round is a contribution that is off by that much.

**The attester key is compromised.** `set_config` with a new attester. A false attestation lets a wallet without a Genesis Token join; it cannot move funds.

**Stop everything.** `set_config` with pause bits: 1 stops new circles and joins, 2 deposits and guarantees, 4 payouts. Rounds already running in the rollup are not paused: members' money in a running circle is only reachable through the circle's own rules.

## A circle from the outside

`pnpm e2e:dry` prints the transactions of a whole circle. The same client calls work from a script against a live circle: `readCircle` in `mobile/src/chain.ts` returns both the rollup's and mainnet's copy, and `ledger` in `programs/chit/src/round.rs` is the identity to check them with.
