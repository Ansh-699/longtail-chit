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
// The simulation used to be the whole site, at /practice. It is the tutorial now.
const moved = { "/practice": "/tutorial" };
const file = /^\/(?:_expo\/static\/[\w.\/\[\]-]+\.(js|css)|assets\/[\w.@\/-]+\.png)$/;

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
  } else if (path === "/outfit-5.3.1.woff2" || path === "/Outfit-OFL.txt" || file.test(path) && !path.includes("..")) {
    // Match the asset binding's canonical URL for Expo chunk names.
    url.pathname = path.split("/").map(encodeURIComponent).join("/");
  } else {
    return new Response(null, {status: path === "/favicon.ico" ? 204 : 404});
  }
  url.search = "";
  const asset = await assets.fetch(new Request(url, request));
  if (!asset.ok && asset.status !== 304) return asset;
  const headers = new Headers(asset.headers);
  headers.set("Content-Security-Policy", policy);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cache-Control", screen ? "no-store, no-transform" : "public, max-age=31536000, immutable");
  return new Response(asset.body, { status: asset.status, headers });
}
