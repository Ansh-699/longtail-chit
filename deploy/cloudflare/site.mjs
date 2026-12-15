// The website's pages and static files: which paths load the app, and the headers they carry.
// Plain JavaScript with no imports, so mobile/web/serve.mjs serves a local build under the same rules.

// What a page may read from besides this origin: Chit's devnet service (chitd), the two public
// Solana devnet RPCs, and MagicBlock's rollup. The page reads them directly; all four allow any origin.
export const reads = ["https://api.ansht.in", "https://rpc.magicblock.app", "https://api.devnet.solana.com", "https://devnet-as.magicblock.app"];
export const policy = "default-src 'self'; base-uri 'none'; form-action 'self'; connect-src 'self' " + reads.join(" ")
  + "; frame-src 'none'; frame-ancestors 'none'; img-src 'self' data: blob:; font-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'";

// The website is an Expo single-page app. These paths load its shell; a circle's page is its address.
const screens = new Set(["/", "/tutorial", "/record"]);
const circle = /^\/circle\/[1-9A-HJ-NP-Za-km-z]{32,44}$/;
// The simulation used to be the whole site, at /practice, with its "Use a code" page at /join. It is the tutorial now.
const moved = { "/practice": "/tutorial", "/join": "/tutorial" };
const file = /^\/(?:_expo\/static\/[\w.\/\[\]-]+\.(js|css)|assets\/[\w.@\/-]+\.png)$/;
// Files at the root of the build: the font and its licence, and the icon a wallet shows beside the app's name
// (`identity` in mobile/src/app/_layout.tsx).
const rootFiles = new Set(["/outfit-5.3.1.woff2", "/Outfit-OFL.txt", "/favicon.png"]);
// The docs page and its diagrams: static files that scripts/docs-site.py writes into the build after the export.
const docsPage = "/docs";
const diagram = /^\/docs\/diagrams\/[\w-]+\.svg$/;

// What an address the website does not have answers: a page that says so, with the way home. No script, no request.
const missing = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page not found · Chit</title>
<style>
@font-face { font-family: Outfit; font-weight: 100 900; font-display: swap; src: url('/outfit-5.3.1.woff2') format('woff2'); }
body { margin: 0; padding: 48px 18px; background: #FBF9FF; color: #241A43; font: 17px/1.5 Outfit, system-ui, sans-serif; }
main { max-width: 720px; margin: 0 auto; }
h1 { font-size: 30px; line-height: 36px; letter-spacing: -1px; margin: 0 0 12px; }
p { margin: 0 0 12px; }
a { color: #693CE5; }
a:focus-visible { outline: 3px solid #7241F5; outline-offset: 3px; }
</style>
</head>
<body>
<main>
<h1>This page does not exist</h1>
<p>Chit’s website has no page at this address. The website is read-only: circles are joined from the Android app.</p>
<p><a href="/">Chit on Solana devnet</a> · <a href="/tutorial">How a circle works (simulated tutorial)</a></p>
</main>
</body>
</html>
`;

/** Answers a request for a page or a static file from `assets` (the Worker's ASSETS binding, or anything with its `fetch`). */
export async function site(request, assets) {
  if (!["GET", "HEAD"].includes(request.method)) {
    return new Response(null, {status: 405, headers: {Allow: "GET, HEAD"}});
  }
  const url = new URL(request.url);
  let path;
  try {
    path = decodeURIComponent(url.pathname).replace(/\/$/, "") || "/";
  } catch {
    return new Response(null, {status: 400});
  }
  if (moved[path]) {
    url.pathname = moved[path];
    return new Response(null, {status: 302, headers: {Location: url.href, "Cache-Control": "no-store, no-transform"}});
  }
  const screen = screens.has(path) || circle.test(path);
  if (screen) {
    url.pathname = "/index.html";
  } else if (path === docsPage) {
    url.pathname = "/docs/index.html";
  } else if (rootFiles.has(path) || (file.test(path) || diagram.test(path)) && !path.includes("..")) {
    // Match the asset binding's canonical URL for Expo chunk names.
    url.pathname = path.split("/").map(encodeURIComponent).join("/");
  } else if (path === "/favicon.ico") {
    return new Response(null, {status: 204});
  } else {
    return new Response(request.method === "HEAD" ? null : missing, {status: 404, headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": policy,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store, no-transform",
    }});
  }
  url.search = "";
  const asset = await assets.fetch(new Request(url, request));
  if (!asset.ok && asset.status !== 304) return asset;
  const headers = new Headers(asset.headers);
  headers.set("Content-Security-Policy", policy);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  // The icon and the diagrams keep one name for ever, so they get a day; the hashed bundles and the versioned font get a year.
  const life = url.pathname === "/favicon.png" || diagram.test(path) ? "public, max-age=86400" : "public, max-age=31536000, immutable";
  headers.set("Cache-Control", screen || path === docsPage ? "no-store, no-transform" : life);
  if (path === docsPage) headers.set("Content-Type", "text/html; charset=utf-8");
  if (diagram.test(path)) headers.set("Content-Type", "image/svg+xml");
  return new Response(asset.body, { status: asset.status, headers });
}
