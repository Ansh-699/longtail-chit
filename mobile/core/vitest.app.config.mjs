// The same tests against the app's install (mobile/node_modules):
// @solana/kit 8, with chit-client and rollup-kit-web resolved against it as
// the app bundles them. The workspace install alone runs them on kit 5.5.1.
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
