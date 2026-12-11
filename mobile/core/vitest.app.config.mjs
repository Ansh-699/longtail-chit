// The same tests against the app's install (mobile/node_modules): its
// @solana/kit, with chit-client and rollup-kit-web resolved against it as
// the app bundles them. Both installs are on @solana/kit 8.6.0.
// Needs both installs: `pnpm install` at the root and in mobile/.
import { fileURLToPath } from "node:url";

const app = (path) => fileURLToPath(new URL(`../node_modules/${path}`, import.meta.url));

export default {
  resolve: {
    alias: [
      { find: /^@solana\/kit$/, replacement: app("@solana/kit/dist/index.node.mjs") },
      { find: /^chit-client$/, replacement: app("chit-client/src/index.ts") },
      { find: /^rollup-kit-web$/, replacement: app("rollup-kit-web/dist/index.js") },
    ],
  },
};
