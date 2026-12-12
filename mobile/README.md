# Chit for Android

The Chit app for the Solana Seeker: savings circles whose rounds are sealed-bid auctions. What Chit is, its program and its services are in the [repository's README](../README.md); this file is about the app.

## Started from Solana Mobile's official template

This app was started from Solana Mobile's official **`expo-kit-pinocchio`** template ([solana-mobile/templates](https://github.com/solana-mobile/templates) at commit `44efac78c3391a896c84e4521917995bc7f057cf`, 1 Dec 2026), with the Privy login wiring taken from the **`sample-expo-kit-privy`** template at the same commit. The equivalent command is:

```sh
npx solana-mobile@latest create chit-mobile --template expo-kit-pinocchio
```

The files were taken from the templates repository at that commit, which is what the CLI (`solana-mobile` 0.6.0) copies, and the CLI's one edit was applied: its rename rule, the template's name to "Chit" under `src/app`. The history shows each step (hashes as on the branch `mobile-template`):

| Commit                                                                            | What it does                                                                                                          |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `5420a44` mobile: start from Solana Mobile's official expo-kit-pinocchio template | The template exactly as the CLI writes it; `diff -r` against the template shows the renamed identity and nothing else |
| `1e7ac0e` mobile: remove the template's hello_world program                       | The example program removed (below)                                                                                   |
| `f2eb708` mobile: port Chit onto the template                                     | Chit's screens and logic on the template; the commits after it install, type-check, lint, format and bundle it        |

**Removed, and why.** The template ships a Pinocchio example program, `hello_world` (`program/`: the program, its Codama IDL and generated client), with the `codama` and `@codama/renderers-js` devDependencies, the `codama:js` and `program:*` scripts, a counter screen that calls it and `@solana/transaction-confirmation`, which only that screen used. Chit's program is [`programs/chit`](../programs/chit) at the repository root, built and tested there, and the app reaches it through [`clients/chit`](../clients/chit), so all of that went. So did the template's example home screen, account hooks, address link, network switcher, utilities and `og-image.png`, which Chit does not use: Chit runs on the one cluster its build names.

**Kept from the template:** `index.js`, the Uniwind setup and per-project Metro cache in `metro.config.js`, `eslint.config.js`, `.prettierrc`, `.prettierignore`, `.gitignore`, `LICENSE` (Apache-2.0, the same licence as Chit), the providers in `src/app/_layout.tsx` (react-query, the network provider in `src/features/network`, `MobileWalletProvider` from `@wallet-ui/react-native-kit`), `src/global.css`, the scripts (`android`, `android:build`, `build`, `ci`, `dev`, `doctor`, `format`, `lint` and the rest) and every dependency at the template's version.

**From `sample-expo-kit-privy`:** `polyfill.js` (`fast-text-encoding`, then `react-native-quick-crypto`), the `jose` fix in `metro.config.js`, the Privy packages and their peers at the sample's versions, and the sign-in: Privy writes a Sign-In-With-Solana message naming the app's scheme, the wallet signs it through Mobile Wallet Adapter, Privy issues the session.

**Added for Chit:** the screens in `src/app` (three tabs, a circle, create, join, practice), `src/lib` (app state, platform modules, shared parts, theme), the home screen widget `src/widgets/NextDue.tsx`, the web demo in `demo/`, `eas.json`, and `core/`, the app's tested logic.

## How it signs

- **The phone wallet** signs and sends mainnet transactions only (creating and joining a circle, deposits, opening a session), through Mobile Wallet Adapter with `useMobileWallet()`. Its `signAndSendTransactions`, the method Mobile Wallet Adapter 2.0 requires of every wallet, signs and sends; the app then waits until the cluster confirms the signature and explains a failure in the program's words (`core/wallet.ts`, `sendWithWallet`). Only a wallet that answers that it has no such method (JSON-RPC `-32601`) is asked to sign alone (`signTransactions`), and [rollup-kit](../../rollup-kit)'s `execute` sends. The app waits for the wallet's answer until it is back in front.
- **The session key** lives in `expo-secure-store`, is authorised once on mainnet in the same transaction as joining, and then signs every rollup transaction (paying, bidding, asking for a withdrawal) and the private rollup's login, with no wallet prompt. A withdrawal only ever pays the owner's own token account.
- **Privy** is login only.

## Layout

```
src/app/            routes: (tabs)/{index,record,settings}, circle/[id], create, join, practice, _layout
src/features/       network/ (the template's network provider)
src/lib/            app.tsx (state, the wallet, react-query reads), platform.ts, parts.tsx, theme.ts
src/widgets/        NextDue.tsx
core/               the logic: chain, model, session, tee, push, wallet, worker; test/
demo/               the web demo's stand-ins (CHIT_DEMO=1)
```

`core/` is also a package of the repository's own pnpm workspace (`chit-mobile-core`), so its tests run without Expo. That install gives it a `node_modules` of its own; the app's `tsconfig.json` maps the kit and the two clients to this app's packages, and Metro, which watches only this folder, resolves them here anyway, so the app has one kit.

## Versions

Every dependency of the template is at the template's version: `expo` ~58.0.20 (58.0.26 installed), `react-native` 0.88.0, `react` 19.3.0, `@solana/kit` ^8.4.0 (8.6.0), `@wallet-ui/react-native-kit` ^4.4.1 (4.4.2), `typescript` ~6.0.3. None is bumped. The Privy set is the sample's (`@privy-io/expo` ^0.65.5). Chit's own packages are at the versions Expo SDK 58.0 bundles where it lists them, and otherwise at the versions Chit used before.

`chit-client` asks for `@solana/kit` ^8.6.0 and `rollup-kit-web` for ^5.5.1 or ^8.6.0, so both resolve against the template's kit (8.6.0) with no override: the app has one kit, and the overrides are the template's own. `pnpm test:mobile:app` at the repository root runs `core/`'s tests on this install.

## Commands

```sh
pnpm install            # this folder is its own pnpm root (pnpm-workspace.yaml)
pnpm typecheck
pnpm lint:check && pnpm format:check
pnpm export:android     # the Android JavaScript bundle, in dist/android
pnpm demo:web           # screens on fixtures and offline practice at http://127.0.0.1:8799/practice
pnpm android            # a development build on a device (needs the Android SDK)
pnpm build:preview      # an APK through EAS (needs an Expo account)
```

From the repository root: `pnpm test:mobile` (the logic, on the workspace's install), `pnpm test:mobile:app` (the same tests on this install) and `bash scripts/bundle-scan.sh mobile/dist/android`.

From the repository root, `pnpm test:browser` verifies practice in Chrome at 320, 390 and 1280 pixels, including auctions, shared settings, draws, reload and replay. See the [browser test guide](../README.md#browser-regression-test) for options.

The demo defaults to a five-seat offline auction at [/practice](http://127.0.0.1:8799/practice). Place a bid, wait one minute or settle the round immediately, then inspect each payout under **Rounds** and check **Members** for winners. Choose three or five members, 5, 10, 25 or 100 credits per member, and either an auction or a random draw. Enter `CHIT-3-25-DRAW` at [/join](http://127.0.0.1:8799/join) to try a three-round draw. A code shares the setup only. Each person plays separately with bots. Refreshing restores progress. This simulation has no network, wallet or funds. Android also opens practice when program, mint or Privy identifiers are missing.

A connected build reads its cluster, program, validator, public endpoints, mints and Privy app and client IDs from `extra` in `app.json`. Set `rollupLogin` to match the validator. For push, `app.config.js` reads the Firebase client file from the EAS file variable `GOOGLE_SERVICES_JSON`. The widget task handler in `src/widgets/NextDue.tsx` reads the chosen schedule from secure storage and opens the app when tapped. It stores no quotes.

The app uses two local file dependencies. Keep `../clients/chit` and the built `../../rollup-kit` available when installing from `mobile/`. A cloud build must include the sibling kit or fetch its pinned revision before installing. A checkout containing only this repo lacks that dependency. See the [runbook](../docs/runbook.md) for configured practice funding.

## Android practice APK

The [practice workflow](../.github/workflows/practice-apk.yml) sets `CHIT_PRACTICE_APK=1` and builds a release variant for ARM64 phones using the template test key. GitHub Actions checks the package name, signature and embedded JavaScript. The practice package omits the contribution widget and blocks camera, microphone, notification and external storage permissions. This variant skips release minification. Download and unzip the `chit-practice-arm64` artifact from a successful run. The separate `in.ansht.chit.practice` package opens the offline savings circle. Keep this test build out of store submissions. The connected app requires its own signing key and configuration.

## Not verified

Mobile Wallet Adapter, Privy's sign-in, the session key on Hermes, the camera, notifications and the widget still need physical device testing. In Privy's dashboard, Solana wallet login and Solana embedded wallets are still off, and `in.ansht.chit` must be added as an allowed native app id.
