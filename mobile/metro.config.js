// Expo's Metro configuration, plus:
//
// * the one change Privy's Expo SDK needs: `jose` (under
//   @privy-io/js-sdk-core) would resolve to its Node build, which imports
//   `crypto`; React Native needs its browser build;
// * with CHIT_DEMO=1, a web build that renders the screens from the
//   program's fixture accounts, for the README's screenshots (demo/). It
//   swaps lib/platform.ts and the native-only modules for stand-ins. No
//   Android build is affected.
const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
const demo = process.env.CHIT_DEMO === "1";
const PLATFORM = path.resolve(__dirname, "lib/platform.ts");
const STAND_INS = {
  "@privy-io/expo": "demo/privy.tsx",
  "@solana-mobile/mobile-wallet-adapter-protocol": "demo/native.ts",
  "expo-notifications": "demo/native.ts",
};
if (demo) config.watchFolders = [...(config.watchFolders ?? []), path.resolve(__dirname, "../clients/chit/fixtures")];

config.resolver.resolveRequest = (context, moduleName, platform) => {
  const web = demo && platform === "web";
  if (web && STAND_INS[moduleName]) return { type: "sourceFile", filePath: path.resolve(__dirname, STAND_INS[moduleName]) };
  const resolved = moduleName === "jose" ? context.resolveRequest({ ...context, unstable_conditionNames: ["browser"] }, moduleName, platform) : context.resolveRequest(context, moduleName, platform);
  if (web && resolved.type === "sourceFile" && resolved.filePath === PLATFORM) return { type: "sourceFile", filePath: path.resolve(__dirname, "demo/platform.ts") };
  return resolved;
};

module.exports = config;
