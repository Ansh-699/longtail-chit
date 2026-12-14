# Chit Cloudflare practice site

[Open practice](https://chit.ansht.in) or inspect the [current unit prices](https://chit.ansht.in/v1/units).

Chit redirects the root URL to `/practice`. Each credit represents one simulated USDC. The Expo web app stores the circle, bids and preferred display currency on the device. Practice runs with bots and prepaid credits. Read-only sample accounts on the other demo screens come from LiteSVM fixtures. This deployment has no wallet signing or blockchain settlement.

## Live prices

The practice Worker accepts GET and HEAD, and POST on `/v1/faucet` only. A request to `/v1/units` fetches one fixed CoinGecko Pro basket using the Worker's `COINGECKO_API_KEY` secret. It returns five USDC prices, attribution and the oldest source timestamp. A gram of gold uses the PAX Gold price divided by 31.1034768 grams per troy ounce. Bitcoin and gold use the actual USDC/USD conversion. Query parameters, bids and wallet addresses never reach CoinGecko.

The edge caches converted units for up to 120 seconds and the browser keeps the quote in memory. If a source is missing, over 30 seconds ahead, at least five minutes old or invalid, the Worker returns HTTP 503. Practice remains usable in credits. The app hides the conversions and offers **Retry rates**. The practice APK uses the same HTTPS endpoint. A configured Android client can supply its own Worker URL.

## Devnet faucet

The same Worker serves `POST /v1/faucet` and `GET /v1/faucet`. The route logic and its limits are in [`worker/`](../../worker/README.md); `worker.mjs` imports them and exports the `FaucetLedger` Durable Object class. The Android app calls the routes natively and the web calls them from this origin, so they send no CORS headers.

`wrangler.json` carries everything the faucet needs except its secrets:

- the Durable Object binding `FAUCET_LEDGER` and the migration `v1` that creates the SQLite-backed class `FaucetLedger`;
- the rate-limit binding `FAUCET_LIMIT`, 5 requests a minute from one client (`namespace_id` 7301 is a number chosen here; it must not be used by another rate limiter in the account);
- the vars `CHIT_PROGRAM_ID`, `PRACTICE_MINT`, `FAUCET_DAILY_MEMBERS` and `FAUCET_DAILY_CI`.

No KV namespace is needed. The secrets are:

| Secret | What it is |
| --- | --- |
| `FAUCET_KEYPAIR_JSON` | The faucet key, as `solana-keygen` writes it. It signs and pays for each drip and holds the SOL and practice tokens it hands out. |
| `HELIUS_RPC_URL` | A devnet RPC URL. The faucet checks the genesis hash and sends nowhere else. |
| `SERVICE_TOKEN` | Optional. A request with `Authorization: Bearer <SERVICE_TOKEN>` is counted against `FAUCET_DAILY_CI` instead of the member limits. |

Until `FAUCET_KEYPAIR_JSON` and `HELIUS_RPC_URL` are both set, the two routes answer 503 "The faucet is not open yet." and the rest of the site is unaffected, so the Worker can be published first. The faucet also answers 503 "The faucet is empty." while its key holds under 0.01 SOL or under 100 practice tokens in its own token account.

## Rebuild and verify locally

Use Node 24, Chrome and the dependencies from the [setup guide](../../README.md#setup). From this directory, build a fresh practice export. Expo runs with an empty environment to keep credentials and wallet configuration out of the web bundle.

```sh
set -e
out="$PWD/public"
(
  cd ../../mobile
  env -i PATH="$PATH" HOME="$HOME" CHIT_DEMO=1 EXPO_NO_DOTENV=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 CI=1 \
    node_modules/.bin/expo export --platform web --max-workers 2 --output-dir "$out"
  rm "$out/metadata.json"
  bash ../scripts/bundle-scan.sh "$out"
)
```

Store a single `COINGECKO_API_KEY` assignment in a private file outside the checkout and set `CHIT_ENV_FILE` to its path. Start Wrangler with that file.

```sh
../../worker/node_modules/.bin/wrangler dev --local --config wrangler.json --ip 127.0.0.1 --port 8925 --inspector-port 9925 --env-file "$CHIT_ENV_FILE"
```

In a second terminal run `node verify.mjs` from this directory. Chrome checks all five conversions using the HTTP response, simulates an expired quote once, retries the live endpoint and verifies that the bid survives. It also checks animation, reduced motion, mobile practice, direct links, same-origin requests and rejected writes. The locally hosted Outfit font and its license ship with the web export.

Run `pnpm test:worker` from the repository root for deterministic tests of cache expiry, malformed sources, request sharing, rate limits and unavailable credentials.

## Publish

The `longtail-chit` Worker requires a CoinGecko **Pro** API key. Configure it once through the interactive secret prompt. Keep the key out of Git, Expo settings and public assets.

```sh
../../worker/node_modules/.bin/wrangler secret put COINGECKO_API_KEY --config wrangler.json
```

To open the faucet, set its secrets the same way, in any order, before or after publishing. Each takes effect at once.

```sh
../../worker/node_modules/.bin/wrangler secret put HELIUS_RPC_URL --config wrangler.json
../../worker/node_modules/.bin/wrangler secret put SERVICE_TOKEN --config wrangler.json
../../worker/node_modules/.bin/wrangler secret put FAUCET_KEYPAIR_JSON --config wrangler.json
```

Fund the faucet key before setting `FAUCET_KEYPAIR_JSON`, and check with `curl https://chit.ansht.in/v1/faucet` afterwards: it reports the faucet's address and balances.

Then publish the bundled Worker and static assets and check the custom domain.

```sh
../../worker/node_modules/.bin/wrangler deploy --config wrangler.json --dry-run
../../worker/node_modules/.bin/wrangler deploy --config wrangler.json
node verify.mjs https://chit.ansht.in
```

Keep `ASSETS`, `run_worker_first` and disabled HTML rewriting in `wrangler.json` so the Worker handles navigation and the API. Keep the `v1` migration too: the faucet's counters live in the class it creates.
