// Serves a web build on 127.0.0.1 under the site Worker's own page rules
// (deploy/cloudflare/site.mjs): the same paths load the app, with the same
// Content-Security-Policy and the same redirect. The Worker's /v1 routes
// are not served here.
//
//   node web/serve.mjs 8799 [directory, default dist/web]
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { site } from '../../deploy/cloudflare/site.mjs'

const port = Number(process.argv[2] ?? 8799)
const root = resolve(process.argv[3] ?? fileURLToPath(new URL('../dist/web/', import.meta.url)))
const types = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.css': 'text/css',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain',
  '.ttf': 'font/ttf',
}
// What the Worker's ASSETS binding does: one file of the build, or 404.
const assets = {
  async fetch(request) {
    const file = join(root, decodeURIComponent(new URL(request.url).pathname))
    if (!file.startsWith(root + sep)) return new Response(null, { status: 404 })
    try {
      return new Response(await readFile(file), {
        headers: { 'content-type': types[extname(file)] ?? 'application/octet-stream' },
      })
    } catch {
      return new Response(null, { status: 404 })
    }
  },
}

createServer(async (incoming, outgoing) => {
  let reply
  try {
    reply = await site(new Request(`http://127.0.0.1:${port}${incoming.url}`, { method: incoming.method }), assets)
  } catch {
    reply = new Response(null, { status: 400 })
  }
  outgoing.writeHead(reply.status, Object.fromEntries(reply.headers))
  outgoing.end(incoming.method === 'HEAD' ? undefined : new Uint8Array(await reply.arrayBuffer()))
}).listen(port, '127.0.0.1', () => console.log(`website on http://127.0.0.1:${port} from ${root}`))
