# Chit Cloudflare site

[Open the site](https://chit.ansht.in) or inspect the [current unit prices](https://chit.ansht.in/v1/units).

One Worker, `longtail-chit`, serves the website, the unit prices and the devnet faucet at `chit.ansht.in`.

## The website

The website is the app's web build (`CHIT_WEB=1`) and it is read-only. It has no wallet, signs nothing and sends nothing. Circles are joined from the Android app.

What it shows is read by the browser itself, from the same Solana devnet deployment the Android build uses (`mobile/app.json`):

| Read | From |
| --- | --- |
| Whether the price feed is landing, the open table, the bots, the hosted tables that finished | Chit's devnet service, `https://api.ansht.in/chit/status` |
| The circles on devnet (at most ten), a circle's seats and rounds, a wallet's repayment record | `https://rpc.magicblock.app/devnet`, and `https://api.devnet.solana.com` when the first cannot answer |
| The running copy of a circle that is delegated | MagicBlock's rollup, `https://devnet-as.magicblock.app` |

All four origins accept requests from this website (checked on 14 Dec 2026 with a CORS preflight for `https://chit.ansht.in`, with the headers the Solana client sends), so nothing is proxied through the Worker. The page's `Content-Security-Policy` allows connections to those four origins and to the site itself, and to nothing else.

| Path | What it is |
| --- | --- |
| `/` | Chit on Solana devnet: the service's state, the circles on devnet now, recently finished tables with explorer links, a record lookup, where the Android app is |
| `/circle/<address>` | One circle, read-only |
| `/record` | The record lookup on its own page |
| `/docs` | The docs: how Chit works end to end, with diagrams. A static page written into the build by `scripts/docs-site.py` from `docs/README.md`, with its diagrams under `/docs/diagrams/` |
| `/tutorial` | The simulated circle. It runs in the browser, keeps its state in the browser's storage and says on the page that nothing is sent to Solana |
| `/practice`, `/join` | Redirect to `/tutorial`. They were the simulation's two addresses when it was the whole site |
| `/favicon.png` | The icon a wallet shows beside the app's name when the Android app asks to connect |
| anything else | 404, with a page that says the address does not exist and links to `/` and `/tutorial` |

The app's wallet screens (`/create`, `/settings`, `/plan`) are not part of the website and answer that 404. No app link file (`/.well-known/assetlinks.json`) is served: the devnet APK is signed with the template test key, which is public. `site.mjs` holds this table and the policy; `worker.mjs` adds the two `/v1` routes.

## Live prices

The Worker accepts GET and HEAD, and POST on `/v1/faucet` only. A request to `/v1/units` fetches one fixed CoinGecko Pro basket using the Worker's `COINGECKO_API_KEY` secret. It returns five USDC prices, attribution and the oldest source timestamp. A gram of gold uses the PAX Gold price divided by 31.1034768 grams per troy ounce. Bitcoin and gold use the actual USDC/USD conversion. Query parameters, bids and wallet addresses never reach CoinGecko.

The edge caches converted units for up to 120 seconds and the browser keeps the quote in memory. If a source is missing, over 30 seconds ahead, at least five minutes old or invalid, the Worker returns HTTP 503. The tutorial remains usable in credits. It hides the conversions and offers **Retry rates**. The Android app uses the same HTTPS endpoint.

## Devnet faucet

The same Worker serves `POST /v1/faucet` and `GET /v1/faucet`. The route logic and its limits are in [`worker/`](../../worker/README.md); `worker.mjs` imports them and exports the `FaucetLedger` Durable Object class. Only the Android app calls the routes, natively (the website is read-only), so they send no CORS headers.

`wrangler.json` carries everything the faucet needs except its secrets:

- the Durable Object binding `FAUCET_LEDGER` and the migration `v1` that creates the SQLite-backed class `FaucetLedger`;
- the rate-limit binding `FAUCET_LIMIT`, 5 requests a minute from one client (`namespace_id` 7301 is a number chosen here; it must not be used by another rate limiter in the account);
- the vars `CHIT_PROGRAM_ID`, `PRACTICE_MINT`, `FAUCET_DAILY_MEMBERS` and `FAUCET_DAILY_CI`.

No KV namespace is needed. The secrets are:

| Secret | What it is |
| --- | --- |
| `FAUCET_KEYPAIR_JSON` | The faucet key, as `solana-keygen` writes it. It signs and pays for each drip and holds the SOL and practice tokens it hands out. |
| `HELIUS_RPC_URL` | A devnet RPC URL. When it turns a request away (a key whose credits are used up answers 429) or cannot be reached, the faucet asks the public `https://rpc.magicblock.app/devnet` instead. Either node must report devnet's genesis hash before the faucet asks it anything else, and it sends nowhere else. |
| `SERVICE_TOKEN` | Optional. A request with `Authorization: Bearer <SERVICE_TOKEN>` is counted against `FAUCET_DAILY_CI` instead of the member limits. |

Until `FAUCET_KEYPAIR_JSON` and `HELIUS_RPC_URL` are both set, the two routes answer 503 "The faucet is not open yet." and the rest of the site is unaffected, so the Worker can be published first. The faucet also answers 503 "The faucet is empty." while its key holds under 0.01 SOL or under 100 practice tokens in its own token account.

## Rebuild and verify locally

Use Node 24, Chrome and the dependencies from the [setup guide](../../README.md#setup). From this directory, build a fresh export of the website. Expo runs with an empty environment to keep credentials out of the web bundle; the deployment it reads is `mobile/app.json`, which is public.

```sh
set -e
out="$PWD/public"
(
  cd ../../mobile
  rm -rf "$out"
  env -i PATH="$PATH" HOME="$HOME" CHIT_WEB=1 EXPO_NO_DOTENV=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 CI=1 \
    node_modules/.bin/expo export --platform web --max-workers 2 --output-dir "$out"
  rm "$out/metadata.json"
  bash ../scripts/bundle-scan.sh "$out"
  python3 ../scripts/docs-site.py "$out"
)
```

The last line writes the docs page, `public/docs/index.html`, and its diagrams from [docs/README.md](../../docs/README.md) and the SVGs in `docs/diagrams/`. It runs after the bundle scan on purpose: the docs name the environment variables, which the scan rejects in an app bundle, and they hold no value. It needs `python3` with its `markdown` module and nothing else; after a change to a diagram, render the SVGs again first with `python3 scripts/docs-site.py --render` (mermaid-cli, from the repository root).

Two checks run on that build, both in headless Chrome. From the repository root:

```sh
WEB_DIR=deploy/cloudflare/public pnpm test:browser
```

answers the service, the RPC and the rollup from canned replies and checks the empty state, a forming table and its page, the open table drawn before the listing of every circle answers, the second RPC, record lookups, the tutorial link and the not-found page, under this Worker's page rules and policy. Then, with the build served locally,

```sh
node mobile/web/serve.mjs 8799 deploy/cloudflare/public &
node deploy/cloudflare/verify.mjs http://127.0.0.1:8799 --pages
```

loads the same pages against the real devnet with nothing mocked. `--pages` skips the two `/v1` routes, which the local server does not have.

To run the Worker itself, store a single `COINGECKO_API_KEY` assignment in a private file outside the checkout and set `CHIT_ENV_FILE` to its path.

```sh
../../worker/node_modules/.bin/wrangler dev --local --config wrangler.json --ip 127.0.0.1 --port 8925 --inspector-port 9925 --env-file "$CHIT_ENV_FILE"
```

Run `pnpm test:worker` from the repository root for deterministic tests of the page rules and the policy, cache expiry, malformed sources, request sharing, rate limits, unavailable credentials and the faucet.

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

`verify.mjs` needs the unit prices and the faucet to answer 200, then checks the pages against the real devnet as above.

Keep `ASSETS`, `run_worker_first` and disabled HTML rewriting in `wrangler.json` so the Worker handles navigation and the API. Keep the `v1` migration too: the faucet's counters live in the class it creates.
