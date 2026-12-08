import { Worker } from 'node:worker_threads'
import type { CloudFile } from '@shared/cloud'
import { JotError } from '@shared/result'
import type { CachedCloudFile } from './inventory'

export interface FileWork { path: string; source: string; root: string; target?: string }

const source = String.raw`
const { parentPort, workerData } = require('node:worker_threads')
const fs = require('node:fs/promises')
const { createReadStream } = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
async function hash(file) {
  const digest = createHash('sha256')
  for await (const chunk of createReadStream(file)) digest.update(chunk)
  return digest.digest('hex')
}
async function run() {
  const results = []
  for (const item of workerData) {
    let result
    for (let attempt = 0; attempt < 3; attempt++) {
      const root = await fs.realpath(item.root)
      const actual = await fs.realpath(item.source)
      const relative = path.relative(root, actual)
      if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('文件链接超出库边界：' + item.path)
      const before = await fs.lstat(item.source)
      if (!before.isFile() || before.isSymbolicLink()) throw new Error('备份仅支持普通文件：' + item.path)
      if (before.size > 5 * 1024 ** 3) throw new Error('单个备份文件不能超过 5 GiB：' + item.path)
      if (item.target) await fs.copyFile(item.source, item.target)
      const digest = await hash(item.target || item.source)
      const after = await fs.lstat(item.source)
      if (before.size === after.size && before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs && before.ino === after.ino && actual === await fs.realpath(item.source)) {
        result = { path: item.path, sha256: digest, size: before.size, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs, ino: before.ino, dev: before.dev }
        break
      }
    }
    if (!result) throw new Error('文件持续变化，请稍后重试：' + item.path)
    results.push(result)
    parentPort.postMessage({ file: result })
  }
  parentPort.postMessage({ results })
}
run().catch(error => parentPort.postMessage({ error: error.code === 'ENOENT' ? '备份期间文件已移动或删除，请重试' : error.message }))
`

export async function processFiles(files: FileWork[], signal: AbortSignal, progress: (file: CloudFile) => void = () => {}): Promise<CachedCloudFile[]> {
  signal.throwIfAborted()
  if (!files.length) return []
  const worker = new Worker(source, { eval: true, workerData: files })
  const abort = () => { void worker.terminate() }
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await new Promise<CachedCloudFile[]>((resolve, reject) => {
      worker.on('message', (message: { file?: CachedCloudFile; results?: CachedCloudFile[]; error?: string }) => {
        if (message.error) reject(new JotError('IO_ERROR', message.error))
        else if (message.results) resolve(message.results)
        else if (message.file) progress(message.file)
      })
      worker.on('error', () => reject(new JotError('IO_ERROR', '文件处理线程失败，请重试')))
      worker.on('exit', () => reject(new JotError(signal.aborted ? 'CANCELLED' : 'IO_ERROR', signal.aborted ? '云端操作已取消' : '文件处理线程意外退出')))
    })
  } finally {
    signal.removeEventListener('abort', abort)
    await worker.terminate()
  }
}
