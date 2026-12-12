const { getDefaultConfig } = require('expo/metro-config')
const { withUniwindConfig } = require('uniwind/metro') // make sure this import exists
const path = require('path')

/** @type {import('expo/metro-config').MetroConfig} */
const config = getDefaultConfig(__dirname)

// Apply uniwind modifications before exporting
const uniwindConfig = withUniwindConfig(config, {
  // relative path to your global.css file
  cssEntryFile: './src/global.css',
  // optional: path to typings
  dtsFile: './src/uniwind-types.d.ts',
})

// Chit, on top of the template:
//
// * core/ is the app's logic and also a package of the repository's own
//   workspace, whose install gives it a node_modules of its own (for its
//   tests). Those links point into the
//   repository's store, outside this project, which is all Metro watches,
//   so core/'s imports fall through to this app's node_modules: the bundle
//   holds the template's kit 8 and nothing else (checked on the source map).
// * With CHIT_DEMO=1, a web build that renders the screens from the
//   program's fixture accounts, for the README's screenshots (demo/). It
//   swaps src/lib/platform.ts and the native-only modules for stand-ins.
//   No Android build is affected.
const demo = process.env.CHIT_DEMO === '1'
const PLATFORM = path.resolve(__dirname, 'src/lib/platform.ts')
const STAND_INS = {
  '@privy-io/expo': 'demo/privy.tsx',
  '@wallet-ui/react-native-kit': 'demo/wallet-ui.tsx',
  'expo-notifications': 'demo/native.ts',
  'react-native-android-widget': 'demo/native.ts',
  'react-native-quick-crypto': 'demo/native.ts',
}
if (demo)
  uniwindConfig.watchFolders = [
    ...(uniwindConfig.watchFolders ?? []),
    path.resolve(__dirname, '../clients/chit/fixtures'),
  ]

const defaultResolveRequest = uniwindConfig.resolver.resolveRequest

uniwindConfig.resolver.resolveRequest = (context, moduleName, platform) => {
  const web = demo && platform === 'web'
  if (web && STAND_INS[moduleName])
    return { type: 'sourceFile', filePath: path.resolve(__dirname, STAND_INS[moduleName]) }

  // From sample-expo-kit-privy: `jose` (under Privy) must resolve to its browser build.
  if (moduleName === 'jose') {
    const ctx = {
      ...context,
      unstable_conditionNames: ['browser'],
    }

    return ctx.resolveRequest(ctx, moduleName, platform)
  }

  const resolved = defaultResolveRequest
    ? defaultResolveRequest(context, moduleName, platform)
    : context.resolveRequest(context, moduleName, platform)
  if (web && resolved.type === 'sourceFile' && resolved.filePath === PLATFORM)
    return { type: 'sourceFile', filePath: path.resolve(__dirname, 'demo/platform.ts') }
  return resolved
}

// Cache transforms per project; the machine-wide Metro cache can serve stale transforms from other projects.
uniwindConfig.cacheStores = ({ FileStore }) => [
  new FileStore({ root: path.join(__dirname, 'node_modules', '.cache', 'metro') }),
]

module.exports = uniwindConfig
