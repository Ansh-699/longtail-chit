// The practice web build is an Expo SPA. Deep links must load the app shell.
const screens = new Set(["/practice", "/create", "/join", "/record", "/settings", "/(tabs)", "/(tabs)/record", "/(tabs)/settings"]);
const policy = "default-src 'self'; base-uri 'none'; form-action 'self'; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; img-src 'self' data: blob:; font-src 'self' data:; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'";

export default {
  async fetch(request, env) {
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
    if (path === "/") {
      url.pathname = "/practice";
      return new Response(null, {status: 302, headers: {Location: url.href, "Cache-Control": "no-store, no-transform"}});
    }
    const screen = screens.has(path) || /^\/circle\/[A-Za-z0-9_-]{1,64}$/.test(path);
    if (screen) {
      url.pathname = "/index.html";
    } else if (path === '/outfit-5.3.1.woff2' || path === '/Outfit-OFL.txt' || /^\/(?:_expo\/static\/[\w.\/\[\]-]+\.(js|css)|assets\/[\w.@\/-]+\.png)$/.test(path) && !path.includes("..")) {
      // Match the asset binding’s canonical URL for Expo and Next.js chunk names.
      url.pathname = path.split("/").map(encodeURIComponent).join("/");
    } else {
      return new Response(null, {status: path === "/favicon.ico" ? 204 : 404});
    }
    url.search = "";
    const asset = await env.ASSETS.fetch(new Request(url, request));
    if (!asset.ok && asset.status !== 304) return asset;
    const headers = new Headers(asset.headers);
    headers.set("Content-Security-Policy", policy);
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    headers.set("Cache-Control", screen ? "no-store, no-transform" : "public, max-age=31536000, immutable");
    return new Response(asset.body, { status: asset.status, headers });
  }
};
