import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

if (process.env.JOT_CLOUD_LIVE !== '1') throw new Error('真实 S3 测试仅通过 pnpm test:cloud-live 显式运行')

export default defineConfig({
  resolve: { alias: { '@shared': resolve(import.meta.dirname, 'shared') } },
  cacheDir: resolve(process.env.JOT_CLOUD_LIVE_ROOT!, 'vite-cache'),
  test: { include: ['tests/integration/cloud-live.test.ts'], environment: 'node', testTimeout: 900000, hookTimeout: 120000, maxWorkers: 1, fileParallelism: false, reporters: ['verbose'] },
})
