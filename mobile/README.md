# Chit for Android

The Chit app for the Solana Seeker: savings circles whose rounds are sealed-bid auctions. What Chit is, its program and its services are in the [repository's README](../README.md); this file is about the app.

## Built on Solana Mobile's official template

This app is built on Solana Mobile's official **`expo-kit-pinocchio`** template ([solana-mobile/templates](https://github.com/solana-mobile/templates) at commit `44efac78c3391a896c84e4521917995bc7f057cf`, 1 Dec 2026), with the Privy login wiring taken from the **`sample-expo-kit-privy`** template at the same commit. The template's create command, in the form the templates repository's README gives:

```sh
npx solana-mobile@latest create -t expo-kit-pinocchio
```

That command was not run for this folder. The files were taken from the templates repository at that commit (its folder `mobile/expo-kit-pinocchio`), which is what the CLI (`solana-mobile` 0.6.0) copies, and the CLI's one edit was applied: its rename rule, the template's name to "Chit" under `src/app`.

Chit's first screens were written on 9 Dec 2026 without the template. On 10 Dec this folder was moved onto it in three steps:

| Step                                        | What it did                                                                                                            |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Replace the folder with the template        | The template exactly as the CLI writes it; `diff -r` against the template showed the renamed identity and nothing else |
| Remove the template's `hello_world` program | The example program removed (below)                                                                                    |
| Port Chit onto the template                 | Chit's screens and logic on the template; the work after it installs, type-checks, lints, formats and bundles it       |

Those three steps are commits of the working repository. The public repository is a snapshot with its own history and does not hold them. What can be checked in either: `package.json` names the template and its commit, every script and dependency kept from the template is as the template has it, and `.prettierrc`, `LICENSE`, `src/features/network/network-provider.tsx` and `src/features/network/use-network.tsx` are still the template's own files, unchanged. On 14 Dec 2026 the four were compared with the template's folder at that commit and were the same byte for byte.

**Removed, and why.** The template ships a Pinocchio example program, `hello_world` (`program/`: the program, its Codama IDL and generated client), with the `codama` and `@codama/renderers-js` devDependencies, the `codama:js` and `program:*` scripts, a counter screen that calls it and `@solana/transaction-confirmation`, which only that screen used. Chit's program is [`programs/chit`](../programs/chit) at the repository root, built and tested there, and the app reaches it through [`clients/chit`](../clients/chit), so all of that went. So did the template's example home screen, account hooks, address link, network switcher, utilities and `og-image.png`, which Chit does not use: Chit runs on the one cluster its build names.

**Kept from the template:** `index.js`, the Uniwind setup and per-project Metro cache in `metro.config.js`, `eslint.config.js`, `.prettierrc`, `.prettierignore`, `.gitignore`, `LICENSE` (Apache-2.0, the same licence as Chit), the providers in `src/app/_layout.tsx` (react-query, the network provider in `src/features/network`, `MobileWalletProvider` from `@wallet-ui/react-native-kit`), `src/global.css`, the scripts (`android`, `android:build`, `build`, `ci`, `dev`, `doctor`, `format`, `lint` and the rest) and every dependency at the template's version.

**From `sample-expo-kit-privy`:** `polyfill.js` (`fast-text-encoding`, then `react-native-quick-crypto`), the `jose` fix in `metro.config.js`, the Privy packages and their peers at the sample's versions, and the sign-in: Privy writes a Sign-In-With-Solana message naming the app's scheme, the wallet signs it through Mobile Wallet Adapter, Privy issues the session.

**Added for Chit:** the screens in `src/app` (three tabs, a circle, create, join, practice), `src/lib` (app state, platform modules, shared parts, theme), the home screen widget `src/widgets/NextDue.tsx`, the read-only website's stand-ins in `web/`, `eas.json`, and `core/`, the app's tested logic.

## How it signs

- **The phone wallet** signs and sends transactions on Solana devnet (the base layer) only: creating and joining a circle, deposits, opening a session. It does so through Mobile Wallet Adapter with `useMobileWallet()`. Its `signAndSendTransactions`, the method Mobile Wallet Adapter 2.0 requires of every wallet, signs and sends; the app then waits until the cluster confirms the signature and explains a failure in the program's words (`core/wallet.ts`, `sendWithWallet`). Only a wallet that answers that it has no such method (JSON-RPC `-32601`) is asked to sign alone (`signTransactions`), and [rollup-kit](https://github.com/Ansh-699/longtail-rollup-kit)'s `execute` sends. The app waits for the wallet's answer until it is back in front.
- **The session key** lives in `expo-secure-store`, is authorised once on Solana devnet (the base layer) in the same transaction as joining, and then signs every rollup transaction (paying, bidding, asking for a withdrawal) and the private rollup's login, with no wallet prompt. A withdrawal only ever pays the owner's own token account.
- **Privy** is off in the devnet build: `extra` names no Privy app, so connecting the wallet is the whole sign-in and nothing is signed for it. `src/lib/privy-login.tsx` holds the sample's sign-in and mounts, with `PrivyProvider`, only when both Privy ids are set.
- **The wallet's own endpoint.** A phone wallet submits a transaction once, with the slot the app read the blockhash at as its minimum. So for a transaction the wallet sends, the app reads the blockhash and that slot at `confirmed` from the cluster's public endpoint (`extra.l1RpcFallbackUrl`), where Solana Mobile's Fake Wallet sends, and waits for the confirmation on its own endpoint (`core/chain.ts` `forWalletSend`). A step the wallet reports it could not submit is offered once more with a new blockhash.

## Layout

```
src/app/            routes: (tabs)/{index,record,settings}, circle/[id], create, join, practice (host your own table: switched off in the devnet build), tutorial, plan, _layout
src/features/       network/ (the template's network provider)
src/lib/            app.tsx (state, the wallet, react-query reads), platform.ts, parts.tsx, Screen.tsx, theme.ts
src/widgets/        NextDue.tsx
core/               the logic: chain, model, session, service, log, transport, tee, push, wallet, worker; test/
web/                the read-only website (CHIT_WEB=1): platform.ts and stand-ins for the native-only modules; serve.mjs serves a build locally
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
pnpm export:web         # the read-only website (CHIT_WEB=1), in dist/web
node web/serve.mjs 8799 # serves dist/web at http://127.0.0.1:8799 under the site Worker's page rules
pnpm android            # a development build on a device (needs the Android SDK)
pnpm build:preview      # an APK through EAS (needs an Expo account)
```

From the repository root: `pnpm test:mobile` (the logic, on the workspace's install), `pnpm test:mobile:app` (the same tests on this install) and `bash scripts/bundle-scan.sh mobile/dist/android`.

From the repository root, `pnpm test:browser` loads the website in headless Chrome at 390 pixels, with the service, the RPC and the rollup answered from canned replies. See the [browser test guide](../README.md#browser-regression-test) for what it checks and its options.

The simulated circle is the website's `/tutorial` page (`/practice` and `/join` redirect to it; [/tutorial](http://127.0.0.1:8799/tutorial) on the local server). It defaults to a five-seat auction. Place a bid, wait one minute or settle the round immediately, then inspect each payout under **Rounds** and check **Members** for winners. **Customize or enter code** offers three or five members, 5, 10, 25 or 100 credits per member, and either an auction or a random draw; `CHIT-3-25-DRAW` is a three-round draw. A code shares the setup only. Each person plays separately with bots. Refreshing restores progress. This simulation has no network, wallet or funds. The Android app reaches the same simulation only from its link, as `/tutorial`, under a banner that says it is simulated. A build whose `extra` lacks the program, validator, test-token mint or an endpoint shows one screen saying so, never the simulation.

The app reads its cluster, program, validator, public endpoints, mints, the service key (`hostAddress`), the faucet's address and its feature switches from `extra` in `app.json`, which holds the devnet deployment and no secret. The bots are not there: they are read from `chitd`'s `/status` when a screen needs them. `features.seekerCircles` and `features.push` are off, and the screens say so. With `seekerCircles` off, "Host your own table" is off too: the root README's "Not verified" list says why. Set `rollupLogin` to match the validator. For push, `app.config.js` reads the Firebase client file from the EAS file variable `GOOGLE_SERVICES_JSON`. The widget task handler in `src/widgets/NextDue.tsx` reads the chosen schedule from secure storage and opens the app when tapped. It stores no quotes.

The app uses two local file dependencies. Keep `../clients/chit` and the built `../../rollup-kit` available when installing from `mobile/`. A cloud build must include the sibling kit or fetch its pinned revision before installing. A checkout containing only this repo lacks that dependency. See the [runbook](../docs/runbook.md) for configured practice funding.

## Android devnet APK

The [workflow](../.github/workflows/practice-apk.yml) (it keeps its file name) sets `CHIT_DEVNET_APK=1`, which names the build "Chit Devnet" with package `in.ansht.chit.devnet`, and builds a release variant for ARM64 phones using the template test key. GitHub Actions checks the package name, the signature, that the configuration inside the APK is `app.json`'s, and that the build asks for no microphone or external storage permission. It keeps the camera (to scan an invite) and notifications (for a reminder set on the phone). This variant skips release minification.

The same job then installs the APK and Solana Mobile's Fake Wallet on an emulator and runs `scripts/android-e2e.py`: a new wallet takes the faucet's test funds, joins the table `chitd` hosts, bids against its two bots, is paid out and returns everything, then signs a plan and opens the tutorial. The script writes `journey.json`, and a second job runs `node scripts/verify-journey.mjs journey.json`, which reads every listed transaction back from Solana devnet and the rollup through public RPC.

A published build is on the repository's [releases page](https://github.com/Ansh-699/longtail-chit/releases) as `chit-devnet-arm64.apk`, with a `SHA256SUMS` file beside it; the root README's "Deployed state" says whether one is published. A run of this workflow also keeps the APK as its `chit-devnet-arm64` artifact. Keep this test build out of store submissions: a release needs its own signing key. The older practice APK (`in.ansht.chit.practice`) was built from an earlier tree and is a separate package.

`react-native-keyboard-controller` (1.22.7, the version Expo SDK 58 lists) keeps a focused field above the keyboard; `react-native-reanimated` and `react-native-worklets`, which it needs and which were already installed at the template's pinned versions, are now direct dependencies so that Babel applies the worklets plugin.

## Not verified

The devnet build has run on an Android emulator with the Fake Wallet only (the workflow above; the root README's "Deployed state" names the runs). It has not run on a phone. Wallets show the app's identity as unverified: `chit.ansht.in` serves no app link file while the APK is signed with the template test key. On a physical phone, with a real wallet, these still need a person: Mobile Wallet Adapter's sign-and-send from a wallet other than the Fake Wallet, the session key on a phone's Hermes, the keyboard on a real keyboard app, the camera, a reminder notification and the widget. Privy's sign-in is switched off and was never run.
