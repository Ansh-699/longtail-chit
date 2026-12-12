# Chit Cloudflare practice site

https://chit.ansht.in

The root redirects to `/practice`. The Expo web demo stores practice bids and outcomes in local storage. Fixture circles use a mock wallet. The Android build is separate. This build has no wallet signing, live data, settlement, API keys or blockchain access. The Worker accepts only GET and HEAD.

## Rebuild and verify locally

With the mobile dependencies installed, build a fresh practice export from this directory. The clean environment and Expo flags keep local wallet configuration out of the site.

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
wrangler dev --local --config wrangler.json --ip 127.0.0.1 --port 8925
```

In a second terminal run `node verify.mjs` from the same directory. This uses the project’s Playwright installation and Google Chrome. It checks desktop animation, reduced motion, pause across screen changes, mobile practice, direct links, same-origin requests and rejected writes. The locally hosted Outfit font and its open font license ship with the web export.

Use `wrangler.json` for the custom domain. The only deployed files are the bundled `worker.mjs` and `public/` assets. Keep the `ASSETS` binding, `run_worker_first` and disabled HTML rewriting so the Worker handles navigation.


## Publish the preview

Run these commands from `deploy/cloudflare` after building and verifying the local site. Wrangler uses the authenticated Cloudflare account and provisions the custom domain with TLS. This Worker requires no secrets.

```sh
wrangler deploy --config wrangler.json --dry-run
wrangler deploy --config wrangler.json
node verify.mjs https://chit.ansht.in
```
