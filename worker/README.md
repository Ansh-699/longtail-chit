# Chit Worker routes

`worker/` is a library of routes. It is not deployed on its own in this round: Cloudflare deployments go only to the existing Worker projects on ansht.in, so there is no `chit-api` Worker and no `chit-api.ansht.in`.

The site Worker `longtail-chit` (`deploy/cloudflare/worker.mjs`, on `https://chit.ansht.in`) imports what it serves from here. Its bindings, vars, secrets and deploy steps are in [`deploy/cloudflare/README.md`](../deploy/cloudflare/README.md).

| Route | Code | Served |
| --- | --- | --- |
| `POST /v1/faucet`, `GET /v1/faucet` | `src/faucet.ts`, `src/ledger.ts` | Yes, by the site Worker |
| `GET /v1/units` | `src/coingecko.ts` | The site Worker has its own handler, built on `unitsFrom` and `plan` from this file |
| `GET /v1/token/:mint`, `GET /v1/cg/*` | `src/coingecko.ts` | No |
| `GET /v1/nonce`, `GET /v1/sgt/nonce` | `src/auth.ts` | No |
| `POST /v1/sgt/verify` | `src/sgt.ts` | No |
| `POST /v1/push/register`, `POST /v1/push/send` | `src/push.ts` | No |

The unserved routes stay in the code and under test. The devnet build switches off what they are for: test-token tables make no Seeker check, so nothing asks for a Genesis Token attestation or its nonce, and push is off until there is a Firebase project. `src/index.ts` still routes all of them, for the tests and for a local run.

## The faucet

`POST /v1/faucet` with `{ "wallet": "<base58>" }` brings a wallet up to 0.005 SOL (when it holds under 0.0034) and to 100 practice tokens (when it holds under 60), in one transaction the faucet key signs and pays for. It answers `{ signature, lamports, tokens, explorer, confirmed }`, or `{ signature: null, reason }` when the wallet needs nothing. A refusal is `{ error }` with one sentence: 400 for a bad address, 429 for a limit, 503 when the faucet is empty, not open or cannot check, 502 when the transaction did not go through.

`GET /v1/faucet` answers `{ address, lamports, tokens, dripsToday, dailyCap }`, cached for 15 seconds.

Limits per UTC day, counted in the Durable Object `FaucetLedger` before anything is sent:

- 3 drips for one wallet, and one request at a time.
- 6 drips for one client: an IPv4 address, or the /64 of an IPv6 address.
- `FAUCET_DAILY_MEMBERS` (10) drips that take SOL from the faucet: a transfer, or the rent of a new token account.
- `FAUCET_DAILY_CI` (20) drips asked for with `Authorization: Bearer <SERVICE_TOKEN>`. These skip the per-client rule and are not counted as members'.

In front of those, the rate-limit binding allows 5 requests a minute from one client. A drip that moves tokens only has no daily total of its own: it costs the faucet a 5,000-lamport fee and at most 100 tokens, under the per-wallet and per-client rules.

A reservation is released only when the cluster refused the transaction, so nothing left the faucet. Until `FAUCET_KEYPAIR_JSON`, `HELIUS_RPC_URL` and the `FAUCET_LEDGER` binding all exist, both routes answer 503 "The faucet is not open yet."

## Checks

```sh
pnpm --filter chit-worker test
pnpm --filter chit-worker typecheck
```

The faucet tests run the real `FaucetLedger` class over `node:sqlite` against a fake cluster. `test/practice.test.mjs` covers the site Worker, including how it serves the faucet.

`pnpm --filter chit-worker dev` runs every route locally with `wrangler.jsonc`. That file is for local runs only. Do not deploy with it.
