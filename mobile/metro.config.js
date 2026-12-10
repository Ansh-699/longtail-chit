// Expo's Metro configuration, plus the one change Privy's Expo SDK needs:
// `jose` (under @privy-io/js-sdk-core) would resolve to its Node build,
// which imports `crypto`; React Native needs its browser build.
const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === "jose") return context.resolveRequest({ ...context, unstable_conditionNames: ["browser"] }, moduleName, platform);
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
