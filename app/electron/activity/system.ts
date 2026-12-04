import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { promisify } from 'node:util'

const executeFile = promisify(execFile)

export function activityId(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

export function activityError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function activityText(value: unknown, limit = 260): string {
  if (typeof value !== 'string') return ''
  return value.replace(/[\s\p{Cc}]+/gu, ' ').trim()
    .replace(/\bBearer\s+[^\s"'`]+/gi, 'Bearer [已隐藏]')
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{16,}|github_pat_[\w-]{16,})\b/g, '[已隐藏]')
    .replace(/(\b(?:api[_-]?key|password|token|secret)\b\s*(?:[=:]\s*|\s+))["']?[^\s"'`]+/gi, '$1[已隐藏]')
    .slice(0, limit)
}

export function matchesActivityTopics(text: string, topics: readonly string[]): boolean {
  if (!topics.length) return true
  const normalized = text.normalize('NFKC').toLowerCase()
  return topics.some(topic => normalized.includes(topic.normalize('NFKC').toLowerCase()))
}

export function windowsPath(value: string): string | undefined {
  const mount = /^\/mnt\/([a-z])(?:\/(.*))?$/i.exec(value)
  if (mount) return path.win32.normalize(mount[1]!.toUpperCase() + ':\\' + (mount[2] ?? ''))
  return /^[a-z]:[\\/]/i.test(value) ? path.win32.normalize(value) : undefined
}

export function environmentPath(value: string, distribution?: string): string {
  return windowsPath(value) ?? (distribution && value.startsWith('/')
    ? '\\\\wsl$\\' + distribution + value.replaceAll('/', '\\')
    : path.normalize(value))
}

function decode(buffer: Buffer): string {
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return buffer.toString('utf16le').slice(1)
  if (buffer[1] === 0 && buffer[0] !== 0) return buffer.toString('utf16le')
  return buffer.toString('utf8').replace(/^\uFEFF/, '')
}

export async function activityCommand(executable: string, args: string[], options: {
  signal?: AbortSignal; env?: NodeJS.ProcessEnv; maxBuffer?: number; timeout?: number
} = {}): Promise<string> {
  try {
    const { stdout } = await executeFile(executable, args, {
      encoding: 'buffer', windowsHide: true, timeout: options.timeout ?? 15_000,
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024, env: options.env, signal: options.signal,
    })
    return executable === 'wsl.exe' && !args.includes('--exec') ? decode(stdout) : stdout.toString('utf8')
  } catch (error) {
    const failure = error as Error & { stderr?: Buffer; code?: string }
    const detail = failure.stderr?.length ? activityText(decode(failure.stderr), 300) : ''
    if (detail) failure.message = detail
    else if (failure.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') failure.message = '输出超过采集上限'
    else failure.message = '执行 ' + executable + ' 失败'
    throw failure
  }
}
