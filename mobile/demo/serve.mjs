// Serves the demo web build (dist/web) on 127.0.0.1, every unknown path
// answered with index.html so the app's routes load directly.
//
//   node demo/serve.mjs 8799
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../dist/web/', import.meta.url))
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
const port = Number(process.argv[2] ?? 8799)

createServer(async (request, response) => {
  let path
  try {
    path = normalize(decodeURIComponent(new URL(request.url, 'http://x').pathname))
  } catch {
    response.writeHead(400).end()
    return
  }
  for (const file of [join(root, path), join(root, 'index.html')]) {
    try {
      const body = await readFile(file)
      response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' })
      return response.end(body)
    } catch {
      // Next candidate.
    }
  }
  response.writeHead(404).end()
}).listen(port, '127.0.0.1', () => console.log(`demo on http://127.0.0.1:${port}`))
