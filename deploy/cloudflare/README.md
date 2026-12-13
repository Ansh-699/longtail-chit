# Chit Cloudflare practice site

[Open practice](https://chit.ansht.in) or inspect the [current unit prices](https://chit.ansht.in/v1/units).

Chit redirects the root URL to `/practice`. Each credit represents one simulated USDC. The Expo web app stores the circle, bids and preferred display currency on the device. Practice runs with bots and prepaid credits. Read-only sample accounts on the other demo screens come from LiteSVM fixtures. This deployment has no wallet signing or blockchain settlement.

## Live prices

The practice Worker accepts GET and HEAD. A request to `/v1/units` fetches one fixed CoinGecko Pro basket using the Worker's `COINGECKO_API_KEY` secret. It returns five USDC prices, attribution and the oldest source timestamp. A gram of gold uses the PAX Gold price divided by 31.1034768 grams per troy ounce. Bitcoin and gold use the actual USDC/USD conversion. Query parameters, bids and wallet addresses never reach CoinGecko.

The edge caches converted units for up to 120 seconds and the browser keeps the quote in memory. If a source is missing, over 30 seconds ahead, at least five minutes old or invalid, the Worker returns HTTP 503. Practice remains usable in credits. The app hides the conversions and offers **Retry rates**. The practice APK uses the same HTTPS endpoint. A configured Android client can supply its own Worker URL.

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

Then publish the bundled Worker and static assets and check the custom domain.

```sh
../../worker/node_modules/.bin/wrangler deploy --config wrangler.json --dry-run
../../worker/node_modules/.bin/wrangler deploy --config wrangler.json
node verify.mjs https://chit.ansht.in
```

Keep `ASSETS`, `run_worker_first` and disabled HTML rewriting in `wrangler.json` so the Worker handles navigation and the API.
