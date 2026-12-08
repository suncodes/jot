import path from 'node:path'
import type { ServerResponse } from 'node:http'
import vue from '@vitejs/plugin-vue'
import { createServer } from 'vite'
import type { Channel } from '../../shared/ipc'
import { testApp } from './test-app'

export async function chromeShell() {
  const clients = new Set<ServerResponse>()
  const app = await testApp((name, payload) => {
    for (const client of clients) client.write('data: ' + JSON.stringify({ name, payload }) + String.fromCharCode(10, 10))
  })
  const root = path.resolve(import.meta.dirname, '../..')
  const server = await createServer({
    configFile: false, root, cacheDir: path.join(app.tmp.dir, 'vite-cache'),
    plugins: [vue(), {
      name: 'jot-test-ipc',
      configureServer({ middlewares }) {
        middlewares.use('/__jot-test-events', (request, response) => {
          response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          response.write(': connected' + String.fromCharCode(10, 10)); clients.add(response)
          request.on('close', () => clients.delete(response))
        })
        middlewares.use('/__jot-test-ipc', (request, response) => {
          const chunks: Buffer[] = []
          request.on('data', (chunk: Buffer) => chunks.push(chunk))
          request.on('end', async () => {
            response.setHeader('content-type', 'application/json')
            try {
              const input = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { channel: Channel; args: never }
              const data = await app.call(input.channel, input.args)
              response.end(JSON.stringify({ ok: true, data }))
            } catch (error) { response.end(JSON.stringify({ ok: false, error: { code: 'INVALID_INPUT', message: (error as Error).message } })) }
          })
        })
      },
    }],
    resolve: { alias: { '@': path.join(root, 'src'), '@shared': path.join(root, 'shared') } },
    server: { host: '127.0.0.1', port: 0 },
  })
  try { await server.listen() }
  catch (error) { await server.close(); await app.close(); throw error }
  return {
    app, url: server.resolvedUrls!.local[0]! + 'tests/chrome/model-form.html',
    async close() {
      for (const client of clients) client.end()
      await server.close()
      await app.close()
    },
  }
}
