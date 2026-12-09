import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'

const appRoot = path.resolve(import.meta.dirname, '..')
const workspace = path.dirname(appRoot)
const taskRoot = path.join(workspace, 'tmp/tasks/s3-live-large-attachment')
let parent = taskRoot
while (!fs.existsSync(parent)) parent = path.dirname(parent)
if (process.platform === 'win32' && fs.statSync(parent).dev === fs.statSync('C:/').dev) throw new Error('真实 S3 测试需使用非 C 盘工作区')
const createdTaskRoot = !fs.existsSync(taskRoot)
fs.mkdirSync(taskRoot, { recursive: true })
const runId = randomUUID()
const runRoot = path.join(taskRoot, 'run-' + runId)
fs.mkdirSync(runRoot)
const report = path.join(runRoot, 'report.json')
const vitestCli = path.join(appRoot, 'node_modules/vitest/vitest.mjs')
const requested = process.argv.slice(2)
let child
const stop = () => child?.kill('SIGTERM')
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
try {
  child = spawn(process.execPath, [vitestCli, 'run', '--config', 'vitest.cloud.config.ts', ...(requested.length ? requested : ['cloud-live.test.ts'])], {
    cwd: appRoot, stdio: 'inherit',
    env: { ...process.env, JOT_CLOUD_LIVE: '1', JOT_CLOUD_LIVE_RUN_ID: runId, JOT_CLOUD_LIVE_ROOT: runRoot, JOT_CLOUD_LIVE_REPORT: report,
      TEMP: runRoot, TMP: runRoot, TMPDIR: runRoot, JOT_NO_DOTENV: '1' },
  })
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', code => resolve(code ?? 1))
  })
} finally {
  process.removeListener('SIGINT', stop)
  process.removeListener('SIGTERM', stop)
  try {
    if (fs.existsSync(report)) {
    const result = JSON.parse(fs.readFileSync(report, 'utf8'))
    console.log('真实 S3 隔离测试摘要：' + JSON.stringify({ runId, sourceSettingsUnchanged: result.sourceSettingsUnchanged, setupError: result.setupError,
      protocol: result.protocol,
      sync: result.sync,
      cases: (result.cases ?? []).map(item => ({ bytes: item.bytes, status: item.status,
        uploadMilliseconds: item.uploads.find(transfer => transfer.bytes === item.bytes)?.milliseconds,
        downloadMilliseconds: item.downloads.find(transfer => transfer.bytes === item.bytes)?.milliseconds,
        hashMatches: item.restoredSha256 ? item.expectedSha256 === item.restoredSha256 : undefined,
        cancelledUpload: item.cancelledUpload, incompleteUploadsAfterCancel: item.incompleteUploadsAfterCancel,
        unchangedFilesRead: item.unchangedFilesRead, incrementalFilesRead: item.incrementalFilesRead,
        uploadResponse: item.uploadResponse, cleanup: item.cleanup, error: item.error,
        ...(!item.cleanup || item.cleanupError || item.cleanup.currentObjectsRemaining || item.cleanup.historicalVersionsRemaining || item.cleanup.incompleteUploadsRemaining
          ? { cleanupError: item.cleanupError, remoteObjectPrefix: item.remoteObjectPrefix } : {}) })) }, null, 2))
    }
  } catch { console.error('测试摘要未能解析；仍将清理本轮本地临时目录。'); process.exitCode = 1 }
  if (path.dirname(path.resolve(runRoot)) !== path.resolve(taskRoot) || path.basename(runRoot) !== 'run-' + runId || fs.lstatSync(runRoot).isSymbolicLink()) throw new Error('真实 S3 测试目录归属不符')
  try {
    fs.rmSync(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
    if (fs.existsSync(runRoot)) throw new Error('测试临时目录仍有残留')
    if (createdTaskRoot && fs.readdirSync(taskRoot).length === 0) fs.rmdirSync(taskRoot)
    console.log('本轮隔离测试临时目录已清理。')
  } catch (error) {
    console.error('测试临时目录清理失败：' + runRoot + '；' + error.message)
    process.exitCode = 1
  }
}
